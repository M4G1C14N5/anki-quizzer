// What Socrates gets besides the cards: what went wrong in quizzes, and cards from other decks on the same topics.

const { linkedCards, MIN_LINK } = require('./cards');

const MAX_MISSED = 2; // for each card
const MAX_RELATED = 8;
const MISSED_DAYS = 30;

// Questions whose latest answer in the last weeks was wrong, by card id.
function missedQuestions(db, cardIds, now = new Date()) {
  const rows = db.prepare(`
    SELECT q.card_id AS cardId, q.type, q.prompt, q.code, q.options, a.option_order AS optionOrder, a.response
    FROM quiz_questions a JOIN questions q ON q.id = a.question_id
    WHERE q.card_id IN (SELECT value FROM json_each(?)) AND q.status = 'active' AND a.correct = 0 AND a.answered_at >= ?
      AND NOT EXISTS (SELECT 1 FROM quiz_questions b WHERE b.question_id = a.question_id AND b.answered_at > a.answered_at)
    ORDER BY a.answered_at DESC`)
    .all(JSON.stringify(cardIds), new Date(now.getTime() - MISSED_DAYS * 86_400_000).toISOString());
  const byCard = new Map();
  for (const r of rows) {
    const list = byCard.get(r.cardId) || byCard.set(r.cardId, []).get(r.cardId);
    if (list.length >= MAX_MISSED) continue;
    let answered = r.response || '';
    if (r.type === 'mc') { // stored as the letter that was shown
      const index = JSON.parse(r.optionOrder)[answered.charCodeAt(0) - 65];
      answered = JSON.parse(r.options)[index]?.text || '';
    }
    list.push({ question: (r.code ? `${r.prompt}\n${r.code}` : r.prompt).slice(0, 1000), answered: answered.slice(0, 500) });
  }
  return byCard;
}

// The strongest links to cards in other decks.
function relatedCards(db, cards) {
  const own = new Set(cards.map((c) => c.id));
  const found = new Map();
  for (const card of cards) {
    for (const l of linkedCards(db, card.id, { limit: 3, otherDecks: true })) {
      if (l.strength >= MIN_LINK && !own.has(l.id) && !(found.get(l.id)?.strength >= l.strength)) found.set(l.id, l);
    }
  }
  return [...found.values()].sort((a, b) => b.strength - a.strength).slice(0, MAX_RELATED)
    .filter((c) => c.front.trim())
    .map((c) => ({ deck: c.deck.slice(0, 200), front: c.front.slice(0, 1000), back: c.back.slice(0, 1000), topics: c.shared.slice(0, 10) }));
}

// Adds the background to a session request, as far as it fits. The cards matter most.
function withBackground(body, { missed, related }, maxChars) {
  const size = (b) => JSON.stringify(b).length;
  const cards = body.cards.map((c) => (missed.has(c.id) ? { ...c, missed: missed.get(c.id) } : c));
  const tries = [{ ...body, cards, ...(related.length ? { related } : {}) }, { ...body, cards }];
  return tries.find((b) => size(b) <= maxChars) || body;
}

module.exports = { missedQuestions, relatedCards, withBackground };
