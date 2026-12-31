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

describe('/api/quiz, as the current UI calls it', () => {
  let fake; let app;
  before(async () => { fake = await startFakeAnki(); app = await startApp({ ANKI_URL: fake.url }); });
  after(async () => { await app.stop(); await fake.close(); });

  it('mc: returns the cards it has when the deck is smaller than the count', async () => {
    const { cards } = await (await postQuiz(app.base, { deck: 'Git', count: 10, mode: 'mc' })).json();
    assert.equal(cards.length, 4);
    for (const c of cards) {
      assert.equal(c.deckName, 'Git');
      assert.equal(c.options.filter((o) => o.isCorrect).length, 1);
      assert.ok(c.options.length >= 3 && c.options.every((o) => o.label && o.text));
    }
    assert.ok(cards.every((c) => c.back === c.options.find((o) => o.isCorrect).text), 'the answer shown is the right option');
    assert.ok(cards.some((c) => c.front.includes('```\ngit ')), 'commands are shown as code');
  });

  it('recall: returns cards as written, with their tags', async () => {
    const { cards } = await (await postQuiz(app.base, { deck: 'All', count: 50, mode: 'recall' })).json();
    assert.equal(cards.length, fake.cards.length);
    const card = cards.find((c) => c.front.startsWith("What's the difference between CMD"));
    assert.ok(card.back.includes('docker run <image> other_cmd'));
    assert.deepEqual(card.tags, ['docker-basics', 'dockerfile']);
  });

  it('says so when there is nothing in the deck', async () => {
    const res = await (await postQuiz(app.base, { deck: 'Nope', count: 5, mode: 'mc' })).json();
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
    const res = await postQuiz(app.base, { deck: 'Small', count: 5, mode: 'recall' });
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
