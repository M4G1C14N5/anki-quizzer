// Tom's rule: nothing is written to Anki before he presses Confirm.
// Everything that is not a known read counts as a write (see helpers/fake-anki.js).
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createAnki } = require('../lib/anki');
const { startFakeAnki } = require('./helpers/fake-anki');
const { startApp } = require('./helpers/app');

const root = path.join(__dirname, '..');

describe('no Anki write before Confirm', () => {
  let fake; let app;
  beforeEach(async () => { fake = await startFakeAnki(); app = await startApp({ ANKI_URL: fake.url }); });
  afterEach(async () => { await app.stop(); await fake.close(); });

  // Every way to end a quiz. Each returns the review to confirm (null if there is nothing to rate).
  const legacy = (mode) => async () => {
    const { cards } = (await app.post('/api/quiz', { deck: 'Git', count: 4, mode })).body;
    const results = cards.map((c, i) => (mode === 'mc' ? { id: c.id, correct: i > 0 } : { id: c.id, rating: i > 0 ? 'easy' : 'again' }));
    return (await app.post('/api/finish', { deck: 'Git', mode, count: 4, results })).body.review;
  };
  const PATHS = {
    recall: legacy('recall'),
    'multiple choice': legacy('mc'),
    'mixed quiz': async () => {
      const { body: quiz } = await app.post('/api/quizzes', { deck: 'Git', count: 4, connected: false });
      for (const q of quiz.questions) {
        const answer = { mc: { choice: 'A' }, tf: { choice: 'true' }, short: { text: 'x', correct: true } }[q.type];
        assert.equal((await app.post(`/api/quizzes/${quiz.id}/questions/${q.position}/answer`, answer)).status, 200);
      }
      return (await app.post(`/api/quizzes/${quiz.id}/finish`)).body.review;
    },
  };

  for (const [name, finish] of Object.entries(PATHS)) {
    it(`${name}: writes only after Confirm, and only once`, async () => {
      const review = await finish();
      assert.equal(review.ratings.length, 4);
      assert.deepEqual(fake.writes(), []);

      const [dropped, ...kept] = review.ratings;
      const ratings = kept.map((r) => ({ ...r, rating: 'good' }));
      const [first, second] = await Promise.all([1, 2].map(() => app.post(`/api/reviews/${review.id}/confirm`, { ratings })));
      assert.deepEqual([first.status, second.status].sort(), [200, 409]);
      assert.ok(fake.writes().length > 0);
      const written = new Set(fake.writes().flatMap((w) => w.params.cards));
      assert.deepEqual([...written].sort(), kept.map((r) => r.cardId).sort());
      assert.ok(!written.has(dropped.cardId), 'a card Tom left out is not touched');
      assert.equal(fake.writes().filter((w) => w.action === 'setDueDate').length, 1);
    });
  }

  it('a notes quiz has nothing to confirm', async () => {
    const { body } = await app.post('/api/finish', { mode: 'mc', sessionType: 'cluster', results: [{ id: 'session-0', correct: true, sessionType: 'cluster' }] });
    assert.equal(body.review, null);
    assert.deepEqual(fake.writes(), []);
  });

  it('refuses a confirmation that does not match the review', async () => {
    const review = await PATHS.recall();
    const confirm = (ratings) => app.post(`/api/reviews/${review.id}/confirm`, ratings && { ratings });
    assert.equal((await confirm()).status, 400);
    assert.equal((await confirm([])).status, 400);
    assert.equal((await confirm([{ cardId: 1, rating: 'good' }])).status, 400);
    assert.equal((await confirm([{ ...review.ratings[0], rating: 'perfect' }])).status, 400);
    assert.equal((await app.post('/api/reviews/999/confirm', { ratings: review.ratings })).status, 404);
    assert.deepEqual(fake.writes(), []);
  });

  it('can be confirmed again after Anki was down', async () => {
    const review = await PATHS.recall();
    fake.down = true;
    assert.equal((await app.post(`/api/reviews/${review.id}/confirm`, { ratings: review.ratings })).status, 503);
    fake.down = false;
    const { status, body } = await app.post(`/api/reviews/${review.id}/confirm`, { ratings: review.ratings });
    assert.equal(status, 200);
    assert.equal(body.scheduled, 4);
  });

  it('the normal Anki client can not write', async () => {
    const anki = createAnki({ url: fake.url });
    for (const action of ['setDueDate', 'setEaseFactors', 'answerCards', 'addNote', 'deleteNotes', 'multi', 'sync']) {
      await assert.rejects(anki(action), /not a read/, action);
    }
    assert.deepEqual(fake.calls.filter((c) => c.action === 'setDueDate'), []);
  });

  it('only the writer can change Anki, and only the confirm routes use it', () => {
    const files = ['server.js', ...['lib', 'routes'].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true }).map((f) => path.join(d, f)))]
      .filter((f) => f.endsWith('.js'));
    const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
    assert.deepEqual(files.filter((f) => /allowWrites: true/.test(read(f))), ['server.js']);
    assert.equal(read('server.js').match(/allowWrites: true/g).length, 1);

    const routes = read('server.js').split(/^app\.(?=get|post|put|delete)/m);
    const using = routes.slice(1).filter((r) => r.includes('ankiWriter')).map((r) => r.split('\n')[0].match(/'([^']+)'/)[1]);
    assert.deepEqual(using.sort(), ['/api/reviews/:id/confirm', '/api/tutor/:taskId/apply']);
    assert.equal(routes[0].match(/ankiWriter\b/g).length, 1, 'only defined outside the routes');
  });
});
