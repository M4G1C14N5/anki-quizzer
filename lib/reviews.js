// Ratings waiting for Tom's confirmation. Ending a quiz only creates one of these.

const { RATINGS } = require('./anki-writer');

function problem(status, message, extra) {
  return Object.assign(new Error(message), { status, extra });
}

// Anki treats an early review like a normal one: "good" on a card due in 10 days moves it to about 22.
// So a pass on a card that is not due yet is held back, unless Tom chooses to save it.
function isEarly(db, cardId) {
  const c = db.prepare('SELECT is_due, reps, interval FROM cards WHERE id = ?').get(cardId);
  return Boolean(c) && !c.is_due && (c.reps > 0 || c.interval > 0);
}

// ratings: [{ cardId, rating }]. Returns null if there is nothing to rate.
function createReview(db, { ratings, quizId = null, now = new Date() }) {
  const existing = quizId && db.prepare('SELECT id FROM reviews WHERE quiz_id = ?').get(quizId);
  if (existing) return getReview(db, existing.id);
  const byCard = new Map(ratings.map((r) => [r.cardId, {
    cardId: r.cardId, rating: r.rating, early: r.rating !== 'again' && isEarly(db, r.cardId),
  }]));
  if (!byCard.size) return null;
  const { id } = db.prepare('INSERT INTO reviews (quiz_id, proposed, created_at) VALUES (?, ?, ?) RETURNING id')
    .get(quizId, JSON.stringify([...byCard.values()]), now.toISOString());
  return getReview(db, id);
}

function getReview(db, id) {
  const row = db.prepare('SELECT * FROM reviews WHERE id = ?').get(Number(id) || 0);
  if (!row) throw problem(404, 'No such review.');
  return {
    id: row.id,
    ratings: JSON.parse(row.confirmed || row.proposed),
    confirmedAt: row.confirmed_at,
    result: row.result ? JSON.parse(row.result) : null,
  };
}

// chosen: the ratings as Tom left them. Cards left out are not touched.
async function confirmReview(db, id, chosen, writer, now = new Date()) {
  const review = getReview(db, id);
  if (!Array.isArray(chosen) || !chosen.length) throw problem(400, 'ratings must be a list with at least one card.');
  const offered = new Set(review.ratings.map((r) => r.cardId));
  const ratings = new Map();
  for (const r of chosen) {
    if (!r || !offered.has(r.cardId)) throw problem(400, 'ratings has a card that was not in this review.');
    if (!RATINGS.includes(r.rating)) throw problem(400, `rating must be one of: ${RATINGS.join(', ')}.`);
    ratings.set(r.cardId, r.rating);
  }
  const final = [...ratings].map(([cardId, rating]) => ({ cardId, rating }));

  // Claimed before writing, so a double click can not write twice.
  const claimed = db.prepare('UPDATE reviews SET confirmed_at = ?, confirmed = ? WHERE id = ? AND confirmed_at IS NULL')
    .run(now.toISOString(), JSON.stringify(final), review.id);
  if (!claimed.changes) throw problem(409, 'These ratings were already confirmed.', { result: review.result });
  let result;
  try {
    result = await writer.applyRatings(final.map((r) => ({ id: r.cardId, rating: r.rating })));
  } catch (e) {
    // Nothing was written, so it can be tried again.
    db.prepare('UPDATE reviews SET confirmed_at = NULL, confirmed = NULL WHERE id = ?').run(review.id);
    throw e;
  }
  db.prepare('UPDATE reviews SET result = ? WHERE id = ?').run(JSON.stringify(result), review.id);
  return result;
}

module.exports = { isEarly, createReview, getReview, confirmReview };
