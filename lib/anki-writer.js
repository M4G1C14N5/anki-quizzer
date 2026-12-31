// The only file that changes anything in Anki. Call it only after Tom has pressed Confirm.
// test/no-unconfirmed-writes.test.js checks both.

const RATINGS = ['again', 'hard', 'good', 'easy'];

// AnkiConnect's setDueDate works in whole days, so again and hard are due right away.
const SCHEDULE = {
  again: { days: '0', easeDelta: -50 },
  hard: { days: '0', easeDelta: -50 },
  good: { days: '1', easeDelta: 0 },
  easy: { days: '4', easeDelta: 100 },
};

function createAnkiWriter(ankiWrite) {
  return {
    // ratings: [{ id, rating }]. Throws only if nothing was written.
    async applyRatings(ratings) {
      const failures = [];
      let scheduled = 0;
      if (!ratings.length) return { scheduled, failures };
      // Read first: if Anki is down, this fails before any change.
      const infos = await ankiWrite('cardsInfo', { cards: ratings.map((r) => r.id) });
      const factors = new Map(infos.filter((c) => c && c.cardId).map((c) => [c.cardId, c.factor || 2500]));

      const byDays = new Map();
      for (const { id, rating } of ratings) {
        if (!factors.has(id)) {
          failures.push({ id, error: 'This card is no longer in Anki.' });
          continue;
        }
        const { days } = SCHEDULE[rating];
        byDays.set(days, [...(byDays.get(days) || []), { id, rating }]);
      }
      const eased = [];
      for (const [days, group] of byDays) {
        try {
          await ankiWrite('setDueDate', { cards: group.map((r) => r.id), days });
          scheduled += group.length;
          eased.push(...group.filter((r) => SCHEDULE[r.rating].easeDelta));
        } catch (e) {
          for (const { id } of group) failures.push({ id, error: `setDueDate: ${e.message}` });
        }
      }
      if (eased.length) {
        try {
          await ankiWrite('setEaseFactors', {
            cards: eased.map((r) => r.id),
            easeFactors: eased.map((r) => Math.max(1300, Math.min(5000, factors.get(r.id) + SCHEDULE[r.rating].easeDelta))),
          });
        } catch (e) {
          for (const { id } of eased) failures.push({ id, error: `setEaseFactors: ${e.message}` });
        }
      }
      return { scheduled, failures };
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
