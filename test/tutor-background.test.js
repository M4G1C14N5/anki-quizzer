const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { openDb } = require('../lib/db');
const { missedQuestions, relatedCards, withBackground } = require('../lib/tutor-background');
const { startApp } = require('./helpers/app');
const { startFakeAnki } = require('./helpers/fake-anki');

const NOW = new Date('2026-12-31T12:00:00Z');
const daysAgo = (n) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

describe('background for Socrates', () => {
  let db;
  beforeEach(() => { db = openDb(':memory:'); db.exec('PRAGMA foreign_keys = OFF'); });
  afterEach(() => db.close());

  // Fills in the columns that are required but do not matter here.
  function insert(table, values) {
    const row = { ...values };
    for (const c of db.prepare(`PRAGMA table_info(${table})`).all()) {
      if (c.notnull && c.dflt_value === null && !(c.name in row)) row[c.name] = c.type === 'TEXT' ? `${table}-${values.id ?? ''}` : 0;
    }
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${keys}) VALUES (${keys.map(() => '?')})`).run(...Object.values(row));
  }
  const question = (id, cardId, extra = {}) => insert('questions', { id, card_id: cardId, type: 'mc', prompt: `Question ${id}`,
    options: JSON.stringify([{ text: 'right', correct: true }, { text: 'wrong' }, { text: 'worse' }]), status: 'active', source: 'card', ...extra });
  let position = 0;
  const answer = (questionId, response, correct, at, order = [2, 0, 1]) => insert('quiz_questions', { quiz_id: 1, position: ++position,
    question_id: questionId, option_order: JSON.stringify(order), response, correct, answered_at: at });

  it('gives the wrong answer as text, whatever order the options were shown in', () => {
    question(1, 10);
    answer(1, 'C', 0, daysAgo(1)); // shown third, stored second
    assert.deepEqual(missedQuestions(db, [10, 11], NOW).get(10), [{ question: 'Question 1', answered: 'wrong' }]);
  });

  it('leaves out what was answered right later, old answers, removed questions and other cards', () => {
    question(1, 10); answer(1, 'A', 0, daysAgo(3)); answer(1, 'B', 1, daysAgo(1));
    question(2, 10); answer(2, 'A', 0, daysAgo(40));
    question(3, 10, { status: 'removed' }); answer(3, 'A', 0, daysAgo(1));
    question(4, 99); answer(4, 'A', 0, daysAgo(1));
    assert.equal(missedQuestions(db, [10], NOW).size, 0);
  });

  it('takes the two latest for a card', () => {
    for (const [id, days] of [[1, 5], [2, 1], [3, 2]]) { question(id, 10); answer(id, 'A', 0, daysAgo(days)); }
    assert.deepEqual(missedQuestions(db, [10], NOW).get(10).map((m) => m.question), ['Question 2', 'Question 3']);
  });

  it('drops the background, never the cards, when the request gets too long', () => {
    const body = { deck: 'UFW', cards: [{ id: 10, front: 'f', back: 'b' }] };
    const extra = { missed: new Map([[10, [{ question: 'Q', answered: 'x'.repeat(100) }]]]), related: [{ deck: 'D', front: 'r'.repeat(300), back: '', topics: [] }] };
    assert.ok(withBackground(body, extra, 10_000).related);
    const middle = withBackground(body, extra, 300);
    assert.equal(middle.related, undefined);
    assert.equal(middle.cards[0].missed.length, 1);
    assert.deepEqual(withBackground(body, extra, 100), body);
  });

  it('has no related cards without cards', () => assert.deepEqual(relatedCards(db, []), []));
});

it('a session gets what went wrong in a quiz, and linked cards from other decks', async () => {
  const sent = [];
  const mc = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => { sent.push(JSON.parse(raw)); res.writeHead(201, { 'Content-Type': 'application/json' }); res.end('{"taskId":"t1","state":"queued"}'); });
  });
  await new Promise((r) => { mc.listen(0, '127.0.0.1', r); });
  const fake = await startFakeAnki();
  for (const c of fake.cards) c.due = true;
  const app = await startApp({ ANKI_URL: fake.url, MC_API_URL: `http://127.0.0.1:${mc.address().port}`, MC_TUTOR_SECRET: 's' });
  try {
    const { body: quiz } = await app.post('/api/quizzes', { deck: 'UFW', count: 4, types: ['mc'] });
    const wrong = [];
    for (const q of quiz.questions) {
      const { body } = await app.post(`/api/quizzes/${quiz.id}/questions/${q.position}/answer`, { choice: 'A' });
      if (body.correct === false) wrong.push({ question: q.code ? `${q.prompt}\n${q.code}` : q.prompt, answered: q.options[0].text, deck: q.deck });
    }
    assert.equal((await app.post('/api/tutor/sessions', { deck: 'UFW', target: 4 })).status < 300, true);
    const [body] = sent;
    const own = new Set(body.cards.map((c) => c.front));
    const missed = body.cards.flatMap((c) => c.missed || []);
    for (const w of wrong.filter((x) => x.deck === 'UFW')) {
      assert.ok(missed.some((m) => m.question === w.question && m.answered === w.answered), JSON.stringify({ w, missed }));
    }
    assert.ok(body.related.length > 0);
    for (const r of body.related) assert.ok(r.deck !== 'UFW' && r.topics.length && !own.has(r.front));
  } finally { await app.stop(); await fake.close(); mc.closeAllConnections(); mc.close(); }
});
