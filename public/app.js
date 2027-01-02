// The study screen, cards from memory, results and history. Plain JavaScript, no build step.
// quiz.js and tutor.js use what is in window.AnkiQuizzer at the bottom.

const $ = (id) => document.getElementById(id);
const SCREENS = ['setup', 'quiz', 'mixed', 'tutor', 'results', 'history'];
const TOPICS_SHOWN = 14;

const state = {
  all: [],          // every card: {id, deck, front, back, tags, due}
  deck: 'All',
  topic: '',
  note: null,       // the chosen notes: their id, or 'new'
  notes: null,      // [{id, title, questions}], or null when Socrates is not set up
  everyTopic: false,
  cards: [],        // being studied
  idx: 0,
  revealed: false,
  results: [],
  scope: null,      // what the cards being studied were picked from
};
let entries = [];
let openEntry = null;

// --- Helpers -----------------------------------------------------------

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Builds an element. Text is always set as text, so card content can not add markup.
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.filter((c) => c !== null && c !== undefined));
  return el;
}

const linkButton = (text, onClick, className = 'link') => {
  const b = h('button', { type: 'button', className }, text);
  b.addEventListener('click', onClick);
  return b;
};

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const deckLabel = (name) => name.replaceAll('::', ' / ');

function modeLabel(entry) {
  if (entry.sessionType === 'notes') return 'Quiz from notes';
  return { mixed: 'Quiz', mc: 'Quiz', tutor: 'With Socrates' }[entry.mode] || 'Cards';
}

function formatWhen(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const minutes = Math.floor((Date.now() - ts) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const time = new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (new Date(ts).toDateString() === new Date().toDateString()) return `today ${time}`;
  return `${new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${time}`;
}

// Card text with fenced code blocks.
function renderCardText(raw) {
  const parts = String(raw || '').replace(/\r\n/g, '\n').split(/```[\w-]*\n?([\s\S]*?)```/g);
  return parts.map((text, i) => (i % 2 ? h('pre', {}, text.replace(/\n$/, '')) : text)).filter((p) => p !== '');
}

// --- API ---------------------------------------------------------------

// Short message for a failed response. Only our own JSON errors are shown;
// proxy error pages (HTML) are not.
function httpErrorMessage(status, body) {
  if (body && typeof body.error === 'string' && body.error) return body.error.slice(0, 300);
  if (status === 504 || status === 524) return `The server took too long to answer (HTTP ${status}). Try again in a minute.`;
  return `The server returned an error (HTTP ${status}).`;
}

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  let body = null;
  try { body = JSON.parse(await res.text()); } catch { /* not JSON, e.g. a proxy page */ }
  if (!res.ok) throw Object.assign(new Error(httpErrorMessage(res.status, body)), { status: res.status, body });
  if (body === null) throw new Error('Unexpected response from the server. Reload the page and try again.');
  return body;
}
const post = (path, body = {}) => api(path, { method: 'POST', body: JSON.stringify(body) });

// --- Screens -----------------------------------------------------------

function showScreen(name) {
  for (const s of SCREENS) $(s).classList.toggle('active', s === name);
  for (const b of document.querySelectorAll('.nav-link')) b.classList.toggle('active', b.dataset.nav === (name === 'history' ? 'history' : 'setup'));
  window.scrollTo({ top: 0, behavior: 'instant' });
  if (name === 'setup') loadRecent();
  document.dispatchEvent(new CustomEvent('screenchange', { detail: { screen: name } }));
}

// Things that were left open, at the top of the study screen.
const openWork = new Map();
function setOpenWork(key, text, ...buttons) {
  if (text) openWork.set(key, h('p', {}, text, ...buttons));
  else openWork.delete(key);
  $('open-work').replaceChildren(...openWork.values());
}

function showStartError(message) {
  $('start-error').textContent = message || '';
  $('start-error').classList.toggle('hidden', !message);
}

// --- Anki and the cards --------------------------------------------------

async function refreshHealth() {
  const set = (cls, text) => { $('status-dot').className = `dot ${cls}`; $('status-text').textContent = text; };
  set('checking', 'Checking Anki');
  try {
    set(...((await api('/api/health/full')).ok ? ['ok', 'Anki connected'] : ['bad', "Can't reach Anki"]));
  } catch {
    set('bad', "Can't reach the server");
  }
}

// Decks, topics and counts all come from the cards, so choosing something needs no request.
async function loadCards() {
  try {
    const data = await api('/api/cards');
    state.all = data.cards;
    $('cards-stale').classList.toggle('hidden', !data.stale);
    if (state.deck !== 'All' && !deckNames().includes(state.deck)) state.deck = 'All';
    renderScope();
  } catch (e) {
    $('deck-list').replaceChildren(h('p', { className: 'muted' }, `Could not load your cards: ${e.message}`));
  }
}

const inDeck = (card, deck) => deck === 'All' || card.deck === deck || card.deck.startsWith(`${deck}::`);
const deckNames = () => [...new Set(state.all.map((c) => c.deck))].sort((a, b) => a.localeCompare(b));
const cardsInScope = ({ deck, topic } = state) => state.all.filter((c) => inDeck(c, deck) && (!topic || c.tags.includes(topic)));

function topicsOf(cards) {
  const count = new Map();
  for (const c of cards) for (const t of c.tags) count.set(t, (count.get(t) || 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
}

function selectScope({ deck = state.deck, topic = state.topic, note = null } = {}) {
  state.note = note;
  state.deck = deck;
  // A topic that is not in this deck would leave nothing to study.
  state.topic = topic && state.all.some((c) => inDeck(c, deck) && c.tags.includes(topic)) ? topic : '';
  showStartError('');
  renderScope();
}

function renderScope() {
  const focused = document.activeElement?.dataset?.pick;
  const { deck, topic, note } = state;
  const linked = new Set(topic && note === null ? state.all.filter((c) => c.tags.includes(topic)).map((c) => c.deck) : []);
  const subject = (name, text) => {
    const due = state.all.filter((c) => c.due && inDeck(c, name)).length;
    const active = note === null && deck === name;
    const b = linkButton(text, () => selectScope({ deck: name }), `subject${active ? ' active' : linked.has(name) ? ' linked' : ''}`);
    if (due && name !== 'All') b.append(h('span', { className: 'due' }, `${due} due`));
    b.setAttribute('aria-pressed', String(active));
    b.dataset.pick = `deck:${name}`;
    return b;
  };
  $('deck-list').replaceChildren(subject('All', 'Everything'), ...deckNames().map((d) => subject(d, deckLabel(d))));
  if (state.notes) {
    const b = linkButton('My notes', () => selectScope({ note: state.notes[0]?.id ?? 'new' }), `subject${note === null ? '' : ' active'}`);
    b.setAttribute('aria-pressed', String(note !== null));
    b.dataset.pick = 'notes';
    $('deck-list').append(b);
  }
  for (const id of ['cards-browser', 'start-btn', 'start-tutor-btn']) $(id).classList.toggle('hidden', note !== null);
  if (note === null) renderCardScope(linked);
  else renderNoteScope();
  if (focused) document.querySelector(`[data-pick="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  document.dispatchEvent(new CustomEvent('scopechange', { detail: { cards: note === null ? cardsInScope() : [], note: chosenNote() } }));
}

const chosenNote = () => state.notes?.find((n) => n.id === state.note) || null;

function pickButton(text, active, key, onClick) {
  const b = topicButton(text, onClick);
  b.classList.toggle('active', active);
  b.setAttribute('aria-pressed', String(active));
  b.dataset.pick = key;
  return b;
}

function renderNoteScope() {
  $('topic-list').replaceChildren(...(state.notes.length ? [
    ...state.notes.map((n) => pickButton(n.title, n.id === state.note, `note:${n.id}`, () => selectScope({ note: n.id }))),
    pickButton('New notes', state.note === 'new', 'note:new', () => selectScope({ note: 'new' })),
  ] : []));
  const n = chosenNote();
  $('scope-line').textContent = !n ? 'Socrates turns your notes into questions. They are kept, so you can quiz yourself on them again.'
    : n.questions ? `${plural(n.questions, 'question')} from these notes.` : 'No questions from these notes yet.';
}

function renderCardScope(linked) {
  const { deck, topic } = state;
  const topics = topicsOf(state.all.filter((c) => inDeck(c, deck)));
  const shown = state.everyTopic ? topics : topics.slice(0, TOPICS_SHOWN);
  if (topic && !shown.includes(topic)) shown.push(topic);
  $('topic-list').replaceChildren(...shown.map((t) => pickButton(t, t === topic, `topic:${t}`, () => selectScope({ topic: t === topic ? '' : t }))));
  if (topics.length > TOPICS_SHOWN) {
    $('topic-list').append(linkButton(state.everyTopic ? 'Fewer topics' : `All ${topics.length} topics`, () => { state.everyTopic = !state.everyTopic; renderScope(); }));
  }

  const cards = cardsInScope();
  const due = cards.filter((c) => c.due).length;
  const fresh = cards.filter((c) => c.isNew).length;
  const elsewhere = deck === 'All' ? [] : [...linked].filter((d) => !inDeck({ deck: d }, deck));
  $('scope-line').textContent = `${plural(cards.length, 'card')}${topic ? ` about ${topic}` : ''}${deck === 'All' ? '' : ` in ${deckLabel(deck)}`}, `
    + `${due ? `${due} due` : 'none due'}${fresh ? `, ${fresh} new` : ''}.${elsewhere.length ? ` This topic is also in ${elsewhere.map(deckLabel).join(' and ')}.` : ''}`;
}

function topicButton(tag, onClick) {
  return linkButton(tag, onClick, 'topic');
}

// --- How to study ------------------------------------------------------

const chosenTypes = () => [...document.querySelectorAll('input[name="question-type"]:checked')].map((c) => c.value);
const count = () => Number(document.querySelector('input[name="count"]:checked').value);

// The choices stay for next time.
const CHOICES = 'quizzer.choices';
function restoreChoices() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(CHOICES)); } catch { /* private mode, or not ours */ }
  const n = document.querySelector(`input[name="count"][value="${Number(saved?.count)}"]`);
  if (n) n.checked = true;
  if (Array.isArray(saved?.types) && saved.types.length) {
    for (const c of document.querySelectorAll('input[name="question-type"]')) c.checked = saved.types.includes(c.value);
  }
}

// The same choice as upForReview() on the server.
function planLine(cards) {
  const due = cards.filter((c) => c.due).length;
  const fresh = cards.filter((c) => c.isNew).length;
  const takeDue = Math.min(due, count());
  const takeNew = Math.min(fresh, count() - takeDue);
  const parts = [takeDue && plural(takeDue, 'due card'), takeNew && plural(takeNew, 'new card')].filter(Boolean);
  return !cards.length ? '' : parts.length
    ? `Going through the cards or learning with Socrates covers ${parts.join(' and ')}.`
    : 'Nothing is due here. Going through the cards or learning with Socrates is extra practice.';
}

function updateOptions() {
  const types = chosenTypes();
  $('types-none').classList.toggle('hidden', types.length > 0);
  $('plan-line').textContent = state.note === null ? planLine(cardsInScope()) : '';
  // A topic or "Everything" already spans decks.
  $('quiz-connected-row').classList.toggle('hidden', state.deck === 'All' || Boolean(state.topic) || state.note !== null);
  const any = state.note === null ? cardsInScope().length > 0 : Boolean(chosenNote()?.questions);
  $('ways').classList.toggle('hidden', state.note !== null && !any);
  $('quiz-start-btn').disabled = !any || !types.length;
  $('start-btn').disabled = !any;
}
$('choices').addEventListener('input', () => {
  try { localStorage.setItem(CHOICES, JSON.stringify({ types: chosenTypes(), count: count() })); } catch { /* private mode */ }
  updateOptions();
});
restoreChoices();
document.addEventListener('scopechange', updateOptions);

// --- Cards from memory ---------------------------------------------------

async function startCards(scope = { deck: state.deck, topic: state.topic, count: count() }) {
  const btn = $('start-btn');
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Loading...';
  showStartError('');
  try {
    const data = await post('/api/quiz', { deck: scope.deck, tag: scope.topic, count: scope.count });
    if (!data.cards.length) throw new Error(data.message || 'No cards found here.');
    Object.assign(state, { cards: data.cards, idx: 0, results: [], scope });
    showScreen('quiz');
    renderCard();
  } catch (e) {
    showScreen('setup');
    showStartError(e.message);
  } finally {
    btn.textContent = prev;
  }
  updateOptions();
}

function renderCard() {
  const c = state.cards[state.idx];
  const pct = Math.round((state.idx / state.cards.length) * 100);
  $('fc-count').textContent = `Card ${state.idx + 1} of ${state.cards.length}`;
  $('fc-progress').style.width = `${pct}%`;
  $('fc-progress').parentElement.setAttribute('aria-valuenow', String(pct));
  $('deck-label').textContent = deckLabel(c.deckName);
  $('card-front').replaceChildren(...renderCardText(c.front || '(empty)'));
  $('card-back').replaceChildren(...renderCardText(c.back || '(empty)'));
  setRevealed(false);
}

function setRevealed(on) {
  state.revealed = on;
  $('card-front').dataset.tap = on ? '' : 'reveal';
  $('card-back-wrap').classList.toggle('hidden', !on);
  $('quiz-actions').classList.toggle('hidden', on);
  $('rate-actions').classList.toggle('hidden', !on);
}

function rate(rating) {
  const c = state.cards[state.idx];
  state.results.push({ id: c.id, rating, front: c.front, back: c.back, deck: c.deckName });
  state.idx++;
  if (state.idx >= state.cards.length) finishCards();
  else renderCard();
}

// Stopping early still shows the review, for the cards answered so far.
function finishCards() {
  if (!state.results.length) return showScreen('setup');
  const counts = { again: 0, hard: 0, good: 0, easy: 0 };
  for (const r of state.results) counts[r.rating]++;
  const passed = counts.good + counts.easy;
  showResults({
    score: Math.round((passed / state.results.length) * 100),
    detail: `You knew ${passed} of ${plural(state.results.length, 'card')}.`,
    items: state.results.map((r) => ({ cardId: r.id, tag: RATING_WORDS[r.rating], cls: r.rating, q: r.front, a: r.back, where: deckLabel(r.deck) })),
  });
  return post('/api/finish', {
    deck: state.scope.deck,
    tag: state.scope.topic,
    count: state.cards.length,
    quiz: state.cards.map((c) => ({ id: c.id, front: c.front, back: c.back, deckName: c.deckName })),
    results: state.results.map(({ id, rating }) => ({ id, rating })),
  }).then((r) => showAnkiReview(r.review), (e) => { $('schedule-status').textContent = `Could not save this to your history: ${e.message}`; });
}

$('start-btn').addEventListener('click', () => startCards());
$('show-answer').addEventListener('click', () => setRevealed(true));
$('card-front').addEventListener('click', (e) => {
  const sel = window.getSelection();
  if (state.revealed || (sel?.toString() && e.currentTarget.contains(sel.anchorNode))) return;
  setRevealed(true);
});
$('end-quiz').addEventListener('click', finishCards);
for (const b of document.querySelectorAll('.rate-btn')) b.addEventListener('click', () => rate(b.dataset.rating));

document.addEventListener('keydown', (e) => {
  if (!$('quiz').classList.contains('active') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') finishCards();
  else if (!state.revealed && (e.key === ' ' || e.key === 'Enter')) setRevealed(true);
  else if (state.revealed && /^[1-4]$/.test(e.key)) rate(['again', 'hard', 'good', 'easy'][e.key - 1]);
  else return;
  e.preventDefault();
});

// --- Results -----------------------------------------------------------

const RATING_WORDS = { again: 'Again', hard: 'Hard', good: 'Good', easy: 'Easy' };

// items: [{ cardId, tag, cls, q, code, a, where, extra }]
function resultItem({ cardId, tag, cls, q, code, a, where, extra }) {
  const li = h('li', {},
    h('span', { className: `verdict-tag ${cls}` }, tag),
    h('div', { className: 'q' }, q.replace(/```\w*\n?/g, '')),
    code ? h('pre', { className: 'result-code' }, code) : null,
    h('div', { className: 'a' }, a),
    where ? h('div', { className: 'where' }, where) : null,
    extra);
  if (cardId) li.dataset.cardId = cardId;
  return li;
}

function showResults({ score, detail, topics = [], items }) {
  hideAnkiReview();
  $('score-big').textContent = `${score}%`;
  $('score-detail').textContent = detail;
  $('schedule-status').textContent = '';
  $('breakdown').replaceChildren(...topics);
  $('card-list').replaceChildren(...items.map(resultItem));
  showScreen('results');
}

function meter(value, max) {
  return h('span', { className: 'meter', 'aria-hidden': 'true' }, ...Array.from({ length: max }, (_, i) => h('i', { className: i < value ? 'on' : '' })));
}

$('restart-btn').addEventListener('click', () => showScreen('setup'));

// --- Confirming ratings for Anki. Nothing is written before that. ---------

const RATING_CHOICES = [...Object.entries(RATING_WORDS), ['', "Don't save"]];
let ankiReview = null;

function hideAnkiReview() {
  ankiReview = null;
  $('anki-review').classList.add('hidden');
}

function chosenRatings() {
  return [...document.querySelectorAll('#card-list .rating-select')]
    .filter((s) => s.value)
    .map((s) => ({ cardId: Number(s.dataset.cardId), rating: s.value }));
}

function updateConfirmLabel() {
  const n = chosenRatings().length;
  $('anki-confirm-btn').textContent = `Save ${plural(n, 'rating')} to Anki`;
  $('anki-confirm-btn').disabled = !n;
}

function showAnkiReview(review) {
  if (!review || review.confirmedAt) return;
  ankiReview = review;
  const rated = new Map(review.ratings.map((r) => [r.cardId, r]));
  for (const li of document.querySelectorAll('#card-list li[data-card-id]')) {
    const cardId = Number(li.dataset.cardId);
    if (!rated.has(cardId)) continue;
    const { rating, early } = rated.get(cardId);
    const select = h('select', { className: 'rating-select' });
    select.dataset.cardId = cardId;
    select.setAttribute('aria-label', `Rating for ${li.querySelector('.q').textContent.slice(0, 80)}`);
    for (const [value, text] of RATING_CHOICES) select.add(new Option(text, value, false, value === (early ? '' : rating)));
    select.addEventListener('change', updateConfirmLabel);
    li.append(select, h('p', { className: 'rating-note' }, early ? 'Not due yet. Saving a pass now would push this card too far ahead.' : ''));
  }
  $('anki-review-text').className = '';
  $('anki-review-text').textContent = 'Nothing is saved to Anki yet. Check the ratings below, then save them.';
  document.querySelector('.anki-review-actions').classList.remove('hidden');
  $('anki-skip-btn').disabled = false;
  $('anki-review').classList.remove('hidden');
  updateConfirmLabel();
}

function closeAnkiReview(message, ok = true) {
  for (const s of document.querySelectorAll('#card-list .rating-select')) s.disabled = true;
  document.querySelector('.anki-review-actions').classList.add('hidden');
  $('anki-review-text').className = ok ? 'ok' : 'bad';
  $('anki-review-text').textContent = message;
}

$('anki-confirm-btn').addEventListener('click', async () => {
  if (!ankiReview) return;
  const { id } = ankiReview;
  $('anki-confirm-btn').disabled = true;
  $('anki-skip-btn').disabled = true;
  try {
    const r = await post(`/api/reviews/${id}/confirm`, { ratings: chosenRatings() });
    loadCards();
    if (ankiReview?.id !== id) return;
    const failed = r.failures.length;
    closeAnkiReview(`Saved ${plural(r.scheduled, 'rating')} to Anki.${failed ? ` ${failed} not saved, see below.` : ''}`, !failed);
    const notes = new Map([
      ...(r.next || []).map((n) => [n.cardId, `Next review: ${n.days ? `in ${plural(n.days, 'day')}` : 'later today'}`]),
      ...r.failures.map((f) => [f.id, `Not saved: ${f.error}`]),
    ]);
    for (const s of document.querySelectorAll('#card-list .rating-select')) {
      s.parentElement.querySelector('.rating-note').textContent = notes.get(Number(s.dataset.cardId)) || 'Not saved';
    }
  } catch (e) {
    if (ankiReview?.id !== id) return;
    if (e.status === 409) return closeAnkiReview(e.message);
    $('anki-review-text').className = 'bad';
    $('anki-review-text').textContent = `Not saved: ${e.message}`;
    $('anki-skip-btn').disabled = false;
    updateConfirmLabel();
  }
});
$('anki-skip-btn').addEventListener('click', () => closeAnkiReview('Not saved to Anki. Your cards are unchanged.'));

// --- History -----------------------------------------------------------

function historyRow(e) {
  const b = linkButton('', () => openHistoryDetail(e.index), 'row');
  b.append(
    h('span', { className: 'row-main' }, `${modeLabel(e)}: ${e.deck === 'All' ? 'everything' : deckLabel(e.deck)}`),
    h('span', { className: 'row-side' }, `${e.answered ? `${e.score ?? 0}% of ${e.answered}, ` : ''}${formatWhen(e.finishedAt)}`));
  return b;
}

async function loadHistory() {
  entries = (await api('/api/history')).history.reverse();
}

async function loadRecent() {
  try {
    await loadHistory();
    $('recent').classList.toggle('hidden', !entries.length);
    $('recent-list').replaceChildren(...entries.slice(0, 4).map(historyRow),
      ...(entries.length > 4 ? [linkButton('All history', openHistoryList)] : []));
  } catch { $('recent').classList.add('hidden'); }
}

async function openHistoryList() {
  showScreen('history');
  $('history-list-wrap').classList.remove('hidden');
  $('history-detail-wrap').classList.add('hidden');
  try {
    await loadHistory();
    $('history-status').textContent = entries.length ? '' : 'Nothing yet. What you study shows up here.';
    $('history-list').replaceChildren(...entries.map(historyRow));
  } catch (e) {
    $('history-status').textContent = `Could not load your history: ${e.message}`;
  }
}

async function openHistoryDetail(index) {
  showScreen('history');
  $('history-list-wrap').classList.add('hidden');
  $('history-detail-wrap').classList.remove('hidden');
  $('history-retake-btn').classList.add('hidden');
  $('history-score-big').textContent = '';
  $('history-score-detail').textContent = 'Loading';
  $('history-card-list').replaceChildren();
  $('history-about').replaceChildren();
  $('history-no-quiz-payload').classList.add('hidden');
  try {
    openEntry = await api(`/api/history/${index}`);
    renderHistoryDetail(openEntry);
  } catch (e) {
    $('history-score-detail').textContent = `Could not load this: ${e.message}`;
  }
}

function historyItems(entry) {
  const byId = new Map((entry.results || []).map((r) => [String(r.id), r]));
  if (entry.mode === 'tutor') {
    return (entry.results || []).map((r) => {
      const card = state.all.find((c) => c.id === r.id);
      return { tag: RATING_WORDS[r.rating], cls: r.rating, q: card?.front || `Card ${r.id}`, a: card?.back || '' };
    });
  }
  return (entry.quiz || []).map((q, i) => {
    const r = (entry.mode === 'mixed' ? entry.results[i] : byId.get(String(q.id))) || {};
    const base = { q: q.front, code: q.code, a: q.back, where: deckLabel(q.deckName || entry.deck) };
    if (entry.mode === 'mc') { // older quizzes, with the options stored in the entry
      base.a = (q.options || []).find((o) => o.isCorrect)?.text || '';
      const picked = (q.options || []).find((o) => o.label === r.pickedLabel)?.text;
      return { ...base, ...verdict(r.correct), extra: answered(picked) };
    }
    if (entry.mode === 'mixed') return { ...base, ...verdict(r.correct), extra: answered(r.response) };
    return { ...base, tag: RATING_WORDS[r.rating] || 'Not rated', cls: r.rating || '' };
  });
}
const verdict = (ok) => ({ tag: ok ? 'Right' : 'Wrong', cls: ok ? 'good' : 'again' });
const answered = (text) => h('div', { className: 'where' }, `You answered: ${text || 'nothing'}`);

function renderHistoryDetail(entry) {
  $('history-score-big').textContent = `${entry.score ?? 0}%`;
  $('history-score-detail').textContent = `${modeLabel(entry)}: ${entry.deck === 'All' ? 'everything' : deckLabel(entry.deck)}, ${new Date(entry.finishedAt).toLocaleString()}. `
    + (entry.mode === 'tutor' ? `${plural(entry.answered, 'card')} rated.` : `${entry.answered} of ${entry.requested} answered.`);

  const about = [];
  const section = (title, text) => { if (text) about.push(h('h2', {}, title), h('p', { className: 'pre-line' }, text)); };
  section('What Socrates said', entry.tutorSummary);
  section('What you knew', (entry.skills || []).map((s) => `${s.name}: ${s.level} of 5`).join('\n'));
  $('history-about').replaceChildren(...about);
  showPastTalk(entry);

  const items = historyItems(entry);
  $('history-card-list').replaceChildren(...items.map(resultItem));
  $('history-no-quiz-payload').textContent = entry.mode === 'tutor' ? 'No ratings were saved from this session.' : 'This older entry did not save its questions, only the score.';
  $('history-no-quiz-payload').classList.toggle('hidden', items.length > 0);
  $('history-retake-btn').classList.toggle('hidden', !canRepeat(entry));
}

// Mission Control keeps the conversation.
async function showPastTalk(entry) {
  const show = entry.mode === 'tutor' && Boolean(entry.taskId);
  $('history-talk').classList.toggle('hidden', !show);
  $('history-talk-log').replaceChildren();
  if (!show) return;
  $('history-talk-status').textContent = 'Loading';
  try {
    const { messages } = await api(`/api/tutor/${encodeURIComponent(entry.taskId)}/messages?after=0&wait=0`);
    if (openEntry !== entry) return;
    window.TutorChat.render($('history-talk-log'), messages);
    $('history-talk-status').textContent = '';
  } catch (e) {
    if (openEntry === entry) $('history-talk-status').textContent = `Could not load the conversation: ${e.message}`;
  }
}

const canRepeat = (entry) => entry.mode !== 'tutor';

$('history-retake-btn').addEventListener('click', () => {
  const e = openEntry;
  const n = Math.max(1, Math.min(30, e.requested || 10));
  if (e.mode === 'mixed' || e.mode === 'mc') return window.MixedQuiz.start({ ...(e.scope || { deck: e.deck, types: ['mc'] }), count: n });
  return startCards({ deck: e.scopeDeck || e.deck, topic: e.tag || '', count: n });
});
$('history-back-btn').addEventListener('click', openHistoryList);

// --- Wiring ------------------------------------------------------------

for (const b of document.querySelectorAll('.nav-link')) {
  b.addEventListener('click', () => (b.dataset.nav === 'history' ? openHistoryList() : showScreen('setup')));
}
$('brand-home-link').addEventListener('click', (e) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  showScreen('setup');
});
$('status').addEventListener('click', () => { refreshHealth(); loadCards(); });

window.AnkiQuizzer = {
  $, h, api, post, escapeHtml, plural, deckLabel, linkButton, topicButton, meter, verdict,
  showScreen, showResults, showAnkiReview, showStartError, setOpenWork, selectScope, chosenTypes, count, loadCards,
  getScope: () => ({ deck: state.deck, topic: state.topic, note: state.note }),
  setNotes(notes) {
    state.notes = notes;
    if (state.note !== null && !chosenNote()) state.note = notes ? 'new' : null;
    renderScope();
  },
  getDecks: deckNames,
};

refreshHealth();
document.addEventListener('DOMContentLoaded', () => { loadCards(); loadRecent(); }); // after the other scripts
