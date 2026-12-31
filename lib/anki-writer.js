// The only file that changes anything in Anki. Call it only after Tom has pressed Confirm.
// test/no-unconfirmed-writes.test.js checks both.

const RATINGS = ['again', 'hard', 'good', 'easy'];

// Anki's answer buttons.
const EASE = { again: 1, hard: 2, good: 3, easy: 4 };

const byId = (infos) => new Map((infos || []).filter((c) => c && c.cardId).map((c) => [c.cardId, c]));

function createAnkiWriter(ankiWrite) {
  return {
    // ratings: [{ id, rating }]. Answers each card as if in Anki's own review screen, so Anki logs the
    // review and its scheduler sets the next date. Throws only if nothing was written.
    async applyRatings(ratings) {
      if (!ratings.length) return { scheduled: 0, failures: [], next: [] };
      const ids = ratings.map((r) => r.id);
      // Read first: if Anki is down, this fails before any change.
      const before = byId(await ankiWrite('cardsInfo', { cards: ids }));
      const failures = [];
      const done = [];
      for (const { id, rating } of ratings) {
        const card = before.get(id);
        if (!card) {
          failures.push({ id, error: 'This card is no longer in Anki.' });
        } else if (card.queue === -1) {
          // Answering would quietly unsuspend it.
          failures.push({ id, error: 'This card is suspended in Anki, so it was left alone.' });
        } else {
          try {
            const [ok] = await ankiWrite('answerCards', { answers: [{ cardId: id, ease: EASE[rating] }] });
            if (ok) done.push(id);
            else failures.push({ id, error: 'Anki did not accept this rating.' });
          } catch (e) {
            failures.push({ id, error: e.message });
          }
        }
      }
      let after = new Map();
      try {
        if (done.length) after = byId(await ankiWrite('cardsInfo', { cards: done }));
      } catch {
        // The ratings are saved; only the next dates are missing.
      }
      // days: 0 means it comes back today (learning steps).
      const next = done.filter((id) => after.has(id))
        .map((id) => ({ cardId: id, days: after.get(id).queue === 2 ? after.get(id).interval : 0 }));
      return { scheduled: done.length, failures, next };
    },

    // One by one, so a duplicate does not fail the rest.
    async addNotes(cards) {
      const added = [];
      const failures = [];
      for (const [index, card] of cards.entries()) {
        try {
          const noteId = await ankiWrite('addNote', {
            note: {
              deckName: card.deckName,
              modelName: 'Basic',
              fields: { Front: card.front, Back: card.back },
              options: { allowDuplicate: false },
              tags: card.tags || [],
            },
          });
          added.push({ index, noteId, front: card.front, deckName: card.deckName });
        } catch (e) {
          failures.push({ index, front: card.front, error: e.message });
        }
      }
      return { added, failures };
    },
  };
}

module.exports = { createAnkiWriter, RATINGS };
