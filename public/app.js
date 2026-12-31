// Quizzer frontend logic (pure vanilla JS, no build step).

const $ = (id) => document.getElementById(id);
const screens = {
  setup: $('setup'),
  quiz: $('quiz'),
  mixed: $('mixed'),
  results: $('results'),
  tutor: $('tutor'),
  history: $('history'),
};

const state = {
  health: null,
  decks: [],          // string[]
  deckStats: [],      // [{ name, total, due, lastStudiedAt }]
  totalCards: 0,
  totalDue: 0,
  deck: null,
  topic: '',          // of the cards being studied
  deckSearch: '',
  count: 10,
  section: 'cards',   // 'cards' | 'quiz' | 'tutor'
  cards: [],
  idx: 0,
  revealed: false,
  results: [],
  quizStartedAt: null,
  quizTimer: null,
};

const historyState = {
  entries: [],
  detail: null,
  index: null,
};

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

function formatDurationMMSS(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

// Notes and separate multiple-choice quizzes no longer exist, but old ones are still in the history.
function modeLabel(entry) {
  if (entry.sessionType === 'cluster') return 'Notes quiz';
  return { mixed: 'Quiz', mc: 'Multiple choice', tutor: 'Tutor' }[entry.mode] || 'Cards';
}

function formatRelativeTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.floor((Date.now() - ts) / 60000);
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} hr${diffHr === 1 ? '' : 's'} ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return 'Yesterday';
  if (diffDay < 7) return `${diffDay} days ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function setSvgRing(el, pct, circumference) {
  if (!el) return;
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const offset = circumference * (1 - clamped / 100);
  el.style.strokeDasharray = String(circumference);
  el.style.strokeDashoffset = String(offset.toFixed(2));
}

// Render card text cleanly with fenced code blocks (escapes HTML first)
function renderCardTextHtml(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  const blocks = [];
  const withTokens = text.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
    const idx = blocks.length;
    blocks.push(code.replace(/\n$/, ''));
    return `\u0000CB_${idx}\u0000`;
  });
  const escaped = escapeHtml(withTokens);
  return escaped.replace(/\u0000CB_(\d+)\u0000/g, (_m, idx) => {
    return `<pre><code>${escapeHtml(blocks[Number(idx)])}</code></pre>`;
  });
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
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON, e.g. a proxy page */ }
  if (!res.ok) {
    const err = new Error(httpErrorMessage(res.status, body));
    err.status = res.status;
    throw err;
  }
  if (body === null) throw new Error('Unexpected response from the server. Reload the page and try again.');
  return body;
}

// --- Loading Overlay ---------------------------------------------------

function showLoading(message, sub) {
  $('loading-message').textContent = message || 'Loading...';
  const subEl = $('loading-sub');
  if (sub) {
    subEl.textContent = sub;
    subEl.classList.remove('hidden');
  } else {
    subEl.classList.add('hidden');
  }
  $('loading-overlay').classList.remove('hidden');
}

function hideLoading() {
  $('loading-overlay').classList.add('hidden');
}

// --- Screen Switching & Header State -----------------------------------

function closeMobileMenu() {
  const drawer = $('mobile-nav-drawer');
  const btn = $('mobile-menu-btn');
  if (drawer) drawer.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function updateNavActive(screenName) {
  const navKey = { history: 'history', quiz: 'cards', mixed: 'quiz' }[screenName] || state.section;

  document.querySelectorAll('.nav-pill, .mobile-nav-item').forEach((el) => {
    el.classList.toggle('active', el.getAttribute('data-nav') === navKey);
  });

  const isTutor = screenName === 'tutor';
  $('header-nav-pills').classList.toggle('hidden', isTutor);
  $('header-tutor-steps').classList.toggle('hidden', !isTutor);
  if (!isTutor) {
    $('header-tutor-context').classList.add('hidden');
  }
}

function showScreen(name) {
  closeMobileMenu();
  if (name !== 'quiz') stopQuizTimer();
  for (const k of Object.keys(screens)) {
    if (screens[k]) screens[k].classList.toggle('active', k === name);
  }
  updateNavActive(name);
  window.scrollTo({ top: 0, behavior: 'instant' });
  if (name === 'setup') {
    refreshDashboard();
  }
  document.dispatchEvent(new CustomEvent('screenchange', { detail: { screen: name } }));
}

function setTutorHeader({ activeStep = 'active', deck = '', subtitle = '', showContext = false } = {}) {
  const stepSetup = $('step-pill-setup');
  const stepActive = $('step-pill-active');
  const stepReview = $('step-pill-review');

  [stepSetup, stepActive, stepReview].forEach((el) => {
    if (el) el.classList.remove('active', 'done');
  });

  if (activeStep === 'review') {
    stepSetup?.classList.add('done');
    stepActive?.classList.add('done');
    stepReview?.classList.add('active');
  } else {
    stepSetup?.classList.add('done');
    stepActive?.classList.add('active');
  }

  const ctx = $('header-tutor-context');
  if (ctx) {
    ctx.classList.toggle('hidden', !showContext);
    if (showContext) {
      $('header-tutor-deck').textContent = deck;
      $('header-tutor-sub').textContent = subtitle;
    }
  }
}

// --- Status / Health ---------------------------------------------------

async function refreshHealth() {
  const pill = $('status');
  const dot = $('status-dot');
  const text = $('status-text');
  try {
    const h = await api('/api/health/full');
    state.health = h;
    if (h.ok) {
      pill.className = 'connection-pill ok';
      dot.className = 'dot ok';
      text.innerHTML = `Anki v${escapeHtml(h.ankiVersion)}<span class="conn-extra"> Connected</span>`;
    } else {
      pill.className = 'connection-pill bad';
      dot.className = 'dot bad';
      text.textContent = 'Anki unreachable';
    }
    $('health-pre').textContent = JSON.stringify(h, null, 2);
    updateAnkiFooter();
    return h.ok;
  } catch (e) {
    pill.className = 'connection-pill bad';
    dot.className = 'dot bad';
    text.textContent = 'API error';
    $('health-pre').textContent = String(e);
    return false;
  }
}

function updateAnkiFooter() {
  const el = $('anki-footer-stats');
  if (!el) return;
  if (!state.health || !state.health.ok) {
    el.textContent = 'AnkiConnect unreachable';
    return;
  }
  const deckCount = state.decks.length;
  el.textContent = `Anki v${state.health.ankiVersion || 6} · ${deckCount} deck${deckCount === 1 ? '' : 's'} loaded · ${state.totalDue} total due`;
}

// --- Decks & Deck Cards (Column 1) -------------------------------------

async function loadDecks() {
  const sel = $('deck-select');
  sel.disabled = true;
  $('deck-list').innerHTML = '<div class="deck-skeleton muted small">Loading decks from Anki...</div>';

  try {
    let deckStats = [];
    try {
      const statsRes = await api('/api/decks/stats');
      deckStats = Array.isArray(statsRes.decks) ? statsRes.decks : [];
      state.totalCards = Number(statsRes.totalCards) || 0;
      state.totalDue = Number(statsRes.totalDue) || 0;
    } catch (e) {
      if (e.status === 503) throw e; // Anki is down: a second call would only wait again
      const { decks } = await api('/api/decks');
      deckStats = (decks || []).map((name) => ({ name, total: 0, due: 0, lastStudiedAt: null }));
      state.totalCards = 0;
      state.totalDue = 0;
    }

    state.deckStats = deckStats;
    state.decks = deckStats.map((d) => d.name);

    sel.innerHTML = '';
    const allOpt = document.createElement('option');
    allOpt.value = 'All';
    allOpt.textContent = `All decks (${state.decks.length})`;
    sel.appendChild(allOpt);
    for (const d of state.decks) {
      const o = document.createElement('option');
      o.value = d;
      o.textContent = d;
      sel.appendChild(o);
    }
    sel.disabled = false;

    // Fall back to all decks if the chosen one is gone
    if (state.decks.length) {
      if (!state.deck || (state.deck !== 'All' && !state.decks.includes(state.deck))) {
        state.deck = 'All';
      }
    } else {
      state.deck = 'All';
    }
    sel.value = state.deck;

    renderDeckList();
    updateAnkiFooter();
    updateSelectedDeckChip();
    $('start-btn').disabled = !state.decks.length;

    document.dispatchEvent(new CustomEvent('decksloaded', {
      detail: { decks: state.decks, selectedDeck: state.deck },
    }));
  } catch (e) {
    $('deck-list').innerHTML = `<div class="deck-skeleton muted small">Failed to load decks: ${escapeHtml(e.message)}</div>`;
    $('start-btn').disabled = true;
    document.dispatchEvent(new CustomEvent('decksloaded', { detail: { decks: [] } }));
  }
}

function selectDeck(deckName) {
  state.deck = deckName;
  const sel = $('deck-select');
  if (sel) sel.value = deckName;
  updateSelectedDeckChip();
  renderDeckList();
  document.dispatchEvent(new CustomEvent('deckselected', { detail: { deck: deckName } }));
}

function updateSelectedDeckChip() {
  const chip = $('mobile-deck-chip-name');
  if (chip) {
    chip.textContent = state.deck === 'All' ? 'All decks' : (state.deck || 'All decks');
  }
}

function renderDeckList() {
  const container = $('deck-list');
  if (!container) return;
  const q = state.deckSearch.trim().toLowerCase();

  if (!state.deckStats.length) {
    container.innerHTML = '<div class="deck-skeleton muted small">No decks found in Anki.</div>';
    return;
  }

  const items = [];
  if (!q || 'all decks'.includes(q)) {
    items.push({
      name: 'All',
      displayName: 'All Decks',
      due: state.totalDue,
      total: state.totalCards,
      lastStudiedAt: null,
    });
  }
  for (const d of state.deckStats) {
    if (q && !d.name.toLowerCase().includes(q)) continue;
    items.push({ ...d, displayName: d.name });
  }

  if (!items.length) {
    container.innerHTML = '<div class="deck-skeleton muted small">No decks match your search.</div>';
    return;
  }

  container.innerHTML = '';
  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `deck-card${state.deck === item.name ? ' active' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(state.deck === item.name));

    const dueHtml = item.due > 0
      ? `<span class="deck-due-highlight">${item.due} due</span>`
      : `${item.due} due`;
    const countsHtml = `${dueHtml} &middot; ${item.total} total`;
    const lastHtml = item.lastStudiedAt
      ? `<div class="deck-last-active">Last active ${escapeHtml(formatRelativeTime(item.lastStudiedAt))}</div>`
      : '';

    btn.innerHTML = `
      <div class="deck-card-title">${escapeHtml(item.displayName)}</div>
      <div class="deck-card-counts">${countsHtml}</div>
      ${lastHtml}`;
    btn.addEventListener('click', () => selectDeck(item.name));
    container.appendChild(btn);
  }
}

// --- Study Dashboard (Column 3, real local history + tutor localStorage) -

async function refreshDashboard() {
  const recentWrap = $('dash-recent-list');
  const titleEl = $('dash-today-title');
  const subEl = $('dash-today-sub');
  const ringEl = $('dash-today-ring');

  // Check active tutor session for Quick Resume card
  const resumeSection = $('dash-resume-section');
  try {
    const raw = localStorage.getItem('ankiQuizzer.activeTutor');
    const saved = raw ? JSON.parse(raw) : null;
    if (saved && saved.taskId) {
      resumeSection.classList.remove('hidden');
      $('dash-resume-title').textContent = `Resume ${saved.deck || 'tutor'} session?`;
      $('dash-resume-sub').textContent = `Target ${saved.target || 4}/5 · ${saved.harness || 'claude'} · task ${String(saved.taskId).slice(0, 8)}`;
    } else {
      resumeSection.classList.add('hidden');
    }
  } catch {
    resumeSection.classList.add('hidden');
  }

  try {
    const { history } = await api('/api/history');
    const entries = Array.isArray(history) ? history : [];
    historyState.entries = entries;

    const todayStr = new Date().toDateString();
    const todayEntries = entries.filter((e) => {
      if (!e.finishedAt) return false;
      return new Date(e.finishedAt).toDateString() === todayStr;
    });

    const todayCount = todayEntries.length;
    const todayCards = todayEntries.reduce((sum, e) => sum + (Number(e.answered) || 0), 0);
    const avgScore = todayCount
      ? Math.round(todayEntries.reduce((sum, e) => sum + (Number(e.score) || 0), 0) / todayCount)
      : 0;

    if (todayCount > 0) {
      titleEl.textContent = `${todayCount} drill${todayCount === 1 ? '' : 's'} today`;
      subEl.textContent = `${avgScore}% avg score · ${todayCards} item${todayCards === 1 ? '' : 's'} reviewed`;
      setSvgRing(ringEl, avgScore, 113.1);
    } else {
      titleEl.textContent = '0 drills today';
      subEl.textContent = entries.length
        ? `${entries.length} total session${entries.length === 1 ? '' : 's'} in history`
        : 'Finish a session to track progress';
      setSvgRing(ringEl, 0, 113.1);
    }

    if (!entries.length) {
      recentWrap.innerHTML = '<div class="dash-empty muted small">No sessions recorded yet.</div>';
      return;
    }

    recentWrap.innerHTML = '';
    const latest = entries.slice(-3).reverse();
    for (const e of latest) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dash-recent-item';
      const modeName = modeLabel(e);
      const when = formatRelativeTime(e.finishedAt);
      btn.innerHTML = `
        <strong>${escapeHtml(when ? `${when}: ${e.deck}` : e.deck)}</strong>
        <span class="dash-recent-meta">${escapeHtml(modeName)} &middot; ${e.score ?? 0}% &middot; ${e.answered}/${e.requested}</span>`;
      btn.addEventListener('click', () => openHistoryDetail(e.index));
      recentWrap.appendChild(btn);
    }
  } catch {
    recentWrap.innerHTML = '<div class="dash-empty muted small">Could not load history.</div>';
  }
}

// --- Setup Screen Controls ---------------------------------------------

$('refresh-decks').addEventListener('click', async () => {
  await refreshHealth();
  await loadDecks();
});

$('deck-search').addEventListener('input', (e) => {
  state.deckSearch = e.target.value || '';
  renderDeckList();
});

$('mobile-deck-chip').addEventListener('click', () => {
  const col = document.querySelector('.col-decks');
  if (col) col.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

$('dash-all-history-btn').addEventListener('click', () => openHistoryList());
$('dash-resume-btn').addEventListener('click', () => {
  const btn = $('tutor-rejoin-btn');
  if (btn) btn.click();
});

const slider = $('count-slider');
const out = $('count-value');
slider.addEventListener('input', () => {
  out.textContent = slider.value;
  state.count = parseInt(slider.value, 10);
});

$('start-btn').addEventListener('click', startQuiz);

// The topic lists of Cards and Quiz, for the selected deck.
async function loadTopics() {
  const { deck } = state;
  try {
    const { topics } = await api(`/api/topics?deck=${encodeURIComponent(deck || 'All')}`);
    if (deck !== state.deck) return; // another deck was picked meanwhile
    for (const select of [$('cards-topic'), $('quiz-topic')]) {
      const before = select.value;
      select.replaceChildren(new Option('All topics', ''), ...topics.map((t) => new Option(
        t.decks.length > 1 ? `${t.tag} (in ${t.decks.join(', ')})` : t.tag, t.tag,
      )));
      select.value = topics.some((t) => t.tag === before) ? before : '';
    }
  } catch { /* the deck list already shows that Anki is unreachable */ }
  document.dispatchEvent(new CustomEvent('topicsloaded'));
}
for (const name of ['decksloaded', 'deckselected']) document.addEventListener(name, loadTopics);

// Cards, Quiz and Tutor share the deck list; only the middle panel changes.
const SECTION_TITLES = { cards: 'Cards', quiz: 'Quiz', tutor: 'Socratic tutor' };

function showSection(name) {
  state.section = name;
  $('config-title').textContent = SECTION_TITLES[name];
  $('daily-options').classList.toggle('hidden', name !== 'cards');
  $('cards-browser').classList.toggle('hidden', name !== 'cards');
  $('quiz-options').classList.toggle('hidden', name !== 'quiz');
  $('tutor-options').classList.toggle('hidden', name !== 'tutor');
  // A tutoring session needs one deck.
  if (name === 'tutor' && state.deck === 'All' && state.decks.length) selectDeck(state.decks[0]);
  $('start-btn').disabled = !state.decks.length;
  document.dispatchEvent(new CustomEvent('sessiontypechange', { detail: { sessionType: name } }));
  showScreen('setup');
}

// --- Flash Cards Quiz Flow (#quiz) -------------------------------------

function startQuizTimer() {
  stopQuizTimer();
  state.quizStartedAt = Date.now();
  const tick = () => {
    const elapsed = formatDurationMMSS(Date.now() - state.quizStartedAt);
    const timerEl = $('fc-timer');
    if (timerEl) timerEl.textContent = `${elapsed} elapsed`;
    const mobMeta = $('fc-mobile-meta');
    if (mobMeta && state.cards.length) {
      mobMeta.textContent = `Card ${Math.min(state.idx + 1, state.cards.length)} of ${state.cards.length} · ${elapsed}`;
    }
  };
  tick();
  state.quizTimer = setInterval(tick, 1000);
}

function stopQuizTimer() {
  if (state.quizTimer) {
    clearInterval(state.quizTimer);
    state.quizTimer = null;
  }
}

function setModeUI() {
  $('quiz-actions').classList.remove('hidden');
  $('show-answer').classList.remove('hidden');
  $('rate-actions').classList.add('hidden');
}

async function startQuiz() {
  state.deck = state.deck || $('deck-select').value || 'All';
  state.topic = $('cards-topic').value;
  state.count = parseInt(slider.value, 10);
  state.cards = [];
  state.idx = 0;
  state.results = [];
  state.revealed = false;

  $('start-btn').disabled = true;
  showLoading('Loading cards...');

  try {
    const data = await api('/api/quiz', {
      method: 'POST',
      body: JSON.stringify({ deck: state.deck, tag: state.topic, count: state.count }),
    });
    state.cards = data.cards || [];
    if (!state.cards.length) {
      alert(data.message || 'No cards found.');
      hideLoading();
      $('start-btn').disabled = false;
      return;
    }
    hideLoading();
    showScreen('quiz');
    startQuizTimer();
    renderCard();
  } catch (e) {
    alert(`Failed to load cards: ${e.message}`);
    hideLoading();
    $('start-btn').disabled = false;
  }
}

function renderCard() {
  const c = state.cards[state.idx];
  if (!c) return finishQuiz();

  const total = state.cards.length;
  const currentNum = state.idx + 1;
  const deckLabel = c.deckName || state.deck;

  $('q-index').textContent = String(currentNum);
  $('q-total').textContent = String(total);
  $('deck-label').textContent = deckLabel;
  $('fc-drill-title').textContent = deckLabel;
  $('fc-mobile-title').textContent = deckLabel;

  const pct = Math.round((state.results.length / Math.max(1, total)) * 100);
  const progressPct = Math.round((currentNum / Math.max(1, total)) * 100);
  setSvgRing($('fc-ring-progress'), progressPct, 163.36);
  $('fc-ring-count').textContent = `${currentNum} / ${total} Cards`;
  $('fc-ring-pct').textContent = `${pct}% complete`;
  $('fc-mobile-progress').style.width = `${progressPct}%`;

  $('card-front').innerHTML = renderCardTextHtml(c.front || '(empty)');
  $('card-back').innerHTML = renderCardTextHtml(c.back || '(empty)');
  $('card-back-wrap').classList.add('hidden');

  state.revealed = false;

  setModeUI();
  renderFlashcardQueue();
  renderFlashcardMetrics(c);
}

function renderFlashcardQueue() {
  const list = $('fc-queue-list');
  if (!list) return;
  list.innerHTML = '';

  state.cards.forEach((card, i) => {
    const li = document.createElement('li');
    const isActive = i === state.idx;
    const isDone = i < state.idx;
    li.className = `queue-item${isActive ? ' active' : (isDone ? ' done' : '')}`;

    const stateLabel = isActive
      ? 'Active'
      : (isDone ? `Done #${i + 1}` : `Next ${i + 1}`);
    const snippet = String(card.front || '').replace(/\s+/g, ' ').trim();

    li.innerHTML = `
      <span class="queue-dot" aria-hidden="true"></span>
      <div class="queue-body">
        <span class="queue-state">${escapeHtml(stateLabel)}</span>
        <span class="queue-text">${escapeHtml(snippet || '(empty)')}</span>
      </div>`;
    list.appendChild(li);
  });
}

function renderFlashcardMetrics(card) {
  // Real card ease & interval from AnkiConnect
  const easeVal = card && card.ease ? `${Math.round(card.ease / 10)}%` : 'New card';
  const intervalVal = card && card.interval > 0 ? `${card.interval} day${card.interval === 1 ? '' : 's'}` : 'New card';
  $('fc-metric-ease').textContent = easeVal;
  $('fc-metric-interval').textContent = intervalVal;

  // Real deck due count from /api/decks/stats
  const targetDeck = (card && card.deckName) || state.deck;
  if (targetDeck === 'All') {
    $('fc-metric-due').textContent = `${state.totalDue} remaining`;
  } else {
    const found = state.deckStats.find((d) => d.name === targetDeck);
    $('fc-metric-due').textContent = found ? `${found.due} remaining` : '--';
  }

  // Real session accuracy
  const answered = state.results.length;
  if (!answered) {
    $('fc-metric-acc').textContent = '--';
  } else {
    const ok = state.results.filter((r) => ['good', 'easy'].includes(r.rating)).length;
    $('fc-metric-acc').textContent = `${Math.round((ok / answered) * 100)}% Good/Easy`;
  }

  // Real session breakdown bars
  const barsWrap = $('fc-breakdown-bars');
  barsWrap.innerHTML = '';
  const keys = [
    { k: 'easy', label: 'Easy', cls: 'easy' },
    { k: 'good', label: 'Good', cls: 'good' },
    { k: 'hard', label: 'Hard', cls: 'hard' },
    { k: 'again', label: 'Again', cls: 'again' },
  ];

  for (const item of keys) {
    const n = state.results.filter((r) => r.rating === item.k).length;
    const barPct = answered ? Math.round((n / answered) * 100) : 0;
    const row = document.createElement('div');
    row.className = 'bar-row';
    row.innerHTML = `
      <div class="bar-row-head">
        <span>${item.label}</span>
        <span class="muted">${n}${answered ? ` (${barPct}%)` : ''}</span>
      </div>
      <div class="bar-track"><div class="bar-fill ${item.cls}" style="width:${barPct}%"></div></div>`;
    barsWrap.appendChild(row);
  }

  const paceEl = $('fc-pace-line');
  if (answered > 0 && state.quizStartedAt) {
    const avgSec = ((Date.now() - state.quizStartedAt) / 1000 / answered).toFixed(1);
    paceEl.textContent = `${answered} answered · ${avgSec}s avg pace`;
  } else {
    paceEl.textContent = 'Answer cards to see session pace.';
  }
}

$('show-answer').addEventListener('click', () => {
  $('card-back-wrap').classList.remove('hidden');
  $('quiz-actions').classList.add('hidden');
  $('rate-actions').classList.remove('hidden');
  state.revealed = true;
});

for (const btn of document.querySelectorAll('.rate-btn')) {
  btn.addEventListener('click', () => rate(btn.dataset.rating));
}

function rate(rating) {
  const c = state.cards[state.idx];
  if (!c) return;
  state.results.push({
    id: c.id,
    rating,
    front: c.front,
    back: c.back,
    deck: c.deckName,
    interval: c.interval,
    ease: c.ease,
  });
  state.idx++;
  if (state.idx >= state.cards.length) {
    finishQuiz();
  } else {
    renderCard();
  }
}

// Shows the results with the ratings to review. Nothing goes to Anki until Confirm is pressed.
async function finishQuiz() {
  stopQuizTimer();
  hideAnkiReview();
  showScreen('results');
  renderResults({
    deck: state.deck,
    results: state.results,
  });

  try {
    const quizPayload = state.cards.map((c) => ({
      id: c.id,
      front: c.front,
      back: c.back,
      deckName: c.deckName || state.deck,
    }));
    const payload = {
      deck: state.deck,
      tag: state.topic,
      count: state.cards.length,
      quiz: quizPayload,
      results: state.results.map(({ id, rating }) => ({ id, rating })),
    };
    const r = await api('/api/finish', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    $('schedule-status').textContent = 'Saved to history.';
    showAnkiReview(r.review);
  } catch (e) {
    $('schedule-status').textContent = `Could not save this quiz: ${e.message}`;
  }
}

// --- Confirming ratings for Anki ---------------------------------------

const RATING_CHOICES = [['again', 'Again'], ['hard', 'Hard'], ['good', 'Good'], ['easy', 'Easy'], ['', "Don't save"]];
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
  $('anki-confirm-btn').textContent = `Confirm: save ${n} rating${n === 1 ? '' : 's'} to Anki`;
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
    const select = document.createElement('select');
    select.className = 'rating-select';
    select.dataset.cardId = cardId;
    select.setAttribute('aria-label', `Rating for ${li.querySelector('.q').textContent.slice(0, 80)}`);
    for (const [value, text] of RATING_CHOICES) select.add(new Option(text, value, false, value === (early ? '' : rating)));
    select.addEventListener('change', updateConfirmLabel);
    li.appendChild(select);
    const note = document.createElement('p');
    note.className = 'rating-note';
    if (early) note.textContent = 'Not due yet. Saving a pass now would push this card too far ahead.';
    li.appendChild(note);
  }
  $('anki-review-text').className = '';
  $('anki-review-text').textContent = 'Nothing is saved to Anki yet. Check the ratings below, then confirm.';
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
    const r = await api(`/api/reviews/${id}/confirm`, {
      method: 'POST',
      body: JSON.stringify({ ratings: chosenRatings() }),
    });
    if (ankiReview?.id !== id) return;
    const failed = r.failures.length;
    closeAnkiReview(
      `Saved ${r.scheduled} rating${r.scheduled === 1 ? '' : 's'} to Anki.${failed ? ` ${failed} not saved, see below.` : ''}`,
      !failed,
    );
    const notes = new Map([
      ...(r.next || []).map((n) => [n.cardId, `Next review: ${n.days ? `in ${n.days} day${n.days === 1 ? '' : 's'}` : 'later today'}`]),
      ...r.failures.map((f) => [f.id, `Not saved: ${f.error}`]),
    ]);
    for (const s of document.querySelectorAll('#card-list .rating-select')) {
      s.parentElement.querySelector('.rating-note').textContent = notes.get(Number(s.dataset.cardId)) || 'Not saved';
    }
    loadDecks();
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

// Ending early still shows the review, for the cards answered so far.
function stopQuiz() {
  if (state.results.length) finishQuiz();
  else endQuiz();
}

function endQuiz() {
  stopQuizTimer();
  state.cards = [];
  state.idx = 0;
  state.results = [];
  state.revealed = false;
  $('card-back-wrap').classList.add('hidden');
  $('quiz-actions').classList.remove('hidden');
  $('rate-actions').classList.add('hidden');
  hideLoading();
  $('start-btn').disabled = !state.decks.length;
  showScreen('setup');
}

document.querySelectorAll('.fc-end-trigger').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    stopQuiz();
  });
});

// --- Results Screen (#results) -----------------------------------------

function renderResults({ deck, results }) {
  const total = results.length;
  const counts = { again: 0, hard: 0, good: 0, easy: 0 };
  for (const r of results) counts[r.rating]++;
  const passed = counts.good + counts.easy;
  const score = total ? Math.round((passed / total) * 100) : 0;
  $('score-big').textContent = `${score}%`;
  setSvgRing($('results-ring-fg'), score, 314.16);
  $('score-detail').textContent = `${passed} of ${total} cards passed. Deck: ${deck}`;

  $('breakdown-title').textContent = 'Breakdown';
  $('breakdown').innerHTML = Object.entries(counts)
    .map(([k, n]) => `<div class="pill ${k}"><div class="n">${n}</div><div class="l">${k}</div></div>`).join('');

  const list = $('card-list');
  list.innerHTML = '';
  for (const r of results) {
    const li = document.createElement('li');
    li.dataset.cardId = r.id;
    li.innerHTML = `
      <div class="rating-tag ${escapeHtml(r.rating)}">${escapeHtml(r.rating)}</div>
      <div>
        <div class="q">${escapeHtml(r.front.replace(/```\n?/g, ''))}</div>
        <div class="a">${escapeHtml(r.back)}</div>
        <div class="meta-line">${escapeHtml(r.deck)}</div>
      </div>`;
    list.appendChild(li);
  }
}

$('restart-btn').addEventListener('click', () => {
  hideLoading();
  $('start-btn').disabled = !state.decks.length;
  showScreen('setup');
});

// --- Hotkeys -----------------------------------------------------------

document.addEventListener('keydown', (e) => {
  if (e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;

  // Flash Cards hotkeys
  if (!screens.quiz.classList.contains('active')) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    stopQuiz();
    return;
  }

  if (!state.revealed && (e.key === ' ' || e.key === 'Enter')) {
    e.preventDefault();
    $('show-answer').click();
    return;
  }

  if (state.revealed && ['1', '2', '3', '4'].includes(e.key)) {
    e.preventDefault();
    const map = { '1': 'again', '2': 'hard', '3': 'good', '4': 'easy' };
    const btn = document.querySelector(`.rate-btn[data-rating="${map[e.key]}"]`);
    if (btn) btn.click();
  }
});

// --- Header & Mobile Navigation Wiring ---------------------------------

function handleNavTarget(target) {
  if (target === 'history') openHistoryList();
  else showSection(target);
}

document.querySelectorAll('.nav-pill, .mobile-nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    handleNavTarget(btn.getAttribute('data-nav'));
  });
});

$('brand-home-link').addEventListener('click', (e) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  showScreen('setup');
});

$('mobile-menu-btn').addEventListener('click', () => {
  const drawer = $('mobile-nav-drawer');
  const open = drawer.classList.toggle('hidden') === false;
  $('mobile-menu-btn').setAttribute('aria-expanded', String(open));
});

$('view-history-btn').addEventListener('click', () => openHistoryList());
$('history-back-btn').addEventListener('click', () => openHistoryList());
$('history-new-quiz-btn').addEventListener('click', () => showSection('quiz'));
$('history-retake-btn').addEventListener('click', () => retakeFromHistory());

// --- History -----------------------------------------------------------

async function openHistoryList() {
  showScreen('history');
  $('history-list-wrap').classList.remove('hidden');
  $('history-detail-wrap').classList.add('hidden');
  $('history-loading').classList.remove('hidden');
  $('history-loading').textContent = 'Loading...';
  $('history-list').innerHTML = '';
  $('history-empty').classList.add('hidden');

  try {
    const { history } = await api('/api/history');
    historyState.entries = history || [];
    $('history-loading').classList.add('hidden');
    if (!historyState.entries.length) {
      $('history-empty').classList.remove('hidden');
      return;
    }
    renderHistoryList();
  } catch (e) {
    $('history-loading').textContent = `Failed to load history: ${e.message}`;
  }
}

function renderHistoryList() {
  const list = $('history-list');
  list.innerHTML = '';
  const entries = historyState.entries.slice().reverse();
  for (const e of entries) {
    const li = document.createElement('li');
    li.className = 'history-row';
    li.tabIndex = 0;
    const dateLabel = new Date(e.finishedAt).toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
    const counts = e.byRating || {};
    let countsHtml = '';
    if (e.mode === 'mc' || e.mode === 'mixed') {
      countsHtml = `<span class="pill-mini good">✓ ${counts.correct || 0}</span> ` +
                   `<span class="pill-mini again">✗ ${counts.incorrect || 0}</span>`;
    } else {
      const order = ['again', 'hard', 'good', 'easy'];
      countsHtml = order
        .filter((k) => counts[k])
        .map((k) => `<span class="pill-mini ${k}">${counts[k]} ${k}</span>`)
        .join(' ');
    }

    li.innerHTML = `
      <div class="history-row-main">
        <div class="history-row-score">${e.score ?? 0}%</div>
        <div>
          <div class="history-row-title">
            <strong>${escapeHtml(e.deck)}</strong>
            <span class="pill-mini">${escapeHtml(modeLabel(e))}</span>
          </div>
          <div class="history-row-meta muted small">${escapeHtml(dateLabel)} &middot; ${e.answered}/${e.requested} ${e.mode === 'tutor' ? 'rated' : 'answered'}</div>
        </div>
        <div class="history-row-counts">${countsHtml}</div>
      </div>`;
    li.addEventListener('click', () => openHistoryDetail(e.index));
    li.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        openHistoryDetail(e.index);
      }
    });
    list.appendChild(li);
  }
}

async function openHistoryDetail(index) {
  showScreen('history');
  $('history-list-wrap').classList.add('hidden');
  $('history-detail-wrap').classList.remove('hidden');
  $('history-retake-btn').disabled = true;
  $('history-score-big').textContent = '...';
  $('history-score-detail').textContent = 'Loading...';
  $('history-card-list').innerHTML = '';
  $('history-cluster-bg').classList.add('hidden');
  $('history-no-quiz-payload').classList.add('hidden');

  try {
    const entry = await api(`/api/history/${index}`);
    historyState.detail = entry;
    historyState.index = index;
    renderHistoryDetail(entry);
    $('history-retake-btn').disabled = false;
  } catch (e) {
    $('history-score-detail').textContent = `Failed to load: ${e.message}`;
  }
}

function renderHistoryDetail(entry) {
  $('history-score-big').textContent = `${entry.score ?? 0}%`;
  const when = new Date(entry.finishedAt).toLocaleString();
  $('history-score-detail').innerHTML =
    `<strong>${escapeHtml(entry.deck)}</strong> &middot; ${escapeHtml(modeLabel(entry))} &middot; ${escapeHtml(when)}<br>` +
    `${entry.answered}/${entry.requested} ${entry.mode === 'tutor' ? 'cards rated' : 'answered'}`;

  const list = $('history-card-list');
  list.innerHTML = '';
  const quiz = entry.quiz || [];
  const results = entry.results || [];
  const resultById = new Map();
  for (const r of results) resultById.set(String(r.id), r);

  if (entry.mode === 'tutor') {
    $('history-retake-btn').classList.add('hidden');
    if (entry.tutorSummary || (Array.isArray(entry.skills) && entry.skills.length)) {
      $('history-cluster-bg').classList.remove('hidden');
      $('history-cluster-bg-heading').textContent = 'Tutor Summary';
      $('history-cluster-bg-text').textContent = entry.tutorSummary || '(no summary saved)';
      $('history-cluster-intuition-heading').textContent = 'Final Skill Map';
      const skillsText = Array.isArray(entry.skills) && entry.skills.length
        ? entry.skills.map((s) => `${s.name}: ${s.level}/5`).join(' · ')
        : '(no skill map saved)';
      $('history-cluster-intuition-text').textContent = skillsText;
    }
    if (!results.length) {
      $('history-no-quiz-payload').textContent = 'No card ratings were applied in this tutoring session.';
      $('history-no-quiz-payload').classList.remove('hidden');
      return;
    }
    for (const r of results) {
      const li = document.createElement('li');
      const rating = r.rating || 'good';
      li.innerHTML = `
        <div class="rating-tag ${escapeHtml(rating)}">${escapeHtml(rating)}</div>
        <div>
          <div class="q">Card #${escapeHtml(String(r.id))}</div>
          <div class="meta-line">Applied from tutoring session &middot; ${escapeHtml(entry.deck)}</div>
        </div>`;
      list.appendChild(li);
    }
    return;
  }

  // Old notes quizzes can still be read, but not made again.
  $('history-retake-btn').classList.toggle('hidden', entry.sessionType === 'cluster');
  $('history-no-quiz-payload').textContent = "This older quiz didn't save its questions. Only the score is available above.";

  if (!quiz.length) {
    $('history-no-quiz-payload').classList.remove('hidden');
    return;
  }

  const firstCluster = quiz.find((q) => q.cluster && (q.cluster.background || q.cluster.intuition))?.cluster;
  if (firstCluster) {
    $('history-cluster-bg').classList.remove('hidden');
    $('history-cluster-bg-heading').textContent = 'Concept Background';
    $('history-cluster-bg-text').textContent = firstCluster.background || '(no background saved)';
    $('history-cluster-intuition-heading').textContent = 'Intuition';
    $('history-cluster-intuition-text').textContent = firstCluster.intuition || '(no intuition saved)';
  }

  quiz.forEach((q, i) => {
    const r = resultById.get(String(q.id)) || {};
    const li = document.createElement('li');

    if (entry.mode === 'mc') {
      const tagClass = r.correct ? 'good' : 'again';
      const tagLabel = r.correct ? '✓' : '✗';
      const optionsHtml = (q.options || []).map((o) => {
        const isPick = o.label === r.pickedLabel;
        const isCorrect = o.isCorrect;
        const cls = ['mc-option-static'];
        if (isCorrect) cls.push('correct');
        if (isPick && !isCorrect) cls.push('wrong-pick');
        const mark = isCorrect ? ' ✓' : (isPick ? ' ✗ (your pick)' : '');
        return `<div class="${cls.join(' ')}"><strong>${escapeHtml(o.label)}.</strong> ${escapeHtml(o.text)}${escapeHtml(mark)}</div>`;
      }).join('');
      li.innerHTML = `
        <div class="rating-tag ${tagClass}">${tagLabel}</div>
        <div>
          <div class="q">${i + 1}. ${escapeHtml(q.front)}</div>
          <div class="mc-options-static">${optionsHtml}</div>
          ${r.pickedLabel ? `<div class="meta-line">You picked <strong>${escapeHtml(r.pickedLabel)}</strong></div>` : '<div class="meta-line muted">(no answer recorded)</div>'}
          <div class="meta-line">card #${escapeHtml(String(q.id))} &middot; ${escapeHtml(q.deckName || entry.deck)}</div>
        </div>`;
    } else if (entry.mode === 'mixed') {
      li.innerHTML = `
        <div class="rating-tag ${r.correct ? 'good' : 'again'}">${r.correct ? 'Right' : 'Wrong'}</div>
        <div>
          <div class="q">${i + 1}. ${escapeHtml(q.front)}</div>
          ${q.code ? `<pre class="result-code">${escapeHtml(q.code)}</pre>` : ''}
          <div class="a">${escapeHtml(q.back)}</div>
          <div class="meta-line">You answered: ${escapeHtml(r.response || 'nothing')}</div>
          <div class="meta-line">${escapeHtml(q.deckName)}</div>
        </div>`;
    } else {
      const rating = r.rating || 'again';
      li.innerHTML = `
        <div class="rating-tag ${escapeHtml(rating)}">${escapeHtml(rating)}</div>
        <div>
          <div class="q">${i + 1}. ${escapeHtml(q.front)}</div>
          <div class="a">${escapeHtml(q.back)}</div>
          <div class="meta-line">card #${escapeHtml(String(q.id))} &middot; ${escapeHtml(q.deckName || entry.deck)}</div>
        </div>`;
    }
    list.appendChild(li);
  });
}

async function retakeFromHistory() {
  const entry = historyState.detail;
  if (!entry) return;

  if (!state.decks.length) await loadDecks();

  const [deck, tag] = [entry.scopeDeck || entry.deck, entry.tag || ''];
  if (deck === 'All' || state.decks.includes(deck)) selectDeck(deck);
  await loadTopics();
  $('cards-topic').value = tag;
  if (entry.mode === 'mixed' || entry.mode === 'mc') {
    const scope = entry.scope || { deck: entry.deck, types: ['mc'] };
    return window.MixedQuiz.start({ ...scope, count: entry.requested || 10 });
  }
  const targetCount = entry.requested || entry.answered || 10;
  slider.value = String(Math.max(1, Math.min(20, targetCount)));
  out.textContent = slider.value;
  state.count = parseInt(slider.value, 10);

  showSection('cards');
  await startQuiz();
}

// Shared bridge for public/tutor.js
window.AnkiQuizzer = {
  api,
  showScreen,
  escapeHtml,
  setSvgRing,
  setTutorHeader,
  refreshDashboard,
  getDecks: () => state.decks.slice(),
  getSelectedDeck: () => state.deck,
  refreshHealthAndDecks: async () => {
    const ok = await refreshHealth();
    if (ok) await loadDecks();
  },
  openHistoryList,
  h,
  selectDeck,
  loadTopics,
  showSection,
  showAnkiReview,
  hideAnkiReview,
};

// --- Boot --------------------------------------------------------------

(async function init() {
  const ok = await refreshHealth();
  if (ok) {
    await loadDecks();
  } else {
    $('deck-list').innerHTML = '<div class="deck-skeleton muted small">Anki unreachable. Start Anki with AnkiConnect and click refresh.</div>';
    $('start-btn').disabled = true;
  }
  await refreshDashboard();
})();
