// Checks the writer against a real Anki. Only for a throwaway one, so it is skipped unless you point at it:
//   docker run -d --rm --name anki-test -p 127.0.0.1:18765:8765 --shm-size 512m mikescherbakov/anki-desktop-docker
//   ANKI_TEST_URL=http://127.0.0.1:18765 node --test test/real-anki.test.js
// (Its built-in AnkiConnect may be older than the one in use; copy the add-on folder over if an action is missing.)
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createAnki } = require('../lib/anki');
const { createAnkiWriter } = require('../lib/anki-writer');

const url = process.env.ANKI_TEST_URL;
const DECK = 'Quizzer test';

describe('writer against a real Anki', { skip: !url && 'ANKI_TEST_URL is not set' }, () => {
  const anki = createAnki({ url, allowWrites: true });
  const writer = createAnkiWriter(anki);
  let cards;

  before(async () => {
    const others = (await anki('deckNames')).filter((d) => !['Default', DECK].includes(d));
    assert.deepEqual(others, [], 'this Anki has other decks, so it is not a throwaway one');
    await anki('createDeck', { deck: DECK });
    for (let i = 0; i < 5; i++) {
      await writer.addNotes([{ deckName: DECK, front: `q${i} ${Date.now()}`, back: 'a' }]);
    }
    cards = await anki('findCards', { query: `deck:"${DECK}"` });
  });
  after(async () => { await anki('deleteDecks', { decks: [DECK], cardsToo: true }); });

  it('logs real reviews and lets Anki schedule them', async () => {
    const [fresh, easy, review, miss, suspended] = cards;
    await anki('setDueDate', { cards: [review, miss], days: '0' });
    await anki('suspend', { cards: [suspended] });
    const out = await writer.applyRatings([
      { id: fresh, rating: 'good' }, { id: easy, rating: 'easy' }, { id: review, rating: 'good' }, { id: miss, rating: 'again' },
      { id: suspended, rating: 'good' }, { id: 5, rating: 'good' },
    ]);
    assert.equal(out.scheduled, 4);
    assert.deepEqual(out.failures.map((f) => f.id), [suspended, 5]);
    const days = new Map(out.next.map((n) => [n.cardId, n.days]));
    assert.equal(days.get(fresh), 0, 'a new card starts with learning steps');
    assert.ok(days.get(easy) >= 1);
    assert.ok(days.get(review) >= 1);
    assert.equal(days.get(miss), 0);

    const reviews = await anki('getReviewsOfCards', { cards });
    assert.deepEqual([fresh, easy, review, miss].map((id) => reviews[id].at(-1).ease), [3, 4, 3, 1]);
    const infos = await anki('cardsInfo', { cards });
    assert.equal(infos.find((c) => c.cardId === fresh).reps, 1);
    assert.equal(infos.find((c) => c.cardId === suspended).queue, -1);
  });
});
