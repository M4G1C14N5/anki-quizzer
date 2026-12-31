// Route tests for /api/quiz and AnkiConnect failures. The app runs in a child
// process so a blocked event loop fails the test instead of hanging the runner.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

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

async function startApp(env) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quizzer-test-'));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { PATH: process.env.PATH, PORT: String(port), DATA_DIR: dataDir, ...env },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try { await fetch(`${base}/api/health`); break; } catch (e) {
      if (i > 100) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  return {
    base,
    stop: () => { child.kill('SIGKILL'); fs.rmSync(dataDir, { recursive: true, force: true }); },
  };
}

const CARDS = [1, 2].map((id) => ({
  cardId: id,
  deckName: 'Small',
  tags: [],
  fields: { Front: { value: `Q${id}` }, Back: { value: `A${id}` } },
}));

const postQuiz = (base, body) => fetch(`${base}/api/quiz`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(5000),
});

describe('/api/quiz mc mode, deck smaller than count', () => {
  let anki; let llm; let app; let llmReply;

  before(async () => {
    anki = await listen((req, res) => {
      let raw = '';
      req.on('data', (d) => { raw += d; });
      req.on('end', () => {
        const { action } = JSON.parse(raw);
        const result = { findCards: [1, 2], cardsInfo: CARDS }[action];
        res.end(JSON.stringify({ result, error: null }));
      });
    });
    llm = await listen((_req, res) => {
      res.statusCode = llmReply.status;
      res.end(llmReply.body);
    });
    app = await startApp({ ANKI_URL: urlOf(anki), LLM_API_KEY: 'x', LLM_BASE_URL: urlOf(llm) });
  });
  after(async () => { app.stop(); await close(anki); await close(llm); });

  it('returns the cards it has when the LLM fails', async () => {
    llmReply = { status: 402, body: '{"error":"insufficient balance"}' };
    const res = await postQuiz(app.base, { deck: 'Small', count: 10, mode: 'mc' });
    assert.equal(res.status, 200);
    const { cards } = await res.json();
    assert.deepEqual(cards.map((c) => c.id).sort(), [1, 2]);
    assert.ok(cards.every((c) => c.options.length === 4));
  });

  it('returns the cards it has when the LLM skips some', async () => {
    const options = [true, false, false, false].map((correct, i) => ({ text: `o${i}`, correct }));
    const content = JSON.stringify({ cards: [{ id: '1', options }] });
    llmReply = { status: 200, body: JSON.stringify({ choices: [{ message: { content } }] }) };
    const res = await postQuiz(app.base, { deck: 'Small', count: 10, mode: 'mc' });
    assert.equal(res.status, 200);
    const { cards } = await res.json();
    assert.deepEqual(cards.map((c) => c.id).sort(), [1, 2]);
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
