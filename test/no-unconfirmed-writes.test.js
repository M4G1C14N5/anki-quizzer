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
  beforeEach(async () => { fake = await startFakeAnki(); for (const c of fake.cards) c.due = true; app = await startApp({ ANKI_URL: fake.url }); });
  afterEach(async () => { await app.stop(); await fake.close(); });

  // Every way to end a quiz. Each returns the review to confirm (null if there is nothing to rate).
  const cards = async () => {
    const { cards: list } = (await app.post('/api/quiz', { deck: 'Git', count: 4 })).body;
    const results = list.map((c, i) => ({ id: c.id, rating: i > 0 ? 'easy' : 'again' }));
    return (await app.post('/api/finish', { deck: 'Git', count: 4, results })).body.review;
  };
  const quiz = (types) => async () => {
    const { body } = await app.post('/api/quizzes', { deck: 'Git', count: 4, connected: false, types });
    for (const q of body.questions) {
      const answer = { mc: { choice: 'A' }, tf: { choice: 'true' }, short: { text: 'x', correct: true } }[q.type];
      assert.equal((await app.post(`/api/quizzes/${body.id}/questions/${q.position}/answer`, answer)).status, 200);
    }
    return (await app.post(`/api/quizzes/${body.id}/finish`)).body.review;
  };
  const PATHS = {
    cards,
    'mixed quiz': quiz(),
    'multiple choice': quiz(['mc']),
    'true or false': quiz(['tf']),
    'short answer': quiz(['short']),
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
      assert.ok(fake.writes().every((w) => w.action === 'answerCards'), 'only as real reviews');
      const byId = (a, b) => a.cardId - b.cardId;
      assert.deepEqual(fake.answered().sort(byId), kept.map((r) => ({ cardId: r.cardId, ease: 3 })).sort(byId));
      assert.ok(!fake.answered().some((a) => a.cardId === dropped.cardId), 'a card Tom left out is not touched');
    });
  }

  it('refuses results that are not card ratings', async () => {
    for (const results of [[], [{ id: 'session-0', rating: 'good' }], [{ id: 1008, correct: true }]]) {
      assert.equal((await app.post('/api/finish', { results })).status, 400);
    }
    assert.deepEqual(fake.writes(), []);
  });

  it('refuses a confirmation that does not match the review', async () => {
    const review = await PATHS.cards();
    const confirm = (ratings) => app.post(`/api/reviews/${review.id}/confirm`, ratings && { ratings });
    assert.equal((await confirm()).status, 400);
    assert.equal((await confirm([])).status, 400);
    assert.equal((await confirm([{ cardId: 1, rating: 'good' }])).status, 400);
    assert.equal((await confirm([{ ...review.ratings[0], rating: 'perfect' }])).status, 400);
    assert.equal((await app.post('/api/reviews/999/confirm', { ratings: review.ratings })).status, 404);
    assert.deepEqual(fake.writes(), []);
  });

  it('can be confirmed again after Anki was down', async () => {
    const review = await PATHS.cards();
    fake.down = true;
    assert.equal((await app.post(`/api/reviews/${review.id}/confirm`, { ratings: review.ratings })).status, 503);
    fake.down = false;
    const { status, body } = await app.post(`/api/reviews/${review.id}/confirm`, { ratings: review.ratings });
    assert.equal(status, 200);
    assert.equal(body.scheduled, 4);
  });

  it('holds back a pass on a card that is not due yet, but not a miss', async () => {
    const git = fake.cards.filter((c) => c.deck === 'Git');
    git.forEach((c, i) => { c.due = i === 0; });
    Object.assign(git[3], { reps: 0, interval: 0 }); // a new card
    const results = [['good', 0], ['good', 1], ['again', 2], ['easy', 3]].map(([rating, i]) => ({ id: git[i].id, rating }));
    await app.post('/api/quiz', { deck: 'Git', count: 4 });
    const { review } = (await app.post('/api/finish', { results })).body;
    assert.deepEqual(review.ratings.map((r) => r.early), [false, true, false, false]);
  });

  it('leaves suspended and deleted cards alone, and says when the others come back', async () => {
    const review = await PATHS.cards();
    const [suspended, deleted, ok] = review.ratings.map((r) => r.cardId);
    fake.cards.find((c) => c.id === suspended).suspended = true;
    fake.cards = fake.cards.filter((c) => c.id !== deleted);
    const ratings = [suspended, deleted, ok].map((cardId) => ({ cardId, rating: 'good' }));
    const { body } = await app.post(`/api/reviews/${review.id}/confirm`, { ratings });
    assert.equal(body.scheduled, 1);
    assert.deepEqual(body.next, [{ cardId: ok, days: 3 }]);
    assert.match(body.failures.find((f) => f.id === suspended).error, /suspended/);
    assert.match(body.failures.find((f) => f.id === deleted).error, /no longer in Anki/);
    assert.deepEqual(fake.answered(), [{ cardId: ok, ease: 3 }]);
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
