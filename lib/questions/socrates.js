// Questions written by Socrates, through Mission Control (docs/adr/0002). A job sends up to 10 cards, or
// notes, and brings back questions for the bank. Only started by a button; Mission Control sets the limits.

const { transaction } = require('../db');
const { listCards, linkedCards, MIN_LINK } = require('../cards');
const { isBasicCommand } = require('./classify');
const { storeQuestion } = require('./bank');

const MAX_CARDS = 10;
const MAX_LINKED = 3; // of those, from other decks
const MAX_COUNT = 20;
const NOTES = { min: 40, max: 20000 };
const MAX_FIELD = 2000;
const MAX_OPTIONS = 6;
const ENDED = ['completed', 'failed', 'stopped', 'blocked', 'interrupted'];

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}
const text = (v, max = MAX_FIELD) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const plain = (s) => String(s).toLowerCase().replace(/[\s*_`#>-]+/g, ' ').trim();

// --- What to send --------------------------------------------------------

// Cards without questions from Socrates yet, due ones first, plus the cards they are linked to in other decks.
function pickCards(db, { deck, tag }) {
  const have = new Set(db.prepare(`
    SELECT DISTINCT qc.card_id AS id FROM question_cards qc JOIN questions q ON q.id = qc.question_id
    WHERE q.source = 'socrates' AND q.status = 'active'`).all().map((r) => r.id));
  const inScope = listCards(db, { deck, tag });
  if (!inScope.length) throw problem(404, 'No cards found here.');
  const fresh = inScope.filter((c) => !have.has(c.id)).sort((a, b) => b.due - a.due);
  if (!fresh.length) throw problem(409, 'Socrates has already written questions for all of these cards.');

  const scopeIds = new Set(inScope.map((c) => c.id));
  const linked = new Map();
  for (const c of fresh.slice(0, MAX_CARDS)) {
    for (const l of linkedCards(db, c.id, { limit: 2, otherDecks: true })) {
      if (l.strength >= MIN_LINK && !scopeIds.has(l.id) && linked.size < MAX_LINKED) linked.set(l.id, l);
    }
  }
  return [...fresh.slice(0, MAX_CARDS - linked.size), ...linked.values()];
}

function existingPrompts(db, cards) {
  return db.prepare(`
    SELECT DISTINCT q.prompt, q.code FROM questions q JOIN question_cards qc ON qc.question_id = q.id
    WHERE q.status <> 'retired' AND qc.card_id IN (SELECT value FROM json_each(?)) LIMIT 100`)
    .all(JSON.stringify(cards.map((c) => c.id)))
    .map((r) => (r.code ? `${r.prompt} ${r.code}` : r.prompt).slice(0, 500));
}

// input: { deck, tag, count } or { notes, goal, count } -> { body, cards | note }
function prepareJob(db, input = {}) {
  const count = Number(input.count ?? 10);
  if (!Number.isInteger(count) || count < 1) throw problem(400, 'count must be a whole number of at least 1.');
  const capped = Math.min(count, MAX_COUNT);
  if (input.notes !== undefined) {
    const notes = text(input.notes, Infinity);
    if (notes.length < NOTES.min) throw problem(400, 'These notes are too short to make questions from.');
    if (notes.length > NOTES.max) throw problem(400, `These notes are too long: at most ${NOTES.max} characters, this is ${notes.length}.`);
    const goal = text(input.goal, 500);
    const title = notes.split('\n').map((l) => l.replace(/^[\s#>*-]+/, '').trim()).find(Boolean).slice(0, 60);
    return { note: { title, goal, text: notes }, body: { title, count: capped, notes, ...(goal ? { goal } : {}) } };
  }
  const deck = text(input.deck) && input.deck !== 'All' ? text(input.deck) : null;
  const tag = text(input.tag) || null;
  if (!deck && !tag) throw problem(400, 'Pick a deck or a topic first.');
  const cards = pickCards(db, { deck, tag });
  return {
    cards,
    body: {
      title: (deck && tag ? `${tag} in ${deck}` : deck || tag).slice(0, 120),
      count: capped,
      cards: cards.map((c) => ({
        id: c.id, deck: c.deck.slice(0, 200), tags: c.tags.filter((t) => t.length <= 60).slice(0, 20), front: text(c.front) || '(empty)', back: text(c.back),
      })),
      existing: existingPrompts(db, cards),
    },
  };
}

function recordJob(db, taskId, { cards, note }, now = new Date()) {
  return transaction(db, () => {
    const at = now.toISOString();
    const noteId = note
      ? db.prepare('INSERT INTO notes (title, goal, text, created_at) VALUES (?, ?, ?, ?) RETURNING id').get(note.title, note.goal || null, note.text, at).id
      : null;
    return db.prepare('INSERT INTO question_jobs (task_id, note_id, cards, created_at) VALUES (?, ?, ?, ?) RETURNING id')
      .get(taskId, noteId, cards ? JSON.stringify(cards.map((c) => ({ id: c.id, hash: c.hash }))) : null, at).id;
  });
}

// --- What comes back -------------------------------------------------------

// One question as the bank stores it, or null if it is not sound. Mission Control checks too; this is
// what decides what gets into the bank.
function cleanQuestion(raw, { cardIds, notes }) {
  if (!raw || typeof raw !== 'object') return null;
  const prompt = text(raw.prompt, 1000);
  const code = typeof raw.code === 'string' ? raw.code.replace(/^\n+|\s+$/g, '').slice(0, 3000) || null : null;
  const explanation = text(raw.explanation, 1000);
  if (!prompt || !explanation || !['mc', 'tf', 'short'].includes(raw.type)) return null;
  const q = { type: raw.type, skill: 'think', prompt, code, explanation, options: null, answer: text(raw.answer) };

  if (raw.type === 'mc') {
    const options = (Array.isArray(raw.options) ? raw.options : []).map((o) => ({
      text: text(o?.text, 500), correct: o?.correct === true, ...(text(o?.explanation, 500) ? { explanation: text(o.explanation, 500) } : {}),
    }));
    const different = new Set(options.map((o) => o.text.replace(/\s+/g, ' ').toLowerCase())).size === options.length;
    if (options.length < 3 || options.length > MAX_OPTIONS || options.some((o) => !o.text) || !different) return null;
    if (options.filter((o) => o.correct).length !== 1) return null;
    q.options = options;
    q.answer = options.find((o) => o.correct).text;
  } else if (raw.type === 'tf') {
    if (!['true', 'false'].includes(q.answer)) return null;
  } else {
    if (!q.answer) return null;
    // Only short, common commands are asked as "write it".
    if (raw.command === true) {
      if (!isBasicCommand(q.answer)) return null;
      q.skill = 'write-command';
    }
  }

  if (notes) {
    q.passage = text(raw.source, 600);
    return q.passage.length >= 10 && plain(notes).includes(plain(q.passage)) ? q : null;
  }
  q.cards = [...new Set((Array.isArray(raw.cardIds) ? raw.cardIds : []).map(Number))];
  return q.cards.length && q.cards.every((id) => cardIds.has(id)) ? q : null;
}

function getJob(db, id) {
  return db.prepare('SELECT * FROM question_jobs WHERE id = ?').get(id);
}

function closeJob(db, job, { added = 0, error = null, now = new Date() }) {
  db.prepare('UPDATE question_jobs SET finished_at = ?, added = ?, error = ? WHERE id = ? AND finished_at IS NULL')
    .run(now.toISOString(), added, error, job.id);
}

function storeResult(db, jobId, result, now = new Date()) {
  transaction(db, () => {
    const job = getJob(db, jobId);
    if (job.finished_at) return; // another request was first
    const sent = new Map(JSON.parse(job.cards || '[]').map((c) => [c.id, c]));
    const note = job.note_id && db.prepare('SELECT * FROM notes WHERE id = ?').get(job.note_id);
    let added = 0;
    for (const raw of (Array.isArray(result?.questions) ? result.questions : []).slice(0, MAX_COUNT)) {
      const q = cleanQuestion(raw, { cardIds: new Set(sent.keys()), notes: note?.text });
      if (!q) continue;
      const stored = storeQuestion(db, { ...q, cardId: q.cards?.[0], noteId: note?.id, source: 'socrates' },
        (q.cards || []).map((id) => sent.get(id)), now);
      if (stored) added++;
    }
    closeJob(db, job, { added, error: added ? null : 'None of the questions passed the checks.', now });
  });
}

// Looks at the job that is still open and stores its questions when they are there.
// ask(taskId) -> { status, body } from Mission Control's messages route.
async function refreshJob(db, ask) {
  const job = db.prepare('SELECT * FROM question_jobs WHERE finished_at IS NULL ORDER BY id DESC LIMIT 1').get();
  if (!job) return null;
  const { status, body } = await ask(job.task_id);
  if (status === 404) closeJob(db, job, { error: 'Mission Control does not know this task any more.' });
  if (status !== 200) return null;
  const state = body.session?.state;
  if (state === 'completed') storeResult(db, job.id, body.result);
  else if (ENDED.includes(state)) closeJob(db, job, { error: state === 'stopped' ? 'It was stopped, or took longer than 15 minutes.' : 'Socrates stopped before the end. Mission Control says why.' });
  return state;
}

function latestJob(db) {
  const j = db.prepare(`
    SELECT j.*, n.title AS note FROM question_jobs j LEFT JOIN notes n ON n.id = j.note_id AND n.deleted_at IS NULL
    ORDER BY j.id DESC LIMIT 1`).get();
  return j ? { id: j.id, noteId: j.note ? j.note_id : null, note: j.note, createdAt: j.created_at, finishedAt: j.finished_at, added: j.added, error: j.error } : null;
}

// --- Looking at and removing them --------------------------------------------

function listNotes(db) {
  return db.prepare(`
    SELECT n.id, n.title, n.goal, n.created_at AS createdAt,
           (SELECT count(*) FROM questions q WHERE q.note_id = n.id AND q.status = 'active') AS questions
    FROM notes n WHERE n.deleted_at IS NULL ORDER BY n.id DESC`).all().map((r) => ({ ...r }));
}

function removeNote(db, id, now = new Date()) {
  return transaction(db, () => {
    // The text goes; old quizzes keep the questions they asked.
    const { changes } = db.prepare("UPDATE notes SET deleted_at = ?, text = '' WHERE id = ? AND deleted_at IS NULL").run(now.toISOString(), id);
    if (!changes) throw problem(404, 'No such notes.');
    db.prepare("UPDATE questions SET status = 'removed' WHERE note_id = ?").run(id);
  });
}

// Questions by Socrates about a card or from notes.
function listQuestions(db, { card = null, note = null }) {
  return db.prepare(`
    SELECT q.id, q.type, q.prompt, q.code FROM questions q
    WHERE q.source = 'socrates' AND q.status = 'active'
      AND (q.note_id = $note OR EXISTS (SELECT 1 FROM question_cards qc WHERE qc.question_id = q.id AND qc.card_id = $card))
    ORDER BY q.id`).all({ $card: card, $note: note }).map((r) => ({ ...r }));
}

function setRemoved(db, id, removed) {
  const [from, to] = removed ? ['active', 'removed'] : ['removed', 'active'];
  const { changes } = db.prepare("UPDATE questions SET status = ? WHERE id = ? AND source = 'socrates' AND status = ?").run(to, id, from);
  if (!changes) throw problem(404, 'No such question from Socrates.');
}

module.exports = { prepareJob, recordJob, storeResult, refreshJob, latestJob, cleanQuestion, listNotes, removeNote, listQuestions, setRemoved };
