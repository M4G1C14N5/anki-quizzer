// Building a quiz from the question bank, and answering it.

const { transaction } = require('./db');
const { listCards, linkedCards, MIN_LINK } = require('./cards');
const { createReview } = require('./reviews');
const { commandMatches } = require('./questions/grade');

const TYPES = ['mc', 'tf', 'short'];
const TYPE_SHARE = { mc: 0.5, tf: 0.2, short: 0.3 };
const CONNECTED_SHARE = 0.2; // of a deck quiz, from linked cards in other decks
const MAX_COUNT = 50;
const MAX_RESPONSE_CHARS = 4000;

function badRequest(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function shuffle(list, random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// How many questions of each type, as whole numbers that add up to `count`.
function typeQuotas(count, types) {
  const total = types.reduce((sum, t) => sum + TYPE_SHARE[t], 0);
  const exact = types.map((type) => ({ type, value: (count * TYPE_SHARE[type]) / total }));
  const quotas = Object.fromEntries(exact.map(({ type, value }) => [type, Math.floor(value)]));
  let left = count - Object.values(quotas).reduce((a, b) => a + b, 0);
  for (const { type } of exact.sort((a, b) => (b.value % 1) - (a.value % 1))) {
    if (left-- > 0) quotas[type]++;
  }
  return quotas;
}

// Every question that can be asked about these cards, with its history.
function questionPool(db, types) {
  const rows = db.prepare(`
    SELECT q.id, q.card_id AS cardId, q.type, q.options, q.source = 'socrates' AS preferred, count(a.question_id) AS asked
    FROM questions q LEFT JOIN quiz_questions a ON a.question_id = q.id
    WHERE q.status = 'active' AND q.type IN (SELECT value FROM json_each(?))
    GROUP BY q.id`).all(JSON.stringify(types));
  const byCard = new Map();
  for (const r of rows) {
    if (!byCard.has(r.cardId)) byCard.set(r.cardId, []);
    byCard.get(r.cardId).push(r);
  }
  return byCard;
}

function cardHistory(db) {
  return new Map(db.prepare(`
    SELECT q.card_id AS id, count(*) AS asked,
           (SELECT a2.correct FROM quiz_questions a2 JOIN questions q2 ON q2.id = a2.question_id
            WHERE q2.card_id = q.card_id AND a2.correct IS NOT NULL ORDER BY a2.answered_at DESC LIMIT 1) AS last
    FROM quiz_questions a JOIN questions q ON q.id = a.question_id
    GROUP BY q.card_id`).all().map((r) => [r.id, r]));
}

function rankCards(cards, history, random) {
  const score = (c) => {
    const h = history.get(c.id);
    return (c.due ? 2 : 0) + (h?.last === 0 ? 3 : 0) + (h ? -Math.min(h.asked, 6) * 0.5 : 1) + random();
  };
  return cards.map((c) => [score(c), c]).sort((a, b) => b[0] - a[0]).map(([, c]) => c);
}

// One question per card, following the type mix as far as the cards allow.
function pickQuestions(ranked, pool, count, types, random) {
  const askable = ranked.filter((c) => pool.has(c.id));
  const quotas = typeQuotas(Math.min(count, askable.length), types); // a small deck keeps the mix
  const picked = [];
  // Between questions asked equally often, one by Socrates goes first: Tom asked for it.
  const leastAsked = (list) => shuffle(list, random).sort((a, b) => a.asked - b.asked || (b.preferred || 0) - (a.preferred || 0))[0];
  const take = (card, wanted) => {
    const options = pool.get(card.id).filter((q) => wanted.includes(q.type));
    if (!options.length) return false;
    // Fill the type that is furthest behind first.
    const type = wanted.filter((t) => options.some((q) => q.type === t)).sort((a, b) => quotas[b] - quotas[a])[0];
    quotas[type]--;
    picked.push({ card, question: leastAsked(options.filter((q) => q.type === type)) });
    return true;
  };
  const later = [];
  for (const card of askable) {
    if (picked.length >= count) break;
    if (!take(card, types.filter((t) => quotas[t] > 0))) later.push(card);
  }
  for (const card of later) {
    if (picked.length >= count) break;
    take(card, types);
  }
  return picked;
}

// Notes have no cards, so each question stands for itself.
function pickFromNote(db, noteId, count, types, random) {
  const rows = db.prepare(`
    SELECT q.id, q.type, q.options, count(a.question_id) AS asked,
           (SELECT a2.correct FROM quiz_questions a2 WHERE a2.question_id = q.id AND a2.correct IS NOT NULL ORDER BY a2.answered_at DESC LIMIT 1) AS last
    FROM questions q LEFT JOIN quiz_questions a ON a.question_id = q.id
    WHERE q.status = 'active' AND q.note_id = ? AND q.type IN (SELECT value FROM json_each(?))
    GROUP BY q.id`).all(noteId, JSON.stringify(types));
  const ranked = rankCards(rows, new Map(rows.filter((r) => r.asked).map((r) => [r.id, r])), random);
  return pickQuestions(ranked, new Map(rows.map((r) => [r.id, [r]])), count, types, random);
}

function connectedCards(db, cards) {
  const inScope = new Set(cards.map((c) => c.id));
  const best = new Map();
  for (const c of cards) {
    for (const l of linkedCards(db, c.id, { limit: 5, otherDecks: true })) {
      if (l.strength < MIN_LINK || inScope.has(l.id)) continue;
      if (!best.has(l.id) || best.get(l.id).strength < l.strength) best.set(l.id, l);
    }
  }
  return [...best.values()];
}

function parseScope(input = {}) {
  const text = (v) => (typeof v === 'string' && v.trim() && v.trim() !== 'All' ? v.trim() : null);
  const types = input.types === undefined ? TYPES : input.types;
  if (!Array.isArray(types) || !types.length || types.some((t) => !TYPES.includes(t))) {
    throw badRequest(`types must be a list with one or more of: ${TYPES.join(', ')}.`);
  }
  const count = Number(input.count ?? 10);
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
    throw badRequest(`count must be a whole number from 1 to ${MAX_COUNT}.`);
  }
  return {
    count,
    deck: text(input.deck),
    tag: text(input.tag),
    ...(input.note === undefined ? {} : { note: Number(input.note) || 0, deck: null, tag: null }),
    types: TYPES.filter((t) => types.includes(t)),
    connected: input.connected !== false,
  };
}

function createQuiz(db, input, { random = Math.random, now = new Date() } = {}) {
  const scope = parseScope(input);
  const cards = scope.note === undefined ? listCards(db, scope) : [];
  const history = cardHistory(db);
  const pool = questionPool(db, scope.types);

  // A tag already spans decks, so only a deck quiz needs links to reach further.
  const wantLinked = scope.connected && scope.deck && !scope.tag ? Math.floor(scope.count * CONNECTED_SHARE) : 0;
  const linkedPool = wantLinked ? connectedCards(db, cards).filter((c) => pool.has(c.id)) : [];
  const linked = rankCards(linkedPool, history, random).slice(0, wantLinked);
  const own = rankCards(cards, history, random);
  const main = scope.note === undefined
    ? pickQuestions(own, pool, scope.count - linked.length, scope.types, random)
    : pickFromNote(db, scope.note, scope.count, scope.types, random);
  if (!main.length) throw badRequest('No questions for this choice. Pick another deck, tag or question type.', 404);
  const extra = pickQuestions(linked, pool, linked.length, scope.types, random);

  const { count, ...stored } = scope;
  const id = transaction(db, () => {
    const quiz = db.prepare('INSERT INTO quizzes (scope, created_at) VALUES (?, ?) RETURNING id')
      .get(JSON.stringify(stored), now.toISOString());
    const add = db.prepare('INSERT INTO quiz_questions (quiz_id, position, question_id, option_order, via) VALUES (?, ?, ?, ?, ?)');
    shuffle([...main, ...extra], random).forEach(({ card, question }, i) => {
      const order = question.options ? shuffle(JSON.parse(question.options).map((_, n) => n), random) : null;
      add.run(quiz.id, i + 1, question.id, order && JSON.stringify(order), card.shared ? JSON.stringify(card.shared) : null);
    });
    return quiz.id;
  });
  return getQuiz(db, id);
}

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

function loadRows(db, quizId, position = null) {
  return db.prepare(`
    SELECT qq.*, q.card_id, q.type, q.skill, q.source, q.prompt, q.code, q.options, q.answer, q.explanation, q.passage,
           q.status = 'removed' AS removed, c.front, c.back, c.deck, n.title AS note,
           (SELECT json_group_array(tag) FROM card_tags t WHERE t.card_id = c.id) AS tags
    FROM quiz_questions qq
    JOIN questions q ON q.id = qq.question_id
    LEFT JOIN cards c ON c.id = q.card_id
    LEFT JOIN notes n ON n.id = q.note_id
    WHERE qq.quiz_id = $quiz AND ($position IS NULL OR qq.position = $position)
    ORDER BY qq.position`).all({ $quiz: quizId, $position: position });
}

function orderedOptions(row) {
  const options = JSON.parse(row.options);
  return JSON.parse(row.option_order).map((n, i) => ({ key: LETTERS[i], ...options[n] }));
}

// What the browser may see. The answer is only included once it has been given or revealed.
function present(db, row) {
  const answered = row.correct !== null;
  const out = {
    position: row.position,
    type: row.type,
    skill: row.skill,
    prompt: row.prompt,
    code: row.code,
    options: row.type === 'mc' ? orderedOptions(row).map(({ key, text }) => ({ key, text })) : null,
    deck: row.deck,
    note: row.note,
    bySocrates: row.source === 'socrates',
    tags: JSON.parse(row.tags),
    via: row.via ? JSON.parse(row.via) : null,
    state: answered ? 'answered' : (row.revealed_at ? 'revealed' : 'open'),
  };
  if (!answered && !row.revealed_at) return out;
  return {
    ...out,
    response: row.response,
    correct: answered ? Boolean(row.correct) : null,
    suggested: row.skill === 'write-command' ? commandMatches(row.answer, row.response || '') : null,
    answer: row.answer,
    explanation: row.explanation,
    options: row.type === 'mc' ? orderedOptions(row) : null,
    card: row.card_id && { id: row.card_id, front: row.front, back: row.back },
    // What a question by Socrates rests on, and what is needed to remove it.
    ...(row.source === 'socrates' ? {
      questionId: row.question_id,
      removed: Boolean(row.removed),
      passage: row.passage,
      sources: db.prepare(`
        SELECT c.id, c.deck, c.front, c.back FROM question_cards qc JOIN cards c ON c.id = qc.card_id
        WHERE qc.question_id = ? ORDER BY c.id = ? DESC, c.id`).all(row.question_id, row.card_id).map((c) => ({ ...c })),
    } : {}),
    // Where else this topic shows up.
    related: linkedCards(db, row.card_id, { limit: 3, otherDecks: true })
      .filter((c) => c.strength >= MIN_LINK)
      .map(({ id, deck, front, shared }) => ({ id, deck, front, shared })),
  };
}

function getQuizRow(db, id) {
  const quiz = db.prepare('SELECT * FROM quizzes WHERE id = ?').get(Number(id) || 0);
  if (!quiz) throw badRequest('No such quiz.', 404);
  return quiz;
}

function getQuiz(db, id) {
  const quiz = getQuizRow(db, id);
  return {
    id: quiz.id,
    scope: JSON.parse(quiz.scope),
    createdAt: quiz.created_at,
    finishedAt: quiz.finished_at,
    questions: loadRows(db, quiz.id).map((r) => present(db, r)),
  };
}

// mc: { choice: 'B' }   tf: { choice: 'true' }
// short: { text } shows the answer, then { correct } marks it. Both at once also works.
function answerQuestion(db, quizId, position, input = {}, now = new Date()) {
  const quiz = getQuizRow(db, quizId);
  if (quiz.finished_at) throw badRequest('This quiz is finished.', 409);
  const [row] = loadRows(db, quiz.id, Number(position) || 0);
  if (!row) throw badRequest('No such question.', 404);
  if (row.correct !== null) throw badRequest('This question is already answered.', 409);

  let { response } = row;
  let revealedAt = row.revealed_at;
  let correct = null;
  if (row.type === 'short') {
    if (input.correct !== undefined && typeof input.correct !== 'boolean') throw badRequest('correct must be true or false.');
    if (!revealedAt) {
      if (typeof input.text !== 'string') throw badRequest('text is required.');
      response = input.text.slice(0, MAX_RESPONSE_CHARS);
      revealedAt = now.toISOString();
    }
    correct = input.correct ?? null;
  } else {
    const choices = row.type === 'mc' ? orderedOptions(row) : ['true', 'false'].map((key) => ({ key, correct: key === row.answer }));
    const chosen = choices.find((c) => c.key === input.choice);
    if (!chosen) throw badRequest(`choice must be one of: ${choices.map((c) => c.key).join(', ')}.`);
    response = chosen.key;
    correct = chosen.correct;
  }
  db.prepare(`
    UPDATE quiz_questions SET response = ?, revealed_at = ?, correct = ?, answered_at = ?
    WHERE quiz_id = ? AND position = ?`).run(
    response, revealedAt, correct === null ? null : Number(correct), correct === null ? null : now.toISOString(), quiz.id, row.position,
  );
  return present(db, loadRows(db, quiz.id, row.position)[0]);
}

// Closes the quiz. `review` holds the ratings to confirm; nothing is written to Anki here.
function finishQuiz(db, id, now = new Date()) {
  const quiz = getQuizRow(db, id);
  db.prepare('UPDATE quizzes SET finished_at = ? WHERE id = ? AND finished_at IS NULL').run(now.toISOString(), quiz.id);
  const rows = loadRows(db, quiz.id);
  const answered = rows.filter((r) => r.correct !== null);
  const right = answered.filter((r) => r.correct).length;
  const topics = new Map();
  for (const r of answered) {
    for (const tag of JSON.parse(r.tags)) {
      const t = topics.get(tag) || { tag, answered: 0, correct: 0 };
      t.answered++;
      t.correct += r.correct;
      topics.set(tag, t);
    }
  }
  return {
    id: quiz.id,
    finishedAt: getQuizRow(db, id).finished_at,
    total: rows.length,
    answered: answered.length,
    correct: right,
    score: answered.length ? Math.round((right / answered.length) * 100) : null,
    // Weakest first.
    topics: [...topics.values()].sort((a, b) => a.correct / a.answered - b.correct / b.answered || a.tag.localeCompare(b.tag)),
    review: createReview(db, {
      quizId: quiz.id,
      ratings: answered.filter((r) => r.card_id).map((r) => ({ cardId: r.card_id, rating: r.correct ? 'good' : 'again' })),
      now,
    }),
  };
}

// The finished quiz as one line of the history file, next to card and tutor sessions.
function historyEntry(quiz, result) {
  const answered = quiz.questions.filter((q) => q.state === 'answered');
  const answerText = (q) => (q.type === 'mc' ? q.options.find((o) => o.correct).text : q.answer);
  const responseText = (q) => (q.type === 'mc' ? q.options.find((o) => o.key === q.response).text : q.response);
  const { deck, tag, note } = quiz.scope;
  return {
    finishedAt: result.finishedAt,
    deck: note ? quiz.questions[0].note : deck && tag ? `${deck} (#${tag})` : deck || (tag ? `#${tag}` : 'All'),
    mode: 'mixed',
    sessionType: note ? 'notes' : 'daily',
    scope: quiz.scope,
    requested: result.total,
    answered: result.answered,
    byRating: { correct: result.correct, incorrect: result.answered - result.correct },
    score: result.score,
    reviewId: result.review?.id ?? null, // notes have no cards to rate
    quiz: answered.map((q) => ({ id: q.card?.id ?? null, type: q.type, front: q.prompt, code: q.code, back: answerText(q), deckName: q.deck || q.note })),
    results: answered.map((q) => ({ id: q.card?.id ?? null, correct: q.correct, response: responseText(q) })),
  };
}

module.exports = { createQuiz, getQuiz, answerQuestion, finishQuiz, historyEntry, typeQuotas };
