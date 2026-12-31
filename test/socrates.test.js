// Questions by Socrates: what is accepted, how it is stored, and that it only runs when asked.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { openDb, MIGRATIONS } = require('../lib/db');
const { cleanQuestion } = require('../lib/questions/socrates');
const { startFakeAnki } = require('./helpers/fake-anki');
const { startFakeMc } = require('./helpers/fake-mc');
const { startApp } = require('./helpers/app');

const mcq = (cardIds, extra) => ({
  type: 'mc', prompt: 'Which one lists hidden files too?', code: null, explanation: 'The -a flag shows them.', cardIds,
  options: [{ text: 'ls -a', correct: true }, { text: 'ls -l', correct: false, explanation: 'That is the long list' }, { text: 'ls -r', correct: false }], ...extra,
});
const tf = (cardIds, extra) => ({ type: 'tf', prompt: 'pwd changes the directory.', answer: 'false', explanation: 'It only prints it.', cardIds, ...extra });
const command = (cardIds, answer) => ({ type: 'short', command: true, prompt: 'Print the directory you are in.', answer, explanation: 'pwd prints it.', cardIds });

describe('checks on a question by Socrates', () => {
  const ok = (q) => cleanQuestion(q, { cardIds: new Set([1, 2]) });

  it('accepts sound questions and keeps their source cards', () => {
    assert.deepEqual(ok(mcq([2, 1, 2])).cards, [2, 1]);
    assert.equal(ok(mcq([1])).answer, 'ls -a');
    assert.equal(ok(tf([1])).answer, 'false');
    assert.equal(ok(command([1], 'pwd')).skill, 'write-command');
  });

  it('refuses the rest', () => {
    const bad = {
      'unknown card': mcq([3]),
      'no card': mcq([]),
      'two right answers': mcq([1], { options: [{ text: 'a', correct: true }, { text: 'b', correct: true }, { text: 'c' }] }),
      'no right answer': mcq([1], { options: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }),
      'same option twice': mcq([1], { options: [{ text: 'a', correct: true }, { text: 'A' }, { text: 'c' }] }),
      'true/false without either': tf([1], { answer: 'maybe' }),
      'no explanation': tf([1], { explanation: ' ' }),
      'unknown type': tf([1], { type: 'essay' }),
      'a long command to write': command([1], 'tar -czvf name.tar.gz --exclude node_modules src'),
      nothing: null,
    };
    for (const [name, q] of Object.entries(bad)) assert.equal(ok(q), null, name);
  });

  it('needs a passage that is really in the notes', () => {
    const notes = 'A LEFT JOIN keeps every row\nof the **left** table.';
    const check = (source) => cleanQuestion(tf(undefined, { source }), { notes });
    assert.equal(check('keeps every row of the left table').passage, 'keeps every row of the left table');
    assert.equal(check('keeps every row of the right table'), null);
    assert.equal(check(undefined), null);
  });
});

it('upgrading the database keeps questions, their cards and past quizzes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quizzer-test-'));
  const file = path.join(dir, 'old.db');
  const old = new DatabaseSync(file);
  for (const m of MIGRATIONS.slice(0, 3)) old.exec(m);
  old.exec(`PRAGMA user_version = 3;
    INSERT INTO cards (id, note_id, deck, front, back, content_hash) VALUES (1, 1, 'D', 'f', 'b', 'h');
    INSERT INTO questions (id, key, card_id, slot, type, skill, source, prompt, answer, status, created_at) VALUES
      (5, 'k1', 1, 's', 'short', 'x', 'card', 'p', 'a', 'retired', 't'), (6, 'k2', 1, 's', 'short', 'x', 'llm', 'p2', 'a', 'active', 't');
    INSERT INTO question_cards VALUES (5, 1, 'h'), (6, 1, 'h');
    INSERT INTO quizzes (id, scope, created_at) VALUES (1, '{}', 't');
    INSERT INTO quiz_questions (quiz_id, position, question_id, correct) VALUES (1, 1, 5, 1);`);
  old.close();
  const db = openDb(file);
  const all = (sql) => db.prepare(sql).all().map((r) => Object.values(r));
  assert.deepEqual(all('SELECT id, card_id, source, status FROM questions'), [[5, 1, 'card', 'retired'], [6, 1, 'socrates', 'active']]);
  assert.equal(all('SELECT * FROM question_cards').length, 2);
  assert.deepEqual(all('SELECT question_id, correct FROM quiz_questions'), [[5, 1]]);
  assert.deepEqual(all('PRAGMA foreign_keys'), [[1]]);
  assert.throws(() => db.exec("INSERT INTO question_cards VALUES (99, 1, 'h')"), /FOREIGN KEY/);
  db.close();
  const before = new DatabaseSync(`${file}.v3`);
  assert.equal(before.prepare("SELECT count(*) AS n FROM questions WHERE source = 'llm'").get().n, 1, 'a copy from before the upgrade');
  before.close();
  fs.rmSync(dir, { recursive: true });
});

describe('asking Socrates', () => {
  let fake; let mc; let app;
  beforeEach(async () => {
    [fake, mc] = await Promise.all([startFakeAnki(), startFakeMc()]);
    app = await startApp({ ANKI_URL: fake.url, ...mc.env });
  });
  afterEach(async () => {
    await app.stop();
    await Promise.all([fake.close(), mc.close()]);
  });
  const latest = async () => (await app.get('/api/questions/jobs/latest')).body;
  const sentIds = () => mc.jobs.at(-1).body.cards.map((c) => c.id);

  it('never starts by itself', async () => {
    await app.get('/api/cards');
    const quiz = (await app.post('/api/quizzes', { deck: 'Linux', count: 5 })).body;
    await app.post(`/api/quizzes/${quiz.id}/finish`);
    await latest();
    assert.equal(mc.jobs.length, 0);
  });

  it('sends the cards of the subject with links to other decks, and only data', async () => {
    assert.equal((await app.post('/api/questions/jobs', { count: 5 })).status, 400, 'needs a subject');
    const r = await app.post('/api/questions/jobs', { deck: 'UFW', count: 30 });
    assert.equal(r.status, 201);
    const { path: route, body } = mc.jobs[0];
    assert.equal(route, '/api/tutor/questions');
    assert.deepEqual(Object.keys(body).sort(), ['cards', 'count', 'existing', 'title']);
    assert.equal(body.count, 20);
    assert.ok(body.cards.length <= 10);
    assert.equal(body.cards.filter((c) => c.deck === 'UFW').length, 4);
    assert.ok(body.cards.some((c) => c.deck === 'Docker'), 'linked by firewall-concepts');
    assert.ok(body.existing.includes('What is UFW?'));
  });

  it('stores what passes, uses it in quizzes, and shows the source', async () => {
    await app.post('/api/questions/jobs', { deck: 'Linux', count: 5 });
    const ids = sentIds();
    assert.equal((await latest()).job.finishedAt, null);
    mc.finish({ questions: [mcq([ids[0], ids[1]]), tf([ids[1]]), tf([999])] });
    const { job } = await latest();
    assert.deepEqual([job.added, job.error], [2, null]);
    assert.equal((await latest()).job.added, 2, 'stored once');

    const { questions } = (await app.get(`/api/questions?card=${ids[1]}`)).body;
    assert.equal(questions.length, 2);
    // Never asked before, so they come first for their cards.
    const quiz = (await app.post('/api/quizzes', { deck: 'Linux', count: 7, types: ['tf'], connected: false })).body;
    const mine = quiz.questions.filter((q) => q.bySocrates);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].sources, undefined, 'the source cards would give the answer away');
    const answered = (await app.post(`/api/quizzes/${quiz.id}/questions/${mine[0].position}/answer`, { choice: 'false' })).body;
    assert.ok(answered.sources.length === 1 && answered.sources[0].id === ids[1]);
    assert.deepEqual(fake.writes(), []);
  });

  it('a removed question stays away, also when it is written again', async () => {
    await app.post('/api/questions/jobs', { deck: 'Linux', count: 5 });
    const [id] = sentIds();
    mc.finish({ questions: [tf([id])] });
    await latest();
    const list = async () => (await app.get(`/api/questions?card=${id}`)).body.questions;
    const [q] = await list();
    assert.equal((await app.post(`/api/questions/${q.id}/remove`)).status, 200);
    assert.deepEqual(await list(), []);

    mc.state = 'live';
    await app.post('/api/questions/jobs', { deck: 'Linux', count: 5 });
    mc.finish({ questions: [tf([id])] });
    assert.equal((await latest()).job.added, 0);
    assert.deepEqual(await list(), []);
    await app.post(`/api/questions/${q.id}/remove`, { undo: true });
    assert.equal((await list()).length, 1);

    // Questions made from the cards by code are not his, so this can not touch them.
    const quiz = (await app.post('/api/quizzes', { deck: 'Git', count: 1 })).body;
    assert.equal(quiz.questions[0].bySocrates, false);
    assert.equal((await app.post('/api/questions/1/remove')).status, 404);
  });

  it('does not ask again about cards that already have his questions', async () => {
    await app.post('/api/questions/jobs', { tag: 'archives', count: 5 });
    mc.finish({ questions: [tf([sentIds()[0]])] });
    await latest();
    const again = await app.post('/api/questions/jobs', { tag: 'archives', count: 5 });
    assert.equal(again.status, 409);
    assert.match(again.body.error, /already written/);
    assert.equal(mc.jobs.length, 1);
  });

  it('passes on a refusal and keeps nothing', async () => {
    mc.refuse = { status: 429, body: { error: 'Daily limit reached: Socrates writes questions 2 times a day.' } };
    const r = await app.post('/api/questions/jobs', { notes: 'Notes that are long enough to be made into questions.', count: 5 });
    assert.deepEqual([r.status, r.body.error], [429, mc.refuse.body.error]);
    assert.deepEqual((await app.get('/api/notes')).body.notes, []);
    assert.equal((await latest()).job, null);
  });

  it('says so when a job ends without questions', async () => {
    await app.post('/api/questions/jobs', { deck: 'Linux', count: 5 });
    mc.finish(null, 'stopped');
    const { job } = await latest();
    assert.ok(job.finishedAt);
    assert.match(job.error, /15 minutes/);
  });

  it('notes: a quiz of their own, nothing to rate in Anki, and gone when removed', async () => {
    const notes = '# Joins\nA LEFT JOIN keeps every row of the left table, matched or not.';
    assert.equal((await app.post('/api/questions/jobs', { notes: 'short', count: 5 })).status, 400);
    await app.post('/api/questions/jobs', { notes, goal: 'tell joins apart', count: 5 });
    assert.deepEqual(mc.jobs[0].body, { title: 'Joins', count: 5, notes, goal: 'tell joins apart' });
    const source = 'keeps every row of the left table';
    mc.finish({ questions: [tf(undefined, { source, prompt: 'A LEFT JOIN drops rows of the left table.' }), tf(undefined, { source: 'not in the notes at all' })] });
    const { job } = await latest();
    assert.equal(job.added, 1);

    const quiz = (await app.post('/api/quizzes', { note: job.noteId, count: 5 })).body;
    assert.equal(quiz.questions.length, 1);
    const q = (await app.post(`/api/quizzes/${quiz.id}/questions/1/answer`, { choice: 'false' })).body;
    assert.deepEqual([q.correct, q.passage, q.note, q.card], [true, source, 'Joins', null]);
    const done = (await app.post(`/api/quizzes/${quiz.id}/finish`)).body;
    assert.deepEqual([done.score, done.review], [100, null]);
    const entry = (await app.get('/api/history')).body.history.at(-1);
    assert.deepEqual([entry.deck, entry.sessionType], ['Joins', 'notes']);

    const res = await fetch(`${app.base}/api/notes/${job.noteId}`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.deepEqual((await app.get('/api/notes')).body.notes, []);
    assert.equal((await app.post('/api/quizzes', { note: job.noteId, count: 5 })).status, 404);
    assert.equal((await app.get(`/api/quizzes/${quiz.id}`)).body.questions[0].prompt, 'A LEFT JOIN drops rows of the left table.', 'an old quiz can still be read');
    assert.deepEqual(fake.writes(), []);
  });
});
