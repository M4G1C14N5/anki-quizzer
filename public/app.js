// Quizzer frontend logic (pure vanilla JS, no build step).
// Preserves all existing quiz, notes-to-quiz, history, and AnkiConnect API contracts.

const $ = (id) => document.getElementById(id);
const screens = {
  setup: $('setup'),
  quiz: $('quiz'),
  notes: $('notes-quiz'),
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
  deckSearch: '',
  count: 10,
  mode: 'recall',     // 'recall' | 'mc'
  sessionType: 'daily', // 'daily' | 'cluster' | 'tutor'
  cards: [],
  idx: 0,
  revealed: false,
  mcAnswered: false,
  mcPicked: null,
  results: [],
  quizStartedAt: null,
  quizTimer: null,
};

// Dedicated state for Notes-to-Quiz studio (3-column workspace)
const notesState = {
  active: false,
  goal: '',
  notes: '',
  concepts: [],   // [{ title, background, intuition, quizCount }]
  cards: [],      // flattened [{ id, front, back, options, cluster, conceptIdx }]
  idx: 0,
  mcAnswered: false,
  results: [],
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

function formatDurationMMSS(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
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
  const navKey = screenName === 'notes'
    ? 'notes'
    : (screenName === 'history' ? 'history' : 'setup');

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
    updateNotesLlmStatus();
    updateAnkiFooter();
    return h.ok;
  } catch (e) {
    pill.className = 'connection-pill bad';
    dot.className = 'dot bad';
    text.textContent = 'API error';
    $('health-pre').textContent = String(e);
    updateNotesLlmStatus();
    return false;
  }
}

function updateNotesLlmStatus() {
  const el = $('notes-llm-status');
  if (!el) return;
  const h = state.health;
  if (!h) {
    el.textContent = 'Checking LLM configuration...';
    return;
  }
  if (h.llmConfigured) {
    el.textContent = h.llmModel
      ? `Server LLM ready (${h.llmModel})`
      : 'Server LLM configured and ready';
  } else {
    el.textContent = 'LLM_API_KEY is not set on the server. Concept generation requires an LLM key.';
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

    // Default to first deck if available and current deck isn't valid
    if (state.decks.length) {
      if (!state.deck || (state.deck !== 'All' && !state.decks.includes(state.deck))) {
        state.deck = state.decks[0];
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
      const modeName = e.mode === 'tutor'
        ? 'Socratic'
        : (e.sessionType === 'cluster' ? 'Notes' : (e.mode === 'mc' ? 'MC' : 'Recall'));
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

for (const r of document.querySelectorAll('input[name="quiz-mode"]')) {
  r.addEventListener('change', (e) => {
    state.mode = e.target.value === 'mc' ? 'mc' : 'recall';
  });
}

// Session type selector on Home
for (const r of document.querySelectorAll('input[name="session-type"]')) {
  r.addEventListener('change', (e) => {
    state.sessionType = e.target.value;
    const isCluster = state.sessionType === 'cluster';
    const isTutor = state.sessionType === 'tutor';
    $('daily-options').classList.toggle('hidden', isCluster || isTutor);
    $('cluster-options').classList.toggle('hidden', !isCluster);
    $('tutor-options').classList.toggle('hidden', !isTutor);

    if (isTutor && state.deck === 'All' && state.decks.length) {
      selectDeck(state.decks[0]);
    }
    if (!isCluster && !isTutor) {
      $('start-btn').disabled = !state.decks.length;
    }
    document.dispatchEvent(new CustomEvent('sessiontypechange', { detail: { sessionType: state.sessionType } }));
  });
}

// Sync Home Notes-to-Quiz inputs with dedicated Notes-to-Quiz studio
$('home-session-goal').addEventListener('input', (e) => {
  $('session-goal').value = e.target.value;
});
$('home-session-notes').addEventListener('input', (e) => {
  $('session-notes').value = e.target.value;
  updateNotesWordCount();
});
$('home-notes-open-btn').addEventListener('click', () => {
  $('session-goal').value = $('home-session-goal').value || $('session-goal').value;
  $('session-notes').value = $('home-session-notes').value || $('session-notes').value;
  updateNotesWordCount();
  showScreen('notes');
});
$('home-notes-generate-btn').addEventListener('click', () => {
  $('session-goal').value = $('home-session-goal').value;
  $('session-notes').value = $('home-session-notes').value;
  updateNotesWordCount();
  showScreen('notes');
  startNotesQuiz();
});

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
  const isMC = state.mode === 'mc';
  $('quiz-actions').classList.toggle('hidden', isMC);
  $('show-answer').classList.toggle('hidden', isMC);
  $('mc-options').classList.toggle('hidden', !isMC);
  $('mc-feedback').classList.add('hidden');
  $('mc-explanations').classList.add('hidden');
  $('mc-next-actions').classList.add('hidden');
  $('rate-actions').classList.add('hidden');
  $('hotkeys-recall').classList.toggle('hidden', isMC);
  $('hotkeys-mc').classList.toggle('hidden', !isMC);
}

async function startQuiz() {
  state.deck = state.deck || $('deck-select').value || 'All';
  state.count = parseInt(slider.value, 10);
  state.cards = [];
  state.idx = 0;
  state.results = [];
  state.revealed = false;
  state.mcAnswered = false;
  state.mcPicked = null;

  $('start-btn').disabled = true;
  showLoading(state.mode === 'mc' ? 'Loading questions...' : 'Loading cards...');

  try {
    const data = await api('/api/quiz', {
      method: 'POST',
      body: JSON.stringify({ deck: state.deck, count: state.count, mode: state.mode }),
    });
    state.cards = data.cards || [];
    if (!state.cards.length) {
      alert(data.message || 'No cards found in this deck.');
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
  const modeTitle = state.mode === 'mc' ? 'Multiple Choice' : 'Recall Mode';

  $('q-index').textContent = String(currentNum);
  $('q-total').textContent = String(total);
  $('deck-label').textContent = deckLabel;
  $('fc-drill-title').textContent = `${deckLabel} (${modeTitle})`;
  $('fc-mobile-title').textContent = `${deckLabel} (${state.mode === 'mc' ? 'MC' : 'Recall'})`;

  const pct = Math.round((state.results.length / Math.max(1, total)) * 100);
  const progressPct = Math.round((currentNum / Math.max(1, total)) * 100);
  setSvgRing($('fc-ring-progress'), progressPct, 163.36);
  $('fc-ring-count').textContent = `${currentNum} / ${total} Cards`;
  $('fc-ring-pct').textContent = `${pct}% complete`;
  $('fc-mobile-progress').style.width = `${progressPct}%`;

  const conceptLabel = $('concept-label');
  if (c.cluster && c.cluster.title) {
    conceptLabel.textContent = c.cluster.title;
    conceptLabel.classList.remove('hidden');
  } else {
    conceptLabel.classList.add('hidden');
  }

  $('card-front').innerHTML = renderCardTextHtml(c.front || '(empty)');
  $('card-back').innerHTML = renderCardTextHtml(c.back || '(empty)');
  $('card-back-wrap').classList.add('hidden');

  state.revealed = false;
  state.mcAnswered = false;
  state.mcPicked = null;

  setModeUI();
  renderFlashcardQueue();
  renderFlashcardMetrics(c);

  if (state.mode === 'mc') {
    renderMCOptions(c);
  }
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
  } else if (state.mode === 'mc') {
    const ok = state.results.filter((r) => r.correct).length;
    $('fc-metric-acc').textContent = `${Math.round((ok / answered) * 100)}% Correct`;
  } else {
    const ok = state.results.filter((r) => ['good', 'easy'].includes(r.rating)).length;
    $('fc-metric-acc').textContent = `${Math.round((ok / answered) * 100)}% Good/Easy`;
  }

  // Real session breakdown bars
  const barsWrap = $('fc-breakdown-bars');
  barsWrap.innerHTML = '';
  const keys = state.mode === 'mc'
    ? [
        { k: 'correct', label: 'Correct', cls: 'good' },
        { k: 'incorrect', label: 'Incorrect', cls: 'again' },
      ]
    : [
        { k: 'easy', label: 'Easy', cls: 'easy' },
        { k: 'good', label: 'Good', cls: 'good' },
        { k: 'hard', label: 'Hard', cls: 'hard' },
        { k: 'again', label: 'Again', cls: 'again' },
      ];

  for (const item of keys) {
    const n = state.mode === 'mc'
      ? state.results.filter((r) => (item.k === 'correct' ? r.correct : !r.correct)).length
      : state.results.filter((r) => r.rating === item.k).length;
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

function renderMCOptions(card) {
  const container = $('mc-options');
  container.innerHTML = '';
  if (!Array.isArray(card.options) || card.options.length === 0) {
    container.textContent = '(no options for this card)';
    return;
  }
  for (const opt of card.options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mc-option';
    btn.dataset.label = opt.label;
    btn.dataset.correct = String(!!opt.isCorrect);
    btn.innerHTML = `<span class="mc-letter">${escapeHtml(opt.label)}</span><span class="mc-text">${escapeHtml(opt.text)}</span>`;
    btn.addEventListener('click', () => pickMCOption(btn, opt));
    container.appendChild(btn);
  }
}

function pickMCOption(btn, opt) {
  if (state.mcAnswered) return;
  state.mcAnswered = true;
  state.mcPicked = opt;

  const container = $('mc-options');
  const card = state.cards[state.idx];

  for (const b of container.querySelectorAll('.mc-option')) {
    const isCorrect = b.dataset.correct === 'true';
    b.disabled = true;
    if (isCorrect) b.classList.add('correct');
    else if (b === btn) b.classList.add('incorrect');
    else b.classList.add('dim');
  }

  const fb = $('mc-feedback');
  if (opt.isCorrect) {
    fb.className = 'mc-feedback ok';
    fb.innerHTML = '✓ Correct!';
  } else {
    const correctBtn = container.querySelector('.mc-option.correct');
    const correctLabel = correctBtn ? correctBtn.dataset.label : '?';
    const correctText = correctBtn ? correctBtn.querySelector('.mc-text').textContent : '';
    fb.className = 'mc-feedback bad';
    fb.innerHTML = `✗ Incorrect. The answer was <strong>${escapeHtml(correctLabel)}.</strong> ${escapeHtml(correctText)}`;
  }
  fb.classList.remove('hidden');

  $('card-back-wrap').classList.remove('hidden');
  renderMCExplanations($('mc-explanations'), card.options, opt.label);

  state.results.push({
    id: card.id,
    correct: !!opt.isCorrect,
    front: card.front,
    back: card.back,
    options: card.options,
    pickedLabel: opt.label,
    deck: card.deckName,
    interval: card.interval,
    ease: card.ease,
    mode: 'mc',
    sessionType: 'daily',
  });

  renderFlashcardMetrics(card);
  $('mc-next-actions').classList.remove('hidden');
}

function mcNext() {
  $('mc-next-actions').classList.add('hidden');
  state.idx++;
  if (state.idx >= state.cards.length) {
    finishQuiz();
  } else {
    renderCard();
  }
}

$('mc-next-btn').addEventListener('click', mcNext);

function renderMCExplanations(container, options, pickedLabel) {
  container.innerHTML = '';
  if (!Array.isArray(options) || !options.some((o) => o.explanation)) {
    container.classList.add('hidden');
    return;
  }
  container.classList.remove('hidden');

  for (const opt of options) {
    const item = document.createElement('div');
    const isCorrect = !!opt.isCorrect;
    const isPicked = opt.label === pickedLabel;
    item.className = `mc-explanation-item${isCorrect ? ' is-correct' : (isPicked ? ' is-wrong' : '')}`;

    const label = document.createElement('span');
    label.className = 'mc-ex-label';
    label.textContent = opt.label;

    const text = document.createElement('span');
    text.className = 'mc-ex-text';
    text.textContent = opt.explanation || '(No explanation available)';

    item.appendChild(label);
    item.appendChild(text);
    container.appendChild(item);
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
  if (!c || state.mode === 'mc') return;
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
    mode: state.mode,
    sessionType: 'daily',
    deck: state.deck,
    results: state.results,
  });

  try {
    const quizPayload = state.cards.map((c) => ({
      id: c.id,
      front: c.front,
      back: c.back,
      deckName: c.deckName || state.deck,
      options: c.options || null,
      cluster: c.cluster || null,
    }));
    const payload = state.mode === 'mc'
      ? {
          deck: state.deck,
          count: state.cards.length,
          mode: 'mc',
          sessionType: 'daily',
          quiz: quizPayload,
          results: state.results.map(({ id, correct, pickedLabel, sessionType }) => ({ id, correct, pickedLabel, sessionType })),
        }
      : {
          deck: state.deck,
          count: state.cards.length,
          sessionType: 'daily',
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
  const rated = new Map(review.ratings.map((r) => [r.cardId, r.rating]));
  for (const li of document.querySelectorAll('#card-list li[data-card-id]')) {
    const cardId = Number(li.dataset.cardId);
    if (!rated.has(cardId)) continue;
    const select = document.createElement('select');
    select.className = 'rating-select';
    select.dataset.cardId = cardId;
    select.setAttribute('aria-label', `Rating for ${li.querySelector('.q').textContent.slice(0, 80)}`);
    for (const [value, text] of RATING_CHOICES) select.add(new Option(text, value, false, value === rated.get(cardId)));
    select.addEventListener('change', updateConfirmLabel);
    li.appendChild(select);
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
    const failed = new Set(r.failures.map((f) => f.id)).size;
    closeAnkiReview(
      `Saved ${r.scheduled} rating${r.scheduled === 1 ? '' : 's'} to Anki.${failed ? ` ${failed} could not be saved completely: ${r.failures[0].error}` : ''}`,
      !failed,
    );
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
  state.mcAnswered = false;
  state.mcPicked = null;
  $('card-back-wrap').classList.add('hidden');
  $('quiz-actions').classList.remove('hidden');
  $('rate-actions').classList.add('hidden');
  $('mc-feedback').classList.add('hidden');
  $('mc-explanations').classList.add('hidden');
  $('mc-next-actions').classList.add('hidden');
  $('mc-options').innerHTML = '';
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

// --- Notes-to-Quiz Studio (#notes-quiz) --------------------------------

function updateNotesWordCount() {
  const txt = ($('session-notes')?.value || '').trim();
  const words = txt ? txt.split(/\s+/).length : 0;
  const el = $('notes-word-count');
  if (el) {
    el.textContent = `Word count: ${words} word${words === 1 ? '' : 's'}`;
  }
}

$('session-notes').addEventListener('input', () => {
  $('home-session-notes').value = $('session-notes').value;
  updateNotesWordCount();
});
$('session-goal').addEventListener('input', () => {
  $('home-session-goal').value = $('session-goal').value;
});

$('notes-generate-btn').addEventListener('click', startNotesQuiz);
$('notes-end-btn').addEventListener('click', () => {
  notesState.active = false;
  $('notes-active-drill').classList.add('hidden');
  $('notes-empty-state').classList.remove('hidden');
  renderNotesCoverage();
});
$('notes-next-btn').addEventListener('click', notesNext);

async function startNotesQuiz() {
  const goal = $('session-goal').value.trim();
  const notes = $('session-notes').value.trim();
  if (!goal && !notes) {
    alert('Enter a learning goal or paste some study notes first.');
    return;
  }

  $('notes-generate-btn').disabled = true;
  showLoading('Generating concept quiz from your notes...', 'Usually takes 20 to 60 seconds.');

  try {
    const data = await api('/api/session-quiz', {
      method: 'POST',
      body: JSON.stringify({ goal, notes }),
    });

    const concepts = [];
    const cards = [];
    for (const [cIdx, concept] of (data.concepts || []).entries()) {
      const qList = Array.isArray(concept.quiz) ? concept.quiz : [];
      concepts.push({
        title: concept.title || `Concept ${cIdx + 1}`,
        background: concept.background || '',
        intuition: concept.intuition || '',
        quizCount: qList.length,
      });
      for (const q of qList) {
        cards.push({
          id: `session-${cards.length}`,
          front: q.question || '(no question)',
          back: (q.options || []).find((o) => o.isCorrect)?.text || '',
          options: (q.options || []).map((o) => ({
            label: o.label,
            text: o.text,
            isCorrect: !!o.isCorrect,
            explanation: o.explanation || null,
          })),
          cluster: {
            title: concept.title || `Concept ${cIdx + 1}`,
            background: concept.background || '',
            intuition: concept.intuition || '',
          },
          conceptIdx: cIdx,
        });
      }
    }

    if (!cards.length) {
      alert(data.error || 'No questions were generated. Try adding more detailed notes.');
      return;
    }

    notesState.active = true;
    notesState.goal = goal;
    notesState.notes = notes;
    notesState.concepts = concepts;
    notesState.cards = cards;
    notesState.idx = 0;
    notesState.mcAnswered = false;
    notesState.results = [];

    $('notes-empty-state').classList.add('hidden');
    $('notes-active-drill').classList.remove('hidden');
    renderNotesQuestion();
  } catch (e) {
    alert(`Failed to generate quiz: ${e.message}`);
  } finally {
    hideLoading();
    $('notes-generate-btn').disabled = false;
  }
}

function renderNotesQuestion() {
  const card = notesState.cards[notesState.idx];
  if (!card) return finishNotesQuiz();

  notesState.mcAnswered = false;
  const total = notesState.cards.length;
  const curConcept = notesState.concepts[card.conceptIdx];
  const shortGoal = notesState.goal ? notesState.goal.split(':')[0].slice(0, 32) : 'Notes Drill';

  $('notes-q-meta').textContent = `ACTIVE DRILL: ${shortGoal.toUpperCase()} · QUESTION ${notesState.idx + 1} OF ${total}`;
  $('notes-concept-title').textContent = `CONCEPT: ${curConcept ? curConcept.title : 'Concept'}`;
  $('notes-question-text').textContent = card.front;

  // Optional real background & intuition from /api/session-quiz
  const bgDetails = $('notes-bg-details');
  const bgBody = $('notes-bg-body');
  if (curConcept && (curConcept.background || curConcept.intuition)) {
    bgBody.innerHTML = '';
    if (curConcept.background) {
      const p = document.createElement('p');
      p.style.margin = '0';
      p.innerHTML = `<strong>Background:</strong> ${escapeHtml(curConcept.background)}`;
      bgBody.appendChild(p);
    }
    if (curConcept.intuition) {
      const p = document.createElement('p');
      p.style.margin = '0';
      p.innerHTML = `<strong>Intuition:</strong> ${escapeHtml(curConcept.intuition)}`;
      bgBody.appendChild(p);
    }
    bgDetails.open = false;
    bgDetails.classList.remove('hidden');
  } else {
    bgDetails.classList.add('hidden');
  }

  $('notes-mc-feedback').classList.add('hidden');
  $('notes-mc-explanations').classList.add('hidden');
  $('notes-next-actions').classList.add('hidden');

  const optsWrap = $('notes-mc-options');
  optsWrap.innerHTML = '';
  for (const opt of card.options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mc-option';
    btn.dataset.label = opt.label;
    btn.dataset.correct = String(!!opt.isCorrect);
    btn.innerHTML = `<span class="mc-letter">${escapeHtml(opt.label)}</span><span class="mc-text">${escapeHtml(opt.text)}</span>`;
    btn.addEventListener('click', () => pickNotesOption(btn, opt));
    optsWrap.appendChild(btn);
  }

  renderNotesStepper(card.conceptIdx);
  renderNotesCoverage();
}

function pickNotesOption(btn, opt) {
  if (notesState.mcAnswered) return;
  notesState.mcAnswered = true;

  const card = notesState.cards[notesState.idx];
  const container = $('notes-mc-options');

  for (const b of container.querySelectorAll('.mc-option')) {
    const isCorrect = b.dataset.correct === 'true';
    b.disabled = true;
    if (isCorrect) b.classList.add('correct');
    else if (b === btn) b.classList.add('incorrect');
    else b.classList.add('dim');
  }

  const fb = $('notes-mc-feedback');
  if (opt.isCorrect) {
    fb.className = 'mc-feedback ok';
    const explanation = opt.explanation ? ` ${escapeHtml(opt.explanation)}` : '';
    fb.innerHTML = `✓ Correct!${explanation}`;
  } else {
    const correctBtn = container.querySelector('.mc-option.correct');
    const correctLabel = correctBtn ? correctBtn.dataset.label : '?';
    const correctOpt = card.options.find((o) => o.isCorrect);
    const explanation = correctOpt && correctOpt.explanation ? ` ${escapeHtml(correctOpt.explanation)}` : '';
    fb.className = 'mc-feedback bad';
    fb.innerHTML = `✗ Incorrect. Correct answer: <strong>${escapeHtml(correctLabel)}.</strong>${explanation}`;
  }
  fb.classList.remove('hidden');

  renderMCExplanations($('notes-mc-explanations'), card.options, opt.label);

  notesState.results.push({
    id: card.id,
    correct: !!opt.isCorrect,
    front: card.front,
    back: card.back,
    options: card.options,
    pickedLabel: opt.label,
    deck: 'Notes',
    mode: 'mc',
    sessionType: 'cluster',
    conceptIdx: card.conceptIdx,
  });

  renderNotesCoverage();
  $('notes-next-btn').textContent = notesState.idx + 1 >= notesState.cards.length
    ? 'Finish Drill →'
    : 'Next Question →';
  $('notes-next-actions').classList.remove('hidden');
}

function notesNext() {
  $('notes-next-actions').classList.add('hidden');
  notesState.idx++;
  if (notesState.idx >= notesState.cards.length) {
    finishNotesQuiz();
  } else {
    renderNotesQuestion();
  }
}

function renderNotesStepper(activeConceptIdx) {
  const wrap = $('notes-concept-stepper');
  if (!wrap) return;
  wrap.innerHTML = '';

  notesState.concepts.forEach((c, idx) => {
    const isDone = idx < activeConceptIdx;
    const isActive = idx === activeConceptIdx;
    const node = document.createElement('div');
    node.className = `stepper-node${isActive ? ' active' : (isDone ? ' done' : '')}`;
    const shortTitle = c.title.length > 22 ? `${c.title.slice(0, 21)}…` : c.title;
    node.innerHTML = `
      <span class="stepper-dot" aria-hidden="true">${isDone ? '✓' : (isActive ? '●' : '')}</span>
      <span>Concept ${idx + 1}: ${escapeHtml(shortTitle)}</span>`;
    wrap.appendChild(node);

    if (idx < notesState.concepts.length - 1) {
      const line = document.createElement('div');
      line.className = `stepper-line${isDone ? ' done' : ''}`;
      wrap.appendChild(line);
    }
  });
}

function renderNotesCoverage() {
  const arc = $('notes-coverage-arc');
  const pctEl = $('notes-coverage-pct');
  const subEl = $('notes-coverage-sub');
  const listEl = $('notes-concepts-list');

  if (!notesState.active || !notesState.cards.length) {
    setSvgRing(arc, 0, 219.9);
    pctEl.textContent = '0%';
    subEl.textContent = 'Not started';
    listEl.innerHTML = '<div class="dash-empty muted small">Concepts will appear here after generation.</div>';
    return;
  }

  const total = notesState.cards.length;
  const answered = notesState.results.length;
  const pct = Math.round((answered / total) * 100);
  setSvgRing(arc, pct, 219.9);
  pctEl.textContent = `${pct}%`;
  subEl.textContent = `${answered} of ${total} drilled`;

  const currentCard = notesState.cards[notesState.idx];
  const activeConceptIdx = currentCard ? currentCard.conceptIdx : -1;

  listEl.innerHTML = '';
  notesState.concepts.forEach((c, idx) => {
    const answeredInConcept = notesState.results.filter((r) => r.conceptIdx === idx).length;
    const conceptPct = c.quizCount ? Math.round((answeredInConcept / c.quizCount) * 100) : 0;
    const isDone = c.quizCount > 0 && answeredInConcept >= c.quizCount;
    const isActive = idx === activeConceptIdx && !isDone;

    const row = document.createElement('div');
    row.className = `concept-card-row${isActive ? ' active' : (isDone ? ' done' : '')}`;

    const badge = isDone
      ? '<span class="status-chip done">Completed</span>'
      : (isActive
          ? '<span class="status-chip active">In Progress</span>'
          : '<span class="status-chip">Up Next</span>');

    row.innerHTML = `
      <span class="concept-num">${idx + 1}</span>
      <div class="concept-card-meta">
        <strong>${escapeHtml(c.title)}</strong>
        <span class="muted small">${c.quizCount} question${c.quizCount === 1 ? '' : 's'} &middot; ${conceptPct}% drilled</span>
      </div>
      ${badge}`;
    listEl.appendChild(row);
  });
}

async function finishNotesQuiz() {
  hideAnkiReview();
  notesState.active = false;
  showScreen('results');
  renderResults({
    mode: 'mc',
    sessionType: 'cluster',
    deck: 'Notes',
    results: notesState.results,
  });

  try {
    const quizPayload = notesState.cards.map((c) => ({
      id: c.id,
      front: c.front,
      back: c.back,
      deckName: 'Notes',
      options: c.options || null,
      cluster: c.cluster || null,
    }));
    const r = await api('/api/finish', {
      method: 'POST',
      body: JSON.stringify({
        deck: 'Notes',
        count: notesState.cards.length,
        mode: 'mc',
        sessionType: 'cluster',
        goal: notesState.goal,
        notes: notesState.notes,
        quiz: quizPayload,
        results: notesState.results.map(({ id, correct, pickedLabel, sessionType }) => ({
          id, correct, pickedLabel, sessionType,
        })),
      }),
    });
    $('schedule-status').textContent = r.saved
      ? '✓ Saved to history. Notes drills do not reschedule Anki cards.'
      : 'Failed to save to history.';
  } catch (e) {
    $('schedule-status').textContent = `Save error: ${e.message}`;
  }
}

// --- Results Screen (#results) -----------------------------------------

function renderResults({ mode, sessionType, deck, results }) {
  const total = results.length;
  let score = 0;
  if (mode === 'mc') {
    const correct = results.filter((r) => r.correct === true).length;
    score = total ? Math.round((correct / total) * 100) : 0;
  } else {
    const good = results.filter((r) => ['good', 'easy'].includes(r.rating)).length;
    score = total ? Math.round((good / total) * 100) : 0;
  }
  $('score-big').textContent = `${score}%`;
  setSvgRing($('results-ring-fg'), score, 314.16);

  const counts = { again: 0, hard: 0, good: 0, easy: 0, correct: 0, incorrect: 0 };
  for (const r of results) {
    if (mode === 'mc') counts[r.correct ? 'correct' : 'incorrect']++;
    else counts[r.rating] = (counts[r.rating] || 0) + 1;
  }

  if (sessionType === 'cluster') {
    $('score-detail').innerHTML =
      `<strong>${counts.correct}</strong> of <strong>${total}</strong> answered correctly<br>` +
      'Mode: <strong>Notes-to-Quiz</strong>';
  } else if (mode === 'mc') {
    $('score-detail').innerHTML =
      `<strong>${counts.correct}</strong> of <strong>${total}</strong> answered correctly<br>` +
      `Mode: <strong>Multiple Choice</strong> · Deck: <strong>${escapeHtml(deck)}</strong>`;
  } else {
    const good = counts.good + counts.easy;
    $('score-detail').innerHTML =
      `<strong>${good}</strong> of <strong>${total}</strong> cards passed<br>` +
      `Mode: <strong>Recall</strong> · Deck: <strong>${escapeHtml(deck)}</strong>`;
  }

  const bd = $('breakdown');
  bd.innerHTML = '';
  const keys = mode === 'mc' ? ['correct', 'incorrect'] : ['again', 'hard', 'good', 'easy'];
  for (const k of keys) {
    const p = document.createElement('div');
    p.className = `pill ${k}`;
    p.innerHTML = `<div class="n">${counts[k] || 0}</div><div class="l">${k}</div>`;
    bd.appendChild(p);
  }

  const list = $('card-list');
  list.innerHTML = '';
  for (const r of results) {
    const li = document.createElement('li');
    if (sessionType !== 'cluster') li.dataset.cardId = r.id;
    if (mode === 'mc') {
      const tagClass = r.correct ? 'good' : 'again';
      const tagLabel = r.correct ? '✓' : '✗';
      const metaHtml = r.sessionType === 'cluster'
        ? (r.pickedLabel ? `<div class="meta-line">You picked <strong>${escapeHtml(r.pickedLabel)}</strong></div>` : '')
        : `<div class="meta-line">${r.pickedLabel ? `You picked <strong>${escapeHtml(r.pickedLabel)}</strong> · ` : ''}card #${r.id} · ${escapeHtml(r.deck)}</div>`;
      li.innerHTML = `
        <div class="rating-tag ${tagClass}">${tagLabel}</div>
        <div>
          <div class="q">${escapeHtml(r.front.replace(/```\n?/g, ''))}</div>
          <div class="a">${escapeHtml(r.back)}</div>
          ${metaHtml}
        </div>`;
    } else {
      li.innerHTML = `
        <div class="rating-tag ${escapeHtml(r.rating)}">${escapeHtml(r.rating)}</div>
        <div>
          <div class="q">${escapeHtml(r.front.replace(/```\n?/g, ''))}</div>
          <div class="a">${escapeHtml(r.back)}</div>
          <div class="meta-line">card #${r.id} · ${escapeHtml(r.deck)} · interval ${r.interval}d · ease ${(r.ease / 1000).toFixed(2)}</div>
        </div>`;
    }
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

  // Notes-to-Quiz hotkeys
  if (screens.notes.classList.contains('active') && notesState.active) {
    if (!notesState.mcAnswered) {
      const k = e.key.toUpperCase();
      if (['A', 'B', 'C', 'D'].includes(k)) {
        const btn = $('notes-mc-options').querySelector(`.mc-option[data-label="${k}"]`);
        if (btn && !btn.disabled) {
          e.preventDefault();
          btn.click();
          return;
        }
      }
    } else if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      notesNext();
      return;
    }
  }

  // Flash Cards hotkeys
  if (!screens.quiz.classList.contains('active')) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    stopQuiz();
    return;
  }

  if (state.mode === 'mc' && !state.mcAnswered) {
    const k = e.key.toUpperCase();
    if (['A', 'B', 'C', 'D'].includes(k)) {
      const btn = $('mc-options').querySelector(`.mc-option[data-label="${k}"]`);
      if (btn && !btn.disabled) {
        e.preventDefault();
        btn.click();
        return;
      }
    }
  }

  if (state.mode === 'mc' && state.mcAnswered && (e.key === ' ' || e.key === 'Enter')) {
    e.preventDefault();
    mcNext();
    return;
  }

  if (state.mode === 'recall' && !state.revealed && (e.key === ' ' || e.key === 'Enter')) {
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
  else if (target === 'notes') showScreen('notes');
  else showScreen('setup');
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
$('history-new-quiz-btn').addEventListener('click', () => showScreen('setup'));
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
    if (e.mode === 'mc') {
      countsHtml = `<span class="pill-mini good">✓ ${counts.correct || 0}</span> ` +
                   `<span class="pill-mini again">✗ ${counts.incorrect || 0}</span>`;
    } else {
      const order = ['again', 'hard', 'good', 'easy'];
      countsHtml = order
        .filter((k) => counts[k])
        .map((k) => `<span class="pill-mini ${k}">${counts[k]} ${k}</span>`)
        .join(' ');
    }
    const modeLabel = e.sessionType === 'cluster'
      ? 'Notes-to-Quiz'
      : (e.mode === 'mc' ? 'Multiple Choice' : (e.mode === 'tutor' ? 'Socratic Tutor' : 'Recall'));

    li.innerHTML = `
      <div class="history-row-main">
        <div class="history-row-score">${e.score ?? 0}%</div>
        <div>
          <div class="history-row-title">
            <strong>${escapeHtml(e.deck)}</strong>
            <span class="pill-mini">${escapeHtml(modeLabel)}</span>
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
  const modeLabel = entry.sessionType === 'cluster'
    ? 'Notes-to-Quiz'
    : (entry.mode === 'mc' ? 'Multiple Choice' : (entry.mode === 'tutor' ? 'Socratic Tutor' : 'Recall'));
  $('history-score-detail').innerHTML =
    `<strong>${escapeHtml(entry.deck)}</strong> &middot; ${escapeHtml(modeLabel)} &middot; ${escapeHtml(when)}<br>` +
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

  $('history-retake-btn').classList.remove('hidden');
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

  if (entry.sessionType === 'cluster') {
    $('session-goal').value = entry.goal || '';
    $('session-notes').value = entry.notes || '';
    updateNotesWordCount();
    showScreen('notes');
    if (entry.goal || entry.notes) await startNotesQuiz();
    return;
  }

  if (!state.decks.length) await loadDecks();

  state.sessionType = 'daily';
  const dailyRadio = document.querySelector('input[name="session-type"][value="daily"]');
  if (dailyRadio) dailyRadio.checked = true;
  $('daily-options').classList.remove('hidden');
  $('cluster-options').classList.add('hidden');
  $('tutor-options').classList.add('hidden');

  state.mode = entry.mode === 'mc' ? 'mc' : 'recall';
  const modeRadio = document.querySelector(`input[name="quiz-mode"][value="${state.mode}"]`);
  if (modeRadio) modeRadio.checked = true;

  if (entry.deck && (entry.deck === 'All' || state.decks.includes(entry.deck))) {
    selectDeck(entry.deck);
  }
  const targetCount = entry.requested || entry.answered || 10;
  slider.value = String(Math.max(1, Math.min(20, targetCount)));
  out.textContent = slider.value;
  state.count = parseInt(slider.value, 10);

  showScreen('setup');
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
};

// --- Boot --------------------------------------------------------------

(async function init() {
  updateNotesWordCount();
  const ok = await refreshHealth();
  if (ok) {
    await loadDecks();
  } else {
    $('deck-list').innerHTML = '<div class="deck-skeleton muted small">Anki unreachable. Start Anki with AnkiConnect and click refresh.</div>';
    $('start-btn').disabled = true;
  }
  await refreshDashboard();
})();
