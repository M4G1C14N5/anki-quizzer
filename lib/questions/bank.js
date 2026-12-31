// The stored questions. Keeps them in step with the cards.

const crypto = require('crypto');
const { transaction } = require('../db');
const { listCards, listTags, getMeta, setMeta } = require('../cards');
const { questionsFor, GENERATOR_VERSION } = require('./generate');

function questionKey(q) {
  const content = [q.type, q.cardId, q.prompt, q.code, q.options, q.answer, ...(q.noteId ? [q.noteId] : [])];
  return crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

// q: { cardId or noteId, slot, type, skill, source, prompt, code, options, answer, explanation, passage? }
// cards: every card the text comes from, the tested card included.
// Returns the id, or null for a question that Tom removed: it stays removed.
// Call inside a transaction.
function storeQuestion(db, q, cards, now = new Date()) {
  const key = questionKey(q);
  const row = db.prepare(`
    INSERT INTO questions (key, card_id, note_id, slot, type, skill, source, prompt, code, options, answer, explanation, passage, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET status = 'active', slot = excluded.slot, explanation = excluded.explanation
      WHERE status <> 'removed'
    RETURNING id`).get(
    key, q.cardId ?? null, q.noteId ?? null, q.slot ?? `${q.source}:${key.slice(0, 16)}`, q.type, q.skill, q.source, q.prompt, q.code ?? null,
    q.options ? JSON.stringify(q.options) : null, q.answer, q.explanation ?? null, q.passage ?? null, now.toISOString(),
  );
  if (!row) return null;
  const { id } = row;
  db.prepare('DELETE FROM question_cards WHERE question_id = ?').run(id);
  const link = db.prepare('INSERT OR IGNORE INTO question_cards (question_id, card_id, card_hash) VALUES (?, ?, ?)');
  for (const c of cards) link.run(id, c.id, c.hash);
  return id;
}

// Puts the other cards in order of how closely they relate to `card`: shared tags first, then the same
// deck. Ties get a fixed but scattered order, so the first cards of a deck do not end up everywhere.
function byRelation(card, cards, weights) {
  const mine = new Set(card.tags);
  const scatter = (id) => crypto.createHash('md5').update(`${card.id}:${id}`).digest('hex');
  return cards.filter((c) => c.id !== card.id)
    .map((c) => ({
      c, strength: c.tags.reduce((sum, t) => sum + (mine.has(t) ? weights.get(t) : 0), 0), same: Number(c.deck === card.deck), tie: scatter(c.id),
    }))
    .sort((a, b) => b.strength - a.strength || b.same - a.same || (a.tie < b.tie ? -1 : 1))
    .map(({ c }) => c);
}

// Retires questions whose cards changed, then fills the gaps. Safe to run at any time.
function refreshBank(db) {
  return transaction(db, () => {
    let retired = Number(db.prepare(`
      UPDATE questions SET status = 'retired'
      WHERE status = 'active' AND id IN (
        SELECT qc.question_id FROM question_cards qc JOIN cards c ON c.id = qc.card_id
        WHERE c.deleted_at IS NOT NULL OR c.content_hash <> qc.card_hash)`).run().changes);
    if (getMeta(db, 'generator_version') !== String(GENERATOR_VERSION)) {
      retired += Number(db.prepare("UPDATE questions SET status = 'retired' WHERE status = 'active' AND source = 'card'").run().changes);
      setMeta(db, 'generator_version', GENERATOR_VERSION);
    }

    const cards = listCards(db);
    const weights = new Map(listTags(db).map((t) => [t.tag, t.weight]));
    const slotsOf = db.prepare("SELECT slot FROM questions WHERE card_id = ? AND status = 'active'");
    let added = 0;
    for (const card of cards) {
      const have = new Set(slotsOf.all(card.id).map((r) => r.slot));
      const related = byRelation(card, cards, weights);
      for (const q of questionsFor(card, related)) {
        if (have.has(q.slot)) continue;
        storeQuestion(db, { ...q, cardId: card.id, source: 'card' }, [card, ...q.cards]);
        added++;
      }
    }
    return { added, retired };
  });
}

function bankStats(db) {
  return db.prepare(`
    SELECT type, skill, source, count(*) AS questions FROM questions
    WHERE status = 'active' GROUP BY type, skill, source ORDER BY type, skill, source`).all().map((r) => ({ ...r }));
}

module.exports = { refreshBank, storeQuestion, bankStats };
