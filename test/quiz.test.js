// Route tests for /api/quiz and AnkiConnect failures. The app runs in a child
// process so a blocked event loop fails the test instead of hanging the runner.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { startApp } = require('./helpers/app');
const { startFakeAnki } = require('./helpers/fake-anki');

const listen = (handler) => new Promise((resolve) => {
  const srv = http.createServer(handler);
  srv.listen(0, '127.0.0.1', () => resolve(srv));
});
const urlOf = (srv) => `http://127.0.0.1:${srv.address().port}`;
const close = (srv) => new Promise((r) => { srv.closeAllConnections(); srv.close(r); });

const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const postQuiz = (base, body) => fetch(`${base}/api/quiz`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(5000),
});

describe('/api/quiz, cards to go through from memory', () => {
  let fake; let app;
  before(async () => { fake = await startFakeAnki(); app = await startApp({ ANKI_URL: fake.url }); });
  after(async () => { await app.stop(); await fake.close(); });

  it('returns cards as written, with their tags', async () => {
    const ask = async (body) => (await (await postQuiz(app.base, body)).json()).cards;
    const due = fake.cards.filter((c) => c.due).length;
    assert.equal((await ask({ deck: 'All', count: 50 })).length, due, 'nothing that is planned for later');
    const { cards } = await (await fetch(`${app.base}/api/cards`)).json();
    const card = cards.find((c) => c.front.startsWith("What's the difference between CMD"));
    assert.ok(card.back.includes('docker run <image> other_cmd'));
    assert.deepEqual(card.tags, ['docker-basics', 'dockerfile']);
  });

  it('covers a topic with its due cards only, until nothing is due', async () => {
    const ask = async (body) => (await (await postQuiz(app.base, body)).json()).cards;
    const topic = fake.cards.filter((c) => c.tags.includes('firewall-concepts'));
    const due = topic.filter((c) => c.due);
    assert.equal(due.length, 1);
    assert.deepEqual((await ask({ deck: 'All', tag: 'firewall-concepts', count: 20 })).map((c) => c.id), [due[0].id]);
    const linux = fake.cards.find((c) => c.deck === 'Linux' && c.tags.includes('archives'));
    assert.equal(linux.due, false);
    assert.deepEqual((await ask({ deck: 'All', tag: 'archives', count: 20 })).map((c) => c.id), [linux.id], 'extra practice');
  });

  it('finds links to other decks, even when the own deck has more', async () => {
    const get = async (id) => (await fetch(`${app.base}/api/cards/${id}`)).json();
    const ufw = await get(fake.cards.find((c) => c.front === 'What is UFW?').id);
    assert.ok(ufw.otherDecks.length && ufw.otherDecks.every((c) => c.deck !== 'UFW'));
    const pwd = await get(fake.cards.find((c) => c.front === 'pwd').id);
    assert.ok(pwd.links.some((c) => c.deck !== 'Linux'));
    assert.deepEqual(pwd.otherDecks, [], 'sharing only cli-basics is not a link');
  });

  it('says so when there is nothing in the deck', async () => {
    const res = await (await postQuiz(app.base, { deck: 'Nope', count: 5 })).json();
    assert.deepEqual(res.cards, []);
    assert.match(res.message, /No cards found/);
  });
});

describe('/api/decks/stats', () => {
  it('never opens more connections than the AnkiConnect backlog holds', async () => {
    let open = 0; let max = 0;
    const names = Array.from({ length: 8 }, (_, i) => `Deck ${i}`);
    const anki = await listen((req, res) => {
      max = Math.max(max, ++open);
      let raw = '';
      req.on('data', (d) => { raw += d; });
      req.on('end', () => setTimeout(() => {
        open--;
        const { action } = JSON.parse(raw);
        res.end(JSON.stringify({ result: action === 'deckNames' ? names : [1, 2], error: null }));
      }, 20));
    });
    const app = await startApp({ ANKI_URL: urlOf(anki) });
    try {
      const body = await (await fetch(`${app.base}/api/decks/stats`)).json();
      assert.equal(body.totalCards, 16);
      assert.ok(max <= 4, `max parallel calls: ${max}`);
    } finally { app.stop(); await close(anki); }
  });
});

describe('dead AnkiConnect', () => {
  let app; let hung;
  after(async () => { if (app) app.stop(); if (hung) await close(hung); });

  it('gives a clear 503 when AnkiConnect accepts but never answers', async () => {
    hung = await listen(() => {});
    app = await startApp({ ANKI_URL: urlOf(hung), ANKI_TIMEOUT_MS: '300' });
    for (const p of ['/api/decks', '/api/decks/stats']) {
      const res = await fetch(app.base + p, { signal: AbortSignal.timeout(3000) });
      assert.equal(res.status, 503);
      assert.match((await res.json()).error, /Anki is not responding/);
    }
    const res = await postQuiz(app.base, { deck: 'Small', count: 5 });
    assert.equal(res.status, 503);
  });

  it('gives a clear 503 when the connection is refused', async () => {
    const port = await freePort();
    const refused = await startApp({ ANKI_URL: `http://127.0.0.1:${port}` });
    try {
      const res = await fetch(`${refused.base}/api/decks`);
      assert.equal(res.status, 503);
      assert.match((await res.json()).error, /Can't reach Anki/);
    } finally { refused.stop(); }
  });
});
