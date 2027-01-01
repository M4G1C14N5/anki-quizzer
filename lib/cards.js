// Local copy of the Anki cards and the links between them. Read-only towards Anki.

const crypto = require('crypto');
const { transaction } = require('./db');
const { stripHtml } = require('./text');

const BATCH = 200;

function contentHash(front, back) {
  return crypto.createHash('sha256').update(JSON.stringify([front, back])).digest('hex').slice(0, 16);
}

async function inBatches(ids, fetchBatch) {
  const out = [];
  // One request at a time: AnkiConnect drops connections in a burst.
  for (let i = 0; i < ids.length; i += BATCH) {
    out.push(...((await fetchBatch(ids.slice(i, i + BATCH))) || []));
  }
  return out;
}

async function readCards(anki) {
  const cardIds = (await anki('findCards', { query: 'deck:*' })) || [];
  const due = new Set((await anki('findCards', { query: 'is:due' })) || []);
  const infos = (await inBatches(cardIds, (cards) => anki('cardsInfo', { cards })))
    .filter((c) => c && c.cardId && c.fields);
  // cardsInfo has no tags, only notesInfo does.
  const noteIds = [...new Set(infos.map((c) => c.note).filter(Boolean))];
  const notes = await inBatches(noteIds, (ids) => anki('notesInfo', { notes: ids }));
  const tagsByNote = new Map(notes.filter((n) => n && n.noteId).map((n) => [n.noteId, n.tags || []]));

  return infos.map((c) => {
    const fields = Object.values(c.fields).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const front = stripHtml(fields[0]?.value);
    const back = stripHtml(fields[1]?.value);
    return {
      id: c.cardId,
      noteId: c.note || 0,
      deck: c.deckName || '',
      front,
      back,
      hash: contentHash(front, back),
      interval: c.interval || 0,
      factor: c.factor || 0,
      reps: c.reps || 0,
      lapses: c.lapses || 0,
      due: due.has(c.cardId),
      tags: tagsByNote.get(c.note) || [],
    };
  });
}

function getMeta(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
}

function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

function writeCards(db, cards, now = new Date()) {
  const at = now.toISOString();
  return transaction(db, () => {
    const before = new Map(
      db.prepare('SELECT id, content_hash FROM cards WHERE deleted_at IS NULL').all().map((r) => [r.id, r.content_hash]),
    );
    if (!cards.length && before.size) {
      throw new Error('Anki returned no cards. Keeping the last copy, because the Anki profile may still be loading.');
    }

    const upsert = db.prepare(`
      INSERT INTO cards (id, note_id, deck, front, back, content_hash, interval, factor, reps, lapses, is_due, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT (id) DO UPDATE SET
        note_id = excluded.note_id, deck = excluded.deck, front = excluded.front, back = excluded.back,
        content_hash = excluded.content_hash, interval = excluded.interval, factor = excluded.factor,
        reps = excluded.reps, lapses = excluded.lapses, is_due = excluded.is_due, deleted_at = NULL`);
    const clearTags = db.prepare('DELETE FROM card_tags WHERE card_id = ?');
    const addTag = db.prepare('INSERT OR IGNORE INTO card_tags (card_id, tag) VALUES (?, ?)');
    const counts = { total: cards.length, added: 0, changed: 0, removed: 0 };

    for (const c of cards) {
      if (!before.has(c.id)) counts.added++;
      else if (before.get(c.id) !== c.hash) counts.changed++;
      before.delete(c.id);
      upsert.run(c.id, c.noteId, c.deck, c.front, c.back, c.hash, c.interval, c.factor, c.reps, c.lapses, c.due ? 1 : 0);
      clearTags.run(c.id);
      for (const tag of c.tags) addTag.run(c.id, tag);
    }

    // Whatever is left was not in Anki any more.
    const remove = db.prepare('UPDATE cards SET deleted_at = ? WHERE id = ?');
    for (const id of before.keys()) {
      remove.run(at, id);
      clearTags.run(id);
      counts.removed++;
    }

    // A tag on nearly every card says little about how two cards relate; a rare one says a lot.
    db.exec('DELETE FROM tag_stats');
    db.prepare(`
      INSERT INTO tag_stats (tag, card_count, deck_count, weight)
      SELECT t.tag, count(*), count(DISTINCT c.deck), ln(1.0 * max(?, 1) / count(*))
      FROM card_tags t JOIN cards c ON c.id = t.card_id
      GROUP BY t.tag`).run(cards.length);

    setMeta(db, 'synced_at', at);
    return counts;
  });
}

// Keeps the copy fresh. Concurrent callers share one sync.
function createSync({ db, anki, maxAgeMs = 60_000, now = () => Date.now(), onSync = () => {} }) {
  let running = null;
  let lastSuccess = null;

  function run() {
    running ??= (async () => {
      const cards = await readCards(anki);
      const counts = writeCards(db, cards, new Date(now()));
      onSync(counts);
      lastSuccess = now();
      return counts;
    })().finally(() => { running = null; });
    return running;
  }

  return {
    run,
    // Uses the last copy when Anki can not be read. Throws only if there is no copy at all.
    async ensureFresh() {
      if (lastSuccess !== null && now() - lastSuccess < maxAgeMs) return { stale: false };
      try {
        await run();
        return { stale: false };
      } catch (e) {
        if (!getMeta(db, 'synced_at')) throw e;
        console.warn(`[sync] using the last copy: ${e.message}`);
        return { stale: true, error: e.message };
      }
    },
  };
}

const CARD_COLUMNS = 'c.id, c.deck, c.front, c.back, c.content_hash AS hash, c.interval, c.factor, c.reps, c.lapses, c.is_due AS due';

// A deck includes its subdecks, as in Anki.
const IN_DECK = "(c.deck = $deck OR substr(c.deck, 1, length($deck) + 2) = $deck || '::')";

function withTags(db, rows) {
  const tags = db.prepare('SELECT tag FROM card_tags WHERE card_id = ? ORDER BY tag');
  return rows.map((r) => ({ ...r, due: Boolean(r.due), isNew: !r.due && !r.reps && !r.interval, tags: tags.all(r.id).map((t) => t.tag) }));
}

// No deck and no tag means every card.
function listCards(db, { deck = null, tag = null } = {}) {
  return withTags(db, db.prepare(`
    SELECT ${CARD_COLUMNS} FROM cards c
    WHERE c.deleted_at IS NULL
      AND ($deck IS NULL OR ${IN_DECK})
      AND ($tag IS NULL OR EXISTS (SELECT 1 FROM card_tags t WHERE t.card_id = c.id AND t.tag = $tag))
    ORDER BY c.id`).all({ $deck: deck, $tag: tag }));
}

function getCard(db, id) {
  return withTags(db, db.prepare(`SELECT ${CARD_COLUMNS} FROM cards c WHERE c.id = ? AND c.deleted_at IS NULL`).all(id))[0] || null;
}

// What to study now, as Anki would: due cards, then cards never reviewed. Cards that Anki has planned for later
// only come up when nothing else is left, because that is extra practice. cards: in random order.
function upForReview(cards, count) {
  const now = [...cards.filter((c) => c.due), ...cards.filter((c) => c.isNew)];
  return (now.length ? now : cards).slice(0, count);
}

const MIN_LINK = 1; // a shared `cli-basics` alone is not a real connection

// Cards that share tags with this one, strongest link first.
function linkedCards(db, id, { limit = 10, otherDecks = false } = {}) {
  const rows = db.prepare(`
    SELECT ${CARD_COLUMNS}, sum(s.weight) AS strength, json_group_array(t.tag ORDER BY s.weight DESC, t.tag) AS shared
    FROM card_tags mine
    JOIN card_tags t ON t.tag = mine.tag AND t.card_id <> mine.card_id
    JOIN tag_stats s ON s.tag = t.tag
    JOIN cards c ON c.id = t.card_id AND c.deleted_at IS NULL
    WHERE mine.card_id = $id
      AND ($other = 0 OR c.deck <> (SELECT deck FROM cards WHERE id = $id))
    GROUP BY c.id
    ORDER BY strength DESC, c.id
    LIMIT $limit`).all({ $id: id, $other: otherDecks ? 1 : 0, $limit: limit });
  return withTags(db, rows).map((r) => ({ ...r, shared: JSON.parse(r.shared) }));
}

function listTags(db, { deck = null } = {}) {
  return db.prepare(`
    SELECT s.tag, s.card_count AS cards, s.weight,
           (SELECT json_group_array(DISTINCT c.deck) FROM card_tags t JOIN cards c ON c.id = t.card_id WHERE t.tag = s.tag) AS decks
    FROM tag_stats s
    WHERE $deck IS NULL OR EXISTS (
      SELECT 1 FROM card_tags t JOIN cards c ON c.id = t.card_id WHERE t.tag = s.tag AND ${IN_DECK})
    ORDER BY s.tag`).all({ $deck: deck }).map((r) => ({ ...r, decks: JSON.parse(r.decks).sort() }));
}

module.exports = { readCards, writeCards, createSync, listCards, upForReview, getCard, linkedCards, MIN_LINK, listTags, getMeta, setMeta };
