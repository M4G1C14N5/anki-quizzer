const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { openDb } = require('../lib/db');
const { writeCards, readCards } = require('../lib/cards');
const { createAnki } = require('../lib/anki');
const { refreshBank } = require('../lib/questions/bank');
const { enrichBank } = require('../lib/questions/enrich');
const { createQuiz, answerQuestion, finishQuiz, typeQuotas } = require('../lib/quizzes');
const { startFakeAnki } = require('./helpers/fake-anki');
const { startApp } = require('./helpers/app');

describe('question bank', () => {
  let fake; let db;
  const sync = async () => writeCards(db, await readCards(createAnki({ url: fake.url })));
  const count = (where) => db.prepare(`SELECT count(*) AS n FROM questions WHERE ${where}`).get().n;
  const idOf = (front) => fake.cards.find((c) => c.front === front).id;

  beforeEach(async () => { fake = await startFakeAnki(); db = openDb(':memory:'); await sync(); refreshBank(db); });
  afterEach(async () => { db.close(); await fake.close(); });

  it('adds nothing when nothing changed', () => {
    assert.ok(count("status = 'active'") > fake.cards.length);
    assert.deepEqual(refreshBank(db), { added: 0, retired: 0 });
  });

  it('replaces every question that used an edited card, also as a wrong option', async () => {
    const id = idOf('pwd');
    const uses = count(`status = 'active' AND id IN (SELECT question_id FROM question_cards WHERE card_id = ${id})`);
    const own = count(`status = 'active' AND card_id = ${id}`);
    assert.ok(uses > own, 'pwd is also a wrong option elsewhere');
    const active = count("status = 'active'");
    fake.cards.find((c) => c.id === id).back = 'Show the folder you are in';
    await sync();
    assert.deepEqual(refreshBank(db), { added: uses, retired: uses });
    assert.equal(count("status = 'active'"), active);
    assert.equal(count("status = 'active' AND (options LIKE '%Print working directory%' OR prompt LIKE '%Print working directory%')"), 0);
  });

  it('brings a question back when an edit is undone, instead of storing it twice', async () => {
    const target = fake.cards.find((c) => c.front === 'pwd');
    const original = target.back;
    target.back = 'Show the folder you are in';
    await sync(); refreshBank(db);
    const stored = count('1');
    target.back = original;
    await sync(); refreshBank(db);
    assert.equal(count('1'), stored);
    assert.deepEqual(refreshBank(db), { added: 0, retired: 0 });
  });

  it('retires the questions of a deleted card but keeps old quizzes readable', async () => {
    const quiz = createQuiz(db, { deck: 'Git', count: 4, connected: false });
    fake.cards = fake.cards.filter((c) => c.deck !== 'Git');
    await sync(); refreshBank(db);
    assert.equal(count("status = 'active' AND card_id IN (SELECT id FROM cards WHERE deck = 'Git')"), 0);
    assert.equal(finishQuiz(db, quiz.id).total, 4);
    assert.throws(() => createQuiz(db, { deck: 'Git' }), { status: 404 });
  });

  it('mixes question types and never repeats a card within a quiz', () => {
    const { questions } = createQuiz(db, { count: 20 });
    assert.equal(questions.length, 20);
    const n = (t) => questions.filter((q) => q.type === t).length;
    assert.ok(n('mc') >= 8 && n('tf') >= 3 && n('short') >= 5, `mc ${n('mc')} tf ${n('tf')} short ${n('short')}`);
    const ids = db.prepare('SELECT DISTINCT q.card_id FROM quiz_questions a JOIN questions q ON q.id = a.question_id').all();
    assert.equal(ids.length, 20);
  });

  it('gives a shorter quiz for a small deck', () => {
    assert.equal(createQuiz(db, { deck: 'Git', count: 30, connected: false }).questions.length, 4);
  });

  it('adds linked cards from other decks to a deck quiz, and says why', () => {
    const { questions } = createQuiz(db, { deck: 'Docker', count: 5 });
    const other = questions.filter((q) => q.deck !== 'Docker');
    assert.equal(other.length, 1);
    assert.ok(other[0].via.includes('firewall-concepts'));
    assert.ok(createQuiz(db, { deck: 'Docker', count: 5, connected: false }).questions.every((q) => q.deck === 'Docker'));
    // Git shares only cli-basics with other decks, which is on too many cards to mean anything.
    assert.ok(createQuiz(db, { deck: 'Git', count: 5 }).questions.every((q) => q.deck === 'Git'));
  });

  it('a tag quiz spans decks', () => {
    const { questions } = createQuiz(db, { tag: 'firewall-concepts', count: 10 });
    assert.deepEqual([...new Set(questions.map((q) => q.deck))].sort(), ['Docker', 'UFW']);
  });

  it('goes through all stored questions of a type before repeating one', () => {
    const available = count("status = 'active' AND type = 'mc' AND card_id IN (SELECT id FROM cards WHERE deck = 'Git')");
    for (let i = 0; i < 4; i++) createQuiz(db, { deck: 'Git', count: 4, types: ['mc'] });
    const asked = db.prepare('SELECT count(DISTINCT question_id) AS n FROM quiz_questions').get().n;
    assert.equal(asked, Math.min(available, 16));
  });

  it('asks a card that went wrong again next time', () => {
    for (const c of fake.cards) c.due = false;
    db.exec('UPDATE cards SET is_due = 0');
    const first = createQuiz(db, { deck: 'Linux', count: 1, types: ['tf'], connected: false });
    const { answer } = db.prepare('SELECT q.answer FROM quiz_questions a JOIN questions q ON q.id = a.question_id').get();
    const result = answerQuestion(db, first.id, 1, { choice: answer === 'true' ? 'false' : 'true' });
    assert.equal(result.correct, false);
    const next = createQuiz(db, { deck: 'Linux', count: 1, types: ['tf'], connected: false });
    assert.equal(answerQuestion(db, next.id, 1, { choice: 'true' }).card.id, result.card.id);
  });

  it('splits a quiz over the types', () => {
    assert.deepEqual(typeQuotas(10, ['mc', 'tf', 'short']), { mc: 5, tf: 2, short: 3 });
    for (let n = 1; n <= 50; n++) {
      assert.equal(Object.values(typeQuotas(n, ['mc', 'tf', 'short'])).reduce((a, b) => a + b), n);
    }
  });

  describe('LLM questions', () => {
    const good = {
      question: 'Which of these explains why a published port ignores firewall rules?',
      answerCard: 'B',
      wrong: ['Images are signed', 'Volumes persist', 'Logs rotate daily'].map((text) => ({ text, why: 'Unrelated.' })),
      explanation: 'Both cards are about how Docker forwards traffic.',
    };

    it('stores questions about linked cards, answered by a card, and does not ask twice for the same pair', async () => {
      const prompts = [];
      const callLLM = async ({ userPrompt }) => { prompts.push(userPrompt); return good; };
      assert.equal((await enrichBank(db, { callLLM, limit: 1 })).added, 1);
      const q = db.prepare("SELECT * FROM questions WHERE source = 'llm'").get();
      const right = JSON.parse(q.options).find((o) => o.correct).text;
      assert.ok(fake.cards.some((c) => c.id === q.card_id && c.back.startsWith(right)));
      await enrichBank(db, { callLLM, limit: 1 });
      assert.notEqual(prompts[0], prompts[1]);
      assert.deepEqual(refreshBank(db), { added: 0, retired: 0 });
    });

    it('rejects unusable replies and stops when the LLM is unavailable', async () => {
      const bad = [{}, { ...good, answerCard: 'C' }, { ...good, wrong: good.wrong.slice(1) }, { ...good, wrong: Array(3).fill(good.wrong[0]) }];
      for (const reply of bad) {
        const out = await enrichBank(db, { callLLM: async () => reply, limit: 1 });
        assert.equal(out.added, 0);
        assert.equal(out.rejected.length, 1);
      }
      await assert.rejects(enrichBank(db, { callLLM: async () => { throw new Error('LLM HTTP 402'); } }), /402/);
      assert.equal(count("source = 'llm'"), 0);
    });
  });
});

describe('quiz routes, without an LLM', () => {
  let fake; let app;
  before(async () => { fake = await startFakeAnki(); app = await startApp({ ANKI_URL: fake.url }); });
  after(async () => { await app.stop(); await fake.close(); });
  const answer = (quiz, q, body) => app.post(`/api/quizzes/${quiz.id}/questions/${q.position}/answer`, body);

  it('runs a whole quiz without writing to Anki', async () => {
    const { status, body: quiz } = await app.post('/api/quizzes', { count: 12 });
    assert.equal(status, 201);
    assert.equal(quiz.questions.length, 12);
    for (const q of quiz.questions) {
      for (const secret of ['answer', 'explanation', 'card', 'correct']) assert.ok(!(secret in q), `${secret} is sent before answering`);
      if (q.options) assert.ok(q.options.every((o) => Object.keys(o).join() === 'key,text'));
    }

    for (const q of quiz.questions) {
      if (q.type === 'short') {
        const shown = (await answer(quiz, q, { text: 'my try' })).body;
        assert.equal(shown.state, 'revealed');
        assert.equal(shown.correct, null);
        assert.ok(shown.answer);
        const marked = (await answer(quiz, q, { correct: true })).body;
        assert.equal(marked.correct, true);
        assert.equal(marked.response, 'my try');
      } else {
        const done = (await answer(quiz, q, { choice: q.type === 'mc' ? 'A' : 'true' })).body;
        assert.equal(done.state, 'answered');
        if (q.type === 'mc') assert.equal(done.options.find((o) => o.key === 'A').correct, done.correct);
        else assert.equal(done.correct, done.answer === 'true');
      }
      assert.equal((await answer(quiz, q, { choice: 'A' })).status, 409);
    }

    const reloaded = (await app.get(`/api/quizzes/${quiz.id}`)).body;
    assert.ok(reloaded.questions.every((q) => q.state === 'answered'));
    const result = (await app.post(`/api/quizzes/${quiz.id}/finish`)).body;
    assert.equal(result.answered, 12);
    assert.equal(result.suggestedRatings.length, 12);
    assert.equal(result.correct, reloaded.questions.filter((q) => q.correct).length);
    assert.equal((await app.post(`/api/quizzes/${quiz.id}/finish`)).body.finishedAt, result.finishedAt);
    assert.deepEqual(fake.writes(), []);
  });

  it('suggests a mark for a typed command', async () => {
    const { body: quiz } = await app.post('/api/quizzes', { deck: 'Linux', count: 7, types: ['short'], connected: false });
    const q = quiz.questions.find((x) => x.prompt.includes('Print working directory'));
    assert.equal((await answer(quiz, q, { text: 'pwd' })).body.suggested, true);
  });

  it('shows where a topic comes up in other decks', async () => {
    const { body: quiz } = await app.post('/api/quizzes', { deck: 'UFW', count: 4, types: ['short'], connected: false });
    const q = quiz.questions.find((x) => x.prompt.includes('DOCKER-USER'));
    const { related } = (await answer(quiz, q, { text: '' })).body;
    assert.equal(related[0].deck, 'Docker');
    assert.ok(related[0].shared.includes('docker-networking'));
  });

  it('answers bad requests with a clear 4xx', async () => {
    assert.equal((await app.post('/api/quizzes', { count: 0 })).status, 400);
    assert.equal((await app.post('/api/quizzes', { types: ['essay'] })).status, 400);
    assert.equal((await app.post('/api/quizzes', { deck: 'Nope' })).status, 404);
    assert.equal((await app.get('/api/quizzes/999')).status, 404);
    const { body: quiz } = await app.post('/api/quizzes', { count: 1, types: ['mc'] });
    assert.equal((await answer(quiz, { position: 1 }, { choice: 'Z' })).status, 400);
    assert.equal((await answer(quiz, { position: 9 }, { choice: 'A' })).status, 404);
  });

  it('says so when questions can not be made, and quizzes still work', async () => {
    const res = await app.post('/api/questions/enrich');
    assert.equal(res.status, 503);
    assert.match(res.body.error, /LLM_API_KEY is not set/);
    assert.equal((await app.post('/api/quizzes', { count: 3 })).status, 201);
  });
});

describe('quizzes with a failing LLM', () => {
  it('do not call it', async () => {
    let calls = 0;
    const llm = http.createServer((_req, res) => { calls++; res.statusCode = 402; res.end('{}'); });
    await new Promise((r) => { llm.listen(0, '127.0.0.1', r); });
    const fake = await startFakeAnki();
    const app = await startApp({ ANKI_URL: fake.url, LLM_API_KEY: 'x', LLM_BASE_URL: `http://127.0.0.1:${llm.address().port}` });
    try {
      assert.equal((await app.post('/api/quizzes', { count: 5 })).status, 201);
      assert.equal((await app.post('/api/quiz', { deck: 'Git', count: 5, mode: 'mc' })).status, 200);
      assert.equal(calls, 0);
      assert.equal((await app.post('/api/questions/enrich')).status, 503);
      assert.equal(calls, 1);
    } finally {
      await app.stop(); await fake.close(); llm.close();
    }
  });
});
