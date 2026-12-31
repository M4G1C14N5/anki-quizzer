// Socratic Tutor frontend logic (vanilla JS, talks to /api/tutor/* proxy).
// Preserves the tutor API contract and never writes to Anki until explicit confirmation.

(function () {
  const $ = (id) => document.getElementById(id);
  const STORAGE_KEY = 'ankiQuizzer.activeTutor';
  const STALLED_THRESHOLD_MS = 90_000;
  const LEVEL_LABELS = [
    'Unaware',
    'Heard of it',
    'Can follow along',
    'Can do with help',
    'Independent',
    'Mastery',
  ];
  const EASE_OPTIONS = [
    { value: 1, label: '1 - Again', cls: 'again' },
    { value: 2, label: '2 - Hard', cls: 'hard' },
    { value: 3, label: '3 - Good', cls: 'good' },
    { value: 4, label: '4 - Easy', cls: 'easy' },
  ];

  const tutor = {
    configured: false,
    mcPublicUrl: '',
    previewCardCount: 0,
    savedSkills: [],

    // Active session
    taskId: null,
    deck: '',
    deckName: '',
    tag: null,
    target: 4,
    harness: 'claude',
    sessionState: null,
    cursor: 0,
    messages: [],
    seenSeqs: new Set(),
    skills: [],
    result: null,
    cardsById: {},
    earlyCards: [],
    applied: null,

    // Runtime UI state
    pollGen: 0,
    pollAbort: null,
    tickTimer: null,
    startedWatchingAt: null,
    waitingForReplySince: null,
    lastIdleMs: null,
    sending: false,
    pendingClientId: null,
    pendingDraftText: null,
    resultRenderedForTask: null,
  };

  function bridge() {
    return window.AnkiQuizzer;
  }

  function escapeHtml(s) {
    return bridge().escapeHtml(s);
  }

  function harnessDisplayName(h) {
    return h === 'agy' ? 'Agy' : 'Claude';
  }

  // --- Safe Markdown renderer (escapes HTML first) ----------------------

  function renderInlineMarkdown(escaped) {
    let out = escaped;
    out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    return out;
  }

  function renderMarkdown(rawText) {
    const text = String(rawText || '').replace(/\r\n/g, '\n');
    const codeBlocks = [];
    const placeholderText = text.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_m, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push({ lang: lang || '', code: code.replace(/\n$/, '') });
      return `\u0000CODEBLOCK_${idx}\u0000`;
    });

    const escaped = escapeHtml(placeholderText);
    const blocks = escaped.split(/\n{2,}/);
    const htmlParts = [];

    for (const block of blocks) {
      const trimmed = block.trim();
      if (!trimmed) continue;

      const cbMatch = /^\u0000CODEBLOCK_(\d+)\u0000$/.exec(trimmed);
      if (cbMatch) {
        const cb = codeBlocks[Number(cbMatch[1])];
        htmlParts.push(`<pre class="tutor-code"><code>${escapeHtml(cb.code)}</code></pre>`);
        continue;
      }

      const lines = trimmed.split('\n');
      if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
        const items = lines
          .map((l) => `<li>${renderInlineMarkdown(l.replace(/^\s*[-*]\s+/, ''))}</li>`)
          .join('');
        htmlParts.push(`<ul>${items}</ul>`);
        continue;
      }
      if (lines.every((l) => /^\s*\d+\.\s+/.test(l))) {
        const items = lines
          .map((l) => `<li>${renderInlineMarkdown(l.replace(/^\s*\d+\.\s+/, ''))}</li>`)
          .join('');
        htmlParts.push(`<ol>${items}</ol>`);
        continue;
      }

      const para = renderInlineMarkdown(trimmed)
        .replace(/\n/g, '<br>')
        .replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx) => {
          const cb = codeBlocks[Number(idx)];
          return `</p><pre class="tutor-code"><code>${escapeHtml(cb.code)}</code></pre><p>`;
        });
      htmlParts.push(`<p>${para}</p>`);
    }

    return htmlParts.join('') || '<p></p>';
  }

  // --- Formatting helpers -----------------------------------------------

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function formatTime(iso) {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function blockBar(level, max = 5, width = 10) {
    const clamped = Math.max(0, Math.min(max, Number(level) || 0));
    const filled = Math.round((clamped / max) * width);
    return '\u2588'.repeat(filled) + '\u2591'.repeat(width - filled);
  }

  function renderStarsHtml(level) {
    const lvl = Math.max(0, Math.min(5, Number(level) || 0));
    const filled = '★'.repeat(lvl);
    const empty = '☆'.repeat(5 - lvl);
    return `<span class="skill-stars" aria-label="${lvl} out of 5 stars"><span class="star-filled">${filled}</span><span class="star-empty">${empty}</span></span>`;
  }

  function computeOverallPct(skills) {
    if (!skills || !skills.length) return null;
    const sum = skills.reduce((acc, s) => acc + Math.max(0, Math.min(5, Number(s.level) || 0)), 0);
    return Math.round((sum / (skills.length * 5)) * 100);
  }

  function computeSessionDeltaPct(skills) {
    if (!skills || !skills.length) return null;
    const hasAnyBefore = skills.some((s) => s.before != null);
    if (!hasAnyBefore) return null;
    const beforeSum = skills.reduce((acc, s) => {
      const b = s.before != null ? Number(s.before) : Number(s.level);
      return acc + Math.max(0, Math.min(5, b || 0));
    }, 0);
    const afterSum = skills.reduce((acc, s) => acc + Math.max(0, Math.min(5, Number(s.level) || 0)), 0);
    const beforePct = Math.round((beforeSum / (skills.length * 5)) * 100);
    const afterPct = Math.round((afterSum / (skills.length * 5)) * 100);
    return afterPct - beforePct;
  }

  function makeClientId() {
    const rand = Math.random().toString(36).slice(2, 10);
    return `stu_${Date.now().toString(36)}_${rand}`;
  }

  function saveActiveToStorage() {
    if (!tutor.taskId) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        taskId: tutor.taskId,
        deck: tutor.deck,
        deckName: tutor.deckName,
        tag: tutor.tag,
        target: tutor.target,
        harness: tutor.harness,
        startedAt: tutor.startedWatchingAt || Date.now(),
      }));
    } catch {
      // ignore storage errors
    }
  }

  function loadActiveFromStorage() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.taskId ? parsed : null;
    } catch {
      return null;
    }
  }

  function clearActiveStorage() {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }

  // --- Setup screen: config, decks, tags, preview -----------------------

  async function loadTutorConfig() {
    try {
      const cfg = await bridge().api('/api/tutor/config');
      tutor.configured = Boolean(cfg.configured);
      if (cfg.mcPublicUrl) tutor.mcPublicUrl = cfg.mcPublicUrl;
    } catch {
      tutor.configured = false;
    }
    $('tutor-unconfigured').classList.toggle('hidden', tutor.configured);
    updateStartButtonState();
    updateMcLinks();
  }

  function updateMcLinks() {
    const url = tutor.mcPublicUrl || '';
    for (const id of ['tutor-stalled-mc-link', 'tutor-error-mc-link', 'tutor-approval-mc-link']) {
      const el = $(id);
      if (!el) continue;
      if (url) {
        el.href = url;
        el.classList.remove('hidden');
      } else {
        el.removeAttribute('href');
        el.classList.add('hidden');
      }
    }
  }

  function refreshRejoinBanner() {
    const saved = loadActiveFromStorage();
    const banner = $('tutor-rejoin-banner');
    if (!saved || !saved.taskId) {
      banner.classList.add('hidden');
      return;
    }
    const label = saved.deck ? `${saved.deck} (task ${saved.taskId.slice(0, 8)})` : `Task ${saved.taskId.slice(0, 8)}`;
    $('tutor-rejoin-label').textContent = label;
    banner.classList.remove('hidden');
  }

  function syncTutorDecks(decks, preferredDeck) {
    const sel = $('tutor-deck-select');
    const prev = preferredDeck || sel.value;
    sel.innerHTML = '';

    if (!decks || !decks.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No decks available';
      sel.appendChild(opt);
      sel.disabled = true;
      $('tutor-tag-select').disabled = true;
      tutor.previewCardCount = 0;
      $('tutor-preview-line').textContent = '';
      updateStartButtonState();
      return;
    }

    for (const d of decks) {
      const o = document.createElement('option');
      o.value = d;
      o.textContent = d;
      sel.appendChild(o);
    }
    const allOpt = document.createElement('option');
    allOpt.value = 'All';
    allOpt.textContent = 'All decks (filter by tag)';
    sel.appendChild(allOpt);

    if (prev && (decks.includes(prev) || prev === 'All')) {
      sel.value = prev;
    } else {
      sel.value = decks[0];
    }
    sel.disabled = false;
    loadTutorTagsAndPreview();
  }

  async function loadTutorTagsAndPreview() {
    const deck = $('tutor-deck-select').value;
    const tagSel = $('tutor-tag-select');
    const prevTag = tagSel.value;

    tagSel.disabled = true;
    tagSel.innerHTML = '<option value="">Loading tags...</option>';

    try {
      const qs = new URLSearchParams({ deck: deck || 'All' }).toString();
      const { tags } = await bridge().api(`/api/tags?${qs}`);
      tagSel.innerHTML = '';
      const anyOpt = document.createElement('option');
      anyOpt.value = '';
      anyOpt.textContent = deck === 'All' ? 'Pick a tag...' : `All tags in ${deck}`;
      tagSel.appendChild(anyOpt);

      for (const t of (tags || [])) {
        const o = document.createElement('option');
        o.value = t;
        o.textContent = `#${t}`;
        tagSel.appendChild(o);
      }
      if (prevTag && (tags || []).includes(prevTag)) {
        tagSel.value = prevTag;
      }
      tagSel.disabled = false;
    } catch {
      tagSel.innerHTML = '<option value="">Could not load tags</option>';
      tagSel.disabled = false;
    }

    await loadTutorPreview();
  }

  async function loadTutorPreview() {
    const deck = $('tutor-deck-select').value;
    const tag = $('tutor-tag-select').value;
    const previewEl = $('tutor-preview-line');
    $('tutor-start-error').classList.add('hidden');

    if ((!deck || deck === 'All') && !tag) {
      tutor.previewCardCount = 0;
      tutor.savedSkills = [];
      previewEl.textContent = 'Select a specific deck on the left or pick a tag to preview matching cards.';
      updateStartButtonState();
      return;
    }

    previewEl.textContent = 'Checking cards...';
    try {
      const qs = new URLSearchParams({ deck: deck || 'All', tag: tag || '' }).toString();
      const data = await bridge().api(`/api/tutor/preview?${qs}`);
      tutor.previewCardCount = data.cardCount || 0;
      tutor.savedSkills = Array.isArray(data.savedSkills) ? data.savedSkills : [];
      if (tutor.previewCardCount === 0) {
        previewEl.textContent = 'No cards match this deck/tag selection.';
      } else {
        const capped = tutor.previewCardCount > data.maxCards
          ? ` (${data.maxCards} sampled for session)`
          : '';
        const skillsNote = tutor.savedSkills.length
          ? ` · ${tutor.savedSkills.length} saved skill level${tutor.savedSkills.length === 1 ? '' : 's'} will carry over`
          : '';
        previewEl.textContent = `${tutor.previewCardCount} card${tutor.previewCardCount === 1 ? '' : 's'} matched${capped}${skillsNote}.`;
      }
    } catch (e) {
      tutor.previewCardCount = 0;
      previewEl.textContent = `Could not check cards: ${e.message}`;
    }
    updateStartButtonState();
  }

  function updateStartButtonState() {
    const btn = $('start-tutor-btn');
    if (!btn) return;
    btn.disabled = !tutor.configured || tutor.previewCardCount <= 0;
  }

  // --- Starting & rejoining a session -----------------------------------

  function resetActiveSessionState() {
    stopPolling();
    stopTicker();
    tutor.taskId = null;
    tutor.deck = '';
    tutor.deckName = '';
    tutor.tag = null;
    tutor.target = 4;
    tutor.harness = 'claude';
    tutor.sessionState = null;
    tutor.cursor = 0;
    tutor.messages = [];
    tutor.seenSeqs = new Set();
    tutor.skills = [];
    tutor.result = null;
    tutor.cardsById = {};
    tutor.applied = null;
    tutor.startedWatchingAt = Date.now();
    tutor.waitingForReplySince = null;
    tutor.lastIdleMs = null;
    tutor.sending = false;
    tutor.pendingClientId = null;
    tutor.pendingDraftText = null;
    tutor.resultRenderedForTask = null;

    $('tutor-poll-error').classList.add('hidden');
    $('tutor-stalled-banner').classList.add('hidden');
    $('tutor-error-banner').classList.add('hidden');
    $('tutor-active-workspace').classList.remove('hidden');
    $('tutor-mobile-bar').classList.remove('hidden');
    $('tutor-startup-panel').classList.remove('hidden');
    $('tutor-chat-panel').classList.add('hidden');
    $('tutor-result-panel').classList.add('hidden');
    $('tutor-send-error').classList.add('hidden');
    $('tutor-answer-input').value = '';
    $('tutor-history-list').innerHTML = '';
    $('tutor-history-details').classList.add('hidden');
    $('tutor-history-details').open = false;
    $('tutor-desktop-history-count').textContent = '0';
    $('tutor-desktop-history-list').innerHTML = '<div class="muted small">Earlier turns will appear here as the dialogue progresses.</div>';
  }

  async function startTutorSession() {
    const deck = $('tutor-deck-select').value;
    const tag = $('tutor-tag-select').value;
    const targetRadio = document.querySelector('input[name="tutor-target"]:checked');
    const harnessRadio = document.querySelector('input[name="tutor-harness"]:checked');
    const target = targetRadio ? parseInt(targetRadio.value, 10) : 4;
    const harness = harnessRadio ? harnessRadio.value : 'claude';

    const errBox = $('tutor-start-error');
    errBox.classList.add('hidden');

    const btn = $('start-tutor-btn');
    btn.disabled = true;
    btn.textContent = 'Starting session...';

    try {
      const res = await fetch('/api/tutor/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deck, tag, target, harness }),
      });
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));

      if (res.status === 409 && data.taskId) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          taskId: data.taskId,
          deck: deck || 'Active session',
          deckName: deck || 'All',
          tag: tag || null,
          target,
          harness,
          startedAt: Date.now(),
        }));
        refreshRejoinBanner();
        bridge().refreshDashboard();
        errBox.textContent = `${data.error || 'A tutoring session is already open.'} Click "Rejoin session" above to continue it.`;
        errBox.classList.remove('hidden');
        return;
      }

      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      openTutorSession({
        taskId: data.taskId,
        deck: data.deck,
        deckName: data.deckName,
        tag: data.tag,
        target: data.target || target,
        harness: data.harness || harness,
        initialState: data.state || 'queued',
      });
    } catch (e) {
      errBox.textContent = e.message || 'Failed to start tutoring session.';
      errBox.classList.remove('hidden');
    } finally {
      btn.textContent = 'Launch Socratic Tutor →';
      updateStartButtonState();
    }
  }

  function openTutorSession({ taskId, deck, deckName, tag, target, harness, initialState = 'starting', startedAt = null }) {
    resetActiveSessionState();
    tutor.taskId = taskId;
    tutor.deck = deck || 'Tutoring session';
    tutor.deckName = deckName || 'All';
    tutor.tag = tag || null;
    tutor.target = target || 4;
    tutor.harness = harness || 'claude';
    tutor.sessionState = initialState;
    tutor.startedWatchingAt = startedAt && Number.isFinite(Number(startedAt)) ? Number(startedAt) : Date.now();

    saveActiveToStorage();
    bridge().showScreen('tutor');
    renderSessionHeader();
    renderSkillMap();
    renderStateView();
    startTicker();
    startPolling();
  }

  // --- Polling loop (long-poll with clean cancellation) -----------------

  function stopPolling() {
    tutor.pollGen++;
    if (tutor.pollAbort) {
      try { tutor.pollAbort.abort(); } catch { /* ignore */ }
      tutor.pollAbort = null;
    }
  }

  function startPolling() {
    stopPolling();
    const gen = tutor.pollGen;
    pollLoop(gen, true);
  }

  async function pollLoop(gen, isInitial) {
    let backoffMs = 2500;
    let first = isInitial;

    while (gen === tutor.pollGen && tutor.taskId) {
      const waitSec = first ? 0 : 20;
      first = false;

      const controller = new AbortController();
      tutor.pollAbort = controller;

      try {
        const qs = new URLSearchParams({
          after: String(tutor.cursor),
          wait: String(waitSec),
        }).toString();
        const res = await fetch(`/api/tutor/${encodeURIComponent(tutor.taskId)}/messages?${qs}`, {
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        const text = await res.text();
        let data;
        try { data = JSON.parse(text); } catch { data = { error: `HTTP ${res.status}` }; }

        if (gen !== tutor.pollGen) return;

        if (!res.ok) {
          if (res.status === 404) {
            clearActiveStorage();
            tutor.sessionState = 'failed';
            showErrorBanner('Session not found', data.error || 'This tutoring session no longer exists in Mission Control.');
            renderSessionHeader();
            return;
          }
          throw new Error(data.error || `HTTP ${res.status}`);
        }

        backoffMs = 2500;
        $('tutor-poll-error').classList.add('hidden');
        ingestPollResponse(data);

        if (['completed', 'failed', 'stopped', 'blocked', 'interrupted'].includes(tutor.sessionState)) {
          return;
        }
      } catch (e) {
        if (gen !== tutor.pollGen) return;
        if (e && e.name === 'AbortError') return;

        const pollErr = $('tutor-poll-error');
        pollErr.textContent = `Connection issue while polling (${e.message}). Retrying...`;
        pollErr.classList.remove('hidden');

        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(10_000, backoffMs + 2000);
      }
    }
  }

  function ingestPollResponse(data) {
    if (data.mcPublicUrl) {
      tutor.mcPublicUrl = data.mcPublicUrl;
      updateMcLinks();
    }

    if (data.meta) {
      if (data.meta.deck) tutor.deck = data.meta.deck;
      if (data.meta.deckName) tutor.deckName = data.meta.deckName;
      if (data.meta.tag !== undefined) tutor.tag = data.meta.tag;
      if (data.meta.target) tutor.target = data.meta.target;
      if (data.meta.harness) tutor.harness = data.meta.harness;
      if (data.meta.applied) tutor.applied = data.meta.applied;
      if (data.meta.startedAt) {
        const parsedStart = Date.parse(data.meta.startedAt);
        if (Number.isFinite(parsedStart)) tutor.startedWatchingAt = parsedStart;
      }
    } else if (data.session && data.session.title && tutor.deck === 'Tutoring session') {
      tutor.deck = data.session.title.replace(/^Tutoring session:\s*/i, '');
    }

    if (data.cardsById && typeof data.cardsById === 'object') {
      tutor.cardsById = { ...tutor.cardsById, ...data.cardsById };
    }
    tutor.earlyCards = data.earlyCards || [];

    let gotTutorActivity = false;
    const incoming = Array.isArray(data.messages) ? data.messages : [];
    for (const m of incoming) {
      if (!m || tutor.seenSeqs.has(m.seq)) continue;
      tutor.seenSeqs.add(m.seq);
      tutor.messages.push(m);

      if (m.role === 'tutor') gotTutorActivity = true;

      if (m.kind === 'map' && m.data && Array.isArray(m.data.skills)) {
        updateSkills(m.data.skills);
      } else if (m.kind === 'result' && m.data) {
        tutor.result = m.data;
        if (Array.isArray(m.data.skills)) {
          updateSkills(m.data.skills, { merge: true });
        }
      }
    }

    if (typeof data.cursor === 'number' && data.cursor > tutor.cursor) {
      tutor.cursor = data.cursor;
    }
    if (typeof data.idleMs === 'number') {
      tutor.lastIdleMs = data.idleMs;
    }
    if (data.result) {
      tutor.result = data.result;
      if (Array.isArray(data.result.skills)) {
        updateSkills(data.result.skills, { merge: true });
      }
    }

    const prevState = tutor.sessionState;
    if (data.session && data.session.state) {
      tutor.sessionState = data.session.state;
    }

    const chatMsgs = tutor.messages.filter((m) => m.kind === 'message');
    const lastChat = chatMsgs.length ? chatMsgs[chatMsgs.length - 1] : null;
    if (lastChat && lastChat.role === 'student' && tutor.sessionState === 'live') {
      if (!tutor.waitingForReplySince) {
        const atMs = lastChat.at ? Date.parse(lastChat.at) : Date.now();
        tutor.waitingForReplySince = Number.isFinite(atMs) ? atMs : Date.now();
      }
    } else if (gotTutorActivity || (lastChat && lastChat.role === 'tutor') || tutor.sessionState !== 'live') {
      tutor.waitingForReplySince = null;
    }

    if (gotTutorActivity || (prevState !== tutor.sessionState && tutor.sessionState === 'live')) {
      $('tutor-stalled-banner').classList.add('hidden');
    }

    saveActiveToStorage();
    renderSessionHeader();
    renderSkillMap();
    renderStateView();
  }

  // A map message carries the whole map, so it replaces it. A result lists only changed
  // skills, so merge to keep the full final skill map intact.
  function updateSkills(incomingSkills, { merge = false } = {}) {
    const prevByName = new Map(tutor.skills.map((s) => [s.name, s]));
    const updated = incomingSkills.map((s) => {
      const prev = prevByName.get(s.name);
      const prevBefore = s.before != null
        ? Number(s.before)
        : (prev && prev.before != null ? prev.before : (prev ? prev.level : null));
      return {
        name: s.name,
        level: Number(s.level) || 0,
        before: prevBefore,
        note: s.note || (prev ? prev.note : null) || null,
      };
    });
    if (!merge) {
      tutor.skills = updated;
      return;
    }
    const byName = new Map(updated.map((s) => [s.name, s]));
    const kept = tutor.skills.map((s) => byName.get(s.name) || s);
    const known = new Set(tutor.skills.map((s) => s.name));
    tutor.skills = kept.concat(updated.filter((s) => !known.has(s.name)));
  }

  // --- Ticker for elapsed time & stalled detection ----------------------

  function stopTicker() {
    if (tutor.tickTimer) {
      clearInterval(tutor.tickTimer);
      tutor.tickTimer = null;
    }
  }

  function startTicker() {
    stopTicker();
    tutor.tickTimer = setInterval(updateElapsedAndStalled, 1000);
    updateElapsedAndStalled();
  }

  function updateElapsedAndStalled() {
    if (!tutor.taskId) return;
    const now = Date.now();
    const elapsed = now - (tutor.startedWatchingAt || now);

    const bigTimer = $('tutor-elapsed-big');
    if (bigTimer) bigTimer.textContent = `${formatDuration(elapsed)} elapsed`;

    if (['waiting_approval', 'queued', 'starting'].includes(tutor.sessionState)) {
      $('tutor-startup-elapsed').textContent = `${formatDuration(elapsed)} elapsed`;

      if (tutor.sessionState !== 'waiting_approval' && elapsed >= STALLED_THRESHOLD_MS) {
        showStalledBanner(
          'Startup is taking longer than usual',
          `Waiting ${formatDuration(elapsed)} for Socrates to start. Check Mission Control if the dispatcher or CLI stalled.`,
        );
      }
      return;
    }

    if (tutor.sessionState === 'live' && tutor.waitingForReplySince) {
      const waitMs = now - tutor.waitingForReplySince;
      $('tutor-thinking-text').textContent = `Socrates is thinking... (${formatDuration(waitMs)})`;
      if (waitMs >= STALLED_THRESHOLD_MS) {
        showStalledBanner(
          'Socrates is taking longer than usual',
          `No reply after ${formatDuration(waitMs)}. The agent may still be thinking or may have stalled.`,
        );
      }
    }
  }

  function showStalledBanner(title, desc) {
    $('tutor-stalled-title').textContent = title;
    $('tutor-stalled-desc').textContent = desc;
    $('tutor-stalled-banner').classList.remove('hidden');
  }

  function showErrorBanner(title, desc) {
    $('tutor-error-title').textContent = title;
    $('tutor-error-desc').textContent = desc;
    $('tutor-error-banner').classList.remove('hidden');
  }

  // --- Rendering: Header, State Views, Chat, Skill Map ------------------

  function getTutorTurnCount() {
    return tutor.messages.filter((m) => m.kind === 'message' && m.role === 'tutor').length;
  }

  function renderSessionHeader() {
    const isCompleted = tutor.sessionState === 'completed';
    const harnessName = harnessDisplayName(tutor.harness);
    const targetLabel = tutor.target === 5 ? 'Full Mastery' : 'Independent';
    const turns = getTutorTurnCount();

    bridge().setTutorHeader({
      activeStep: isCompleted ? 'review' : 'active',
      deck: tutor.deck || 'Tutoring Session',
      subtitle: `Target Level ${tutor.target}: ${targetLabel} / ${harnessName} AI Tutor`,
      showContext: !isCompleted,
    });

    $('tutor-harness-label').textContent = harnessName;
    $('tutor-target-title').textContent = `Level ${tutor.target} (${targetLabel})`;
    $('tutor-target-desc').textContent = tutor.target === 5
      ? 'Handle edge cases, adversarial checks, and teach it'
      : 'Solve and explain concepts without hints';

    $('tutor-mobile-title').textContent = tutor.deck || 'Tutoring session';
    $('tutor-mobile-target').textContent = `Target ${tutor.target}/5`;
    $('tutor-mobile-harness').textContent = harnessName;
    $('tutor-mobile-turn').textContent = turns > 0 ? `Turn ${turns}` : 'Starting';

    const dot = $('tutor-state-dot');
    const text = $('tutor-state-text');
    const pill = $('tutor-state-pill');
    const turnMeta = $('tutor-turn-meta');

    const chatMsgs = tutor.messages.filter((m) => m.kind === 'message');
    const lastChat = chatMsgs.length ? chatMsgs[chatMsgs.length - 1] : null;
    const waitingReply = tutor.sessionState === 'live' && lastChat && lastChat.role === 'student';

    const stateMeta = {
      waiting_approval: { label: 'Needs approval', cls: 'warn', dotCls: 'dot warn' },
      queued: { label: 'Queued', cls: 'info', dotCls: 'dot pulse' },
      starting: { label: 'Starting', cls: 'info', dotCls: 'dot pulse' },
      live: waitingReply
        ? { label: 'Thinking...', cls: 'info', dotCls: 'dot pulse' }
        : { label: 'Your turn', cls: 'ok', dotCls: 'dot ok' },
      completed: { label: 'Completed', cls: 'ok', dotCls: 'dot ok' },
      interrupted: { label: 'Interrupted', cls: 'bad', dotCls: 'dot bad' },
      failed: { label: 'Failed', cls: 'bad', dotCls: 'dot bad' },
      stopped: { label: 'Stopped', cls: 'bad', dotCls: 'dot bad' },
      blocked: { label: 'Blocked', cls: 'bad', dotCls: 'dot bad' },
    }[tutor.sessionState] || { label: 'Connecting', cls: 'info', dotCls: 'dot pulse' };

    dot.className = stateMeta.dotCls;
    text.textContent = stateMeta.label;
    pill.className = `tutor-state-pill ${stateMeta.cls}`;
    if (turnMeta) {
      turnMeta.textContent = turns > 0
        ? `Turn ${turns} · ${stateMeta.label}`
        : `${stateMeta.label}...`;
    }
  }

  function renderStateView() {
    const st = tutor.sessionState;
    const activeWorkspace = $('tutor-active-workspace');
    const mobileBar = $('tutor-mobile-bar');
    const startupPanel = $('tutor-startup-panel');
    const chatPanel = $('tutor-chat-panel');
    const resultPanel = $('tutor-result-panel');
    const errorBanner = $('tutor-error-banner');

    // Completed view -> Review & Sync screen
    if (st === 'completed') {
      activeWorkspace.classList.add('hidden');
      mobileBar.classList.add('hidden');
      errorBanner.classList.add('hidden');
      $('tutor-stalled-banner').classList.add('hidden');
      resultPanel.classList.remove('hidden');
      renderCompletionPanel();
      return;
    }

    activeWorkspace.classList.remove('hidden');
    mobileBar.classList.remove('hidden');
    resultPanel.classList.add('hidden');

    // Halted / error states
    if (['interrupted', 'failed', 'stopped', 'blocked'].includes(st)) {
      $('tutor-stalled-banner').classList.add('hidden');
      const copy = {
        interrupted: {
          title: 'Tutor run interrupted',
          desc: 'The Socrates process ended before completing the session. Restart the task in Mission Control, then click "Check again" to resume.',
        },
        failed: {
          title: 'Tutor task failed',
          desc: 'The Mission Control task failed. Inspect the logs in Mission Control or start a new session.',
        },
        stopped: {
          title: 'Tutor session stopped',
          desc: 'This session was stopped from Mission Control.',
        },
        blocked: {
          title: 'Tutor session blocked',
          desc: 'Socrates reported a blocker. Check Mission Control for details.',
        },
      }[st];
      showErrorBanner(copy.title, copy.desc);

      const hasTutorMsg = tutor.messages.some((m) => m.role === 'tutor' && m.kind === 'message');
      startupPanel.classList.toggle('hidden', hasTutorMsg);
      if (!hasTutorMsg) {
        $('tutor-startup-spinner').classList.add('hidden');
        $('tutor-startup-heading').textContent = copy.title;
        $('tutor-startup-desc').textContent = copy.desc;
      }
      chatPanel.classList.toggle('hidden', !hasTutorMsg);
      if (hasTutorMsg) renderChatView(true);
      return;
    }

    errorBanner.classList.add('hidden');

    const hasTutorMsg = tutor.messages.some((m) => m.role === 'tutor' && m.kind === 'message');
    if (['waiting_approval', 'queued', 'starting'].includes(st) || !hasTutorMsg) {
      startupPanel.classList.remove('hidden');
      chatPanel.classList.add('hidden');
      $('tutor-startup-spinner').classList.remove('hidden');
      $('tutor-startup-task-id').textContent = tutor.taskId ? `Task ${tutor.taskId.slice(0, 8)}` : '';

      if (st === 'waiting_approval') {
        $('tutor-startup-heading').textContent = 'Waiting for approval in Mission Control';
        $('tutor-startup-desc').textContent = 'Agy sessions require approval in #alerts or Mission Control before Socrates starts.';
        $('tutor-approval-actions').classList.remove('hidden');
      } else if (st === 'queued') {
        $('tutor-startup-heading').textContent = 'Session queued...';
        $('tutor-startup-desc').textContent = 'Task created for Socrates. Waiting for the dispatcher to pick it up.';
        $('tutor-approval-actions').classList.add('hidden');
      } else {
        $('tutor-startup-heading').textContent = 'Starting tutor...';
        $('tutor-startup-desc').textContent = 'Launching the Socrates CLI and loading your deck. This usually takes 15 to 45 seconds.';
        $('tutor-approval-actions').classList.add('hidden');
      }
      return;
    }

    startupPanel.classList.add('hidden');
    chatPanel.classList.remove('hidden');
    renderChatView(false);
  }

  function renderChatView(readOnly) {
    const chatMsgs = tutor.messages.filter((m) => m.kind === 'message');
    let lastTutorIdx = -1;
    for (let i = chatMsgs.length - 1; i >= 0; i--) {
      if (chatMsgs[i].role === 'tutor') {
        lastTutorIdx = i;
        break;
      }
    }

    const currentTutorMsg = lastTutorIdx >= 0 ? chatMsgs[lastTutorIdx] : null;
    if (currentTutorMsg) {
      $('tutor-current-question').innerHTML = renderMarkdown(currentTutorMsg.text);
      $('tutor-question-time').textContent = formatTime(currentTutorMsg.at);
    }

    // Previous turns (everything strictly before the latest tutor message)
    const historyMsgs = lastTutorIdx > 0 ? chatMsgs.slice(0, lastTutorIdx) : [];

    // Mobile collapsible history
    const detailsEl = $('tutor-history-details');
    const historyList = $('tutor-history-list');
    if (historyMsgs.length) {
      detailsEl.classList.remove('hidden');
      $('tutor-history-summary').textContent = `Previous turns (${historyMsgs.length})`;
      historyList.innerHTML = historyMsgs.map((m) => {
        const isTutor = m.role === 'tutor';
        const body = isTutor ? renderMarkdown(m.text) : `<p>${escapeHtml(m.text).replace(/\n/g, '<br>')}</p>`;
        return `
          <div class="tutor-history-item ${isTutor ? 'is-tutor' : 'is-student'}">
            <div class="tutor-msg-head">
              <span class="tutor-role-label ${isTutor ? '' : 'student'}">${isTutor ? 'Socrates' : 'You'}</span>
              <span class="muted small">${escapeHtml(formatTime(m.at))}</span>
            </div>
            <div class="tutor-markdown">${body}</div>
          </div>`;
      }).join('');
    } else {
      detailsEl.classList.add('hidden');
      historyList.innerHTML = '';
    }

    // Desktop left-column Previous Turns panel (newest first)
    const desktopCount = $('tutor-desktop-history-count');
    const desktopList = $('tutor-desktop-history-list');
    desktopCount.textContent = String(historyMsgs.length);
    if (historyMsgs.length) {
      desktopList.innerHTML = historyMsgs.slice().reverse().map((m) => {
        const isTutor = m.role === 'tutor';
        const snippet = String(m.text || '').replace(/```[\s\S]*?```/g, '[code]').replace(/\s+/g, ' ').trim();
        const body = isTutor ? renderMarkdown(m.text) : `<p>${escapeHtml(m.text).replace(/\n/g, '<br>')}</p>`;
        return `
          <details class="prev-turn-card">
            <summary>
              <div class="prev-turn-head">
                <span class="prev-turn-role ${isTutor ? '' : 'student'}">${isTutor ? 'Socrates' : 'You'}</span>
                <span class="muted small">${escapeHtml(formatTime(m.at))}</span>
              </div>
              <div class="prev-turn-snippet">${escapeHtml(snippet)}</div>
            </summary>
            <div class="prev-turn-full tutor-markdown">${body}</div>
          </details>`;
      }).join('');
    } else {
      desktopList.innerHTML = '<div class="muted small">Earlier turns will appear here as the dialogue progresses.</div>';
    }

    // Pending student reply while Socrates thinks
    const trailingStudent = lastTutorIdx >= 0 ? chatMsgs.slice(lastTutorIdx + 1).filter((m) => m.role === 'student') : [];
    const pendingWrap = $('tutor-pending-reply');
    if (trailingStudent.length && !readOnly) {
      const latestStudent = trailingStudent[trailingStudent.length - 1];
      $('tutor-student-last-text').textContent = latestStudent.text;
      $('tutor-student-time').textContent = formatTime(latestStudent.at);
      pendingWrap.classList.remove('hidden');
    } else {
      pendingWrap.classList.add('hidden');
    }

    // Input controls
    const inputArea = $('tutor-input-area');
    inputArea.classList.toggle('hidden', readOnly);
    const disabled = readOnly || tutor.sending;
    $('tutor-answer-input').disabled = disabled;
    $('tutor-send-btn').disabled = disabled;
    for (const b of document.querySelectorAll('[data-tutor-cmd]')) {
      b.disabled = disabled;
    }
  }

  function findActiveFocusSkill(skills) {
    if (!skills || !skills.length) return null;
    // Prefer an in-progress skill (level 1..target-1), else first skill below target
    const inProgress = skills.find((s) => s.level > 0 && s.level < tutor.target);
    if (inProgress) return inProgress;
    return skills.find((s) => s.level < tutor.target) || null;
  }

  function renderSkillMap() {
    const list = $('skill-map-list');
    const emptyEl = $('skill-map-empty');
    const overallEl = $('skill-map-overall');
    const ringFg = $('skill-ring-fg');
    const mobileRing = $('tutor-mobile-ring');
    const mobilePct = $('tutor-mobile-pct');
    const focusBadge = $('tutor-focus-badge');
    const asciiWrap = $('skill-map-ascii-wrap');
    const asciiPre = $('skill-map-ascii');
    const footerEl = $('skill-map-footer');

    if (!tutor.skills.length) {
      emptyEl.classList.remove('hidden');
      list.innerHTML = '';
      overallEl.textContent = '--';
      mobilePct.textContent = '--';
      bridge().setSvgRing(ringFg, 0, 314.16);
      bridge().setSvgRing(mobileRing, 0, 94.25);
      focusBadge.classList.add('hidden');
      asciiWrap.classList.add('hidden');
      return;
    }

    emptyEl.classList.add('hidden');
    const pct = computeOverallPct(tutor.skills);
    overallEl.textContent = `${pct}%`;
    mobilePct.textContent = `${pct}%`;
    bridge().setSvgRing(ringFg, pct, 314.16);
    bridge().setSvgRing(mobileRing, pct, 94.25);

    const focusSkill = findActiveFocusSkill(tutor.skills);
    if (focusSkill) {
      focusBadge.textContent = `Active Focus: ${focusSkill.name}`;
      focusBadge.classList.remove('hidden');
    } else {
      focusBadge.classList.add('hidden');
    }

    const metCount = tutor.skills.filter((s) => (Number(s.level) || 0) >= tutor.target).length;
    if (footerEl) {
      footerEl.textContent = `${metCount} of ${tutor.skills.length} skills at target · 0 unaware · 4 independent · 5 mastery`;
    }

    const miniCircumference = 87.96; // 2 * PI * 14
    list.innerHTML = tutor.skills.map((s) => {
      const lvl = Math.max(0, Math.min(5, Number(s.level) || 0));
      const metTarget = lvl >= tutor.target;
      const isFocus = focusSkill && focusSkill.name === s.name;
      const delta = s.before != null && s.before !== lvl ? lvl - s.before : 0;
      const deltaStr = delta > 0 ? ` (+${delta})` : (delta < 0 ? ` (${delta})` : '');
      const label = LEVEL_LABELS[lvl] || '';
      const cardCls = metTarget ? 'met' : (isFocus ? 'focus' : (lvl <= 1 ? 'low' : ''));
      const pillCls = metTarget ? 'met' : (isFocus ? 'focus' : '');
      const subText = metTarget
        ? `Level ${lvl}/5 (Target Met)`
        : (isFocus ? `Level ${lvl}/5 (Current Focus)` : `Level ${lvl}/5`);
      const dashOffset = (miniCircumference * (1 - lvl / 5)).toFixed(2);
      const noteHtml = s.note ? `<div class="skill-note">${escapeHtml(s.note)}</div>` : '';

      return `
        <li class="skill-card ${cardCls}">
          <svg viewBox="0 0 36 36" class="ring-svg skill-mini-ring" aria-hidden="true">
            <circle class="ring-track" cx="18" cy="18" r="14"></circle>
            <circle class="ring-fill" cx="18" cy="18" r="14" stroke-dasharray="${miniCircumference}" stroke-dashoffset="${dashOffset}"></circle>
          </svg>
          <div class="skill-card-body">
            <div class="skill-card-top">
              <span class="skill-name">${escapeHtml(s.name)}</span>
            </div>
            ${renderStarsHtml(lvl)}
            <div class="skill-card-bottom">
              <span class="skill-level-meta">${escapeHtml(subText)}</span>
              <span class="skill-pill ${pillCls}">${escapeHtml(`${label}${deltaStr}`)}</span>
            </div>
            ${noteHtml}
          </div>
        </li>`;
    }).join('');

    // Preserved monospace ASCII view
    const namePad = Math.min(28, Math.max(12, ...tutor.skills.map((s) => s.name.length)) + 2);
    const headerLine = `Topic: ${tutor.deck}   overall: ${blockBar(pct, 100, 10)} ${pct}%`;
    const divider = '-'.repeat(Math.max(54, headerLine.length));
    const rows = tutor.skills.map((s) => {
      const lvl = Math.max(0, Math.min(5, Number(s.level) || 0));
      const name = s.name.length > 26 ? `${s.name.slice(0, 25)}…` : s.name;
      const suffix = lvl >= tutor.target ? '  * target' : '';
      return `${name.padEnd(namePad)}[${blockBar(lvl, 5, 10)}]  ${lvl}/5${suffix}`;
    });
    asciiPre.textContent = [headerLine, divider, ...rows, divider].join('\n');
    asciiWrap.classList.remove('hidden');
  }

  // --- Sending answers & skill commands ---------------------------------

  async function sendStudentMessage(rawText, { fromDraft = false } = {}) {
    const text = String(rawText || '').trim();
    if (!text || !tutor.taskId || tutor.sending) return;

    const errEl = $('tutor-send-error');
    errEl.classList.add('hidden');

    let clientId;
    if (fromDraft && tutor.pendingClientId && tutor.pendingDraftText === text) {
      clientId = tutor.pendingClientId;
    } else {
      clientId = makeClientId();
      if (fromDraft) {
        tutor.pendingClientId = clientId;
        tutor.pendingDraftText = text;
      }
    }

    tutor.sending = true;
    $('tutor-send-btn').textContent = 'Sending...';
    renderChatView(false);

    try {
      const res = await fetch(`/api/tutor/${encodeURIComponent(tutor.taskId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, clientId }),
      });
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      if (fromDraft) {
        $('tutor-answer-input').value = '';
        tutor.pendingClientId = null;
        tutor.pendingDraftText = null;
      }

      if (data.message && !tutor.seenSeqs.has(data.message.seq)) {
        tutor.seenSeqs.add(data.message.seq);
        tutor.messages.push(data.message);
        if (data.message.seq > tutor.cursor) tutor.cursor = data.message.seq;
      }
      tutor.waitingForReplySince = Date.now();
      $('tutor-stalled-banner').classList.add('hidden');
      renderSessionHeader();
      renderChatView(false);
    } catch (e) {
      errEl.textContent = `Could not send message: ${e.message}. You can retry safely.`;
      errEl.classList.remove('hidden');
    } finally {
      tutor.sending = false;
      $('tutor-send-btn').textContent = 'Submit Answer [Ctrl+Enter] →';
      if (tutor.sessionState === 'live') {
        renderChatView(false);
        if (fromDraft) $('tutor-answer-input').focus();
      }
    }
  }

  // --- Completion & Review & Sync Screen (NO last unanswered question) --

  function renderFinalSkillMapPanel() {
    const pct = computeOverallPct(tutor.skills);
    const overallEl = $('review-skill-overall');
    const ringFg = $('review-skill-ring-fg');
    const deltaEl = $('review-skill-delta');
    const listEl = $('review-skill-list');

    if (pct == null) {
      overallEl.textContent = '--';
      bridge().setSvgRing(ringFg, 0, 314.16);
      deltaEl.classList.add('hidden');
      listEl.innerHTML = '<li class="muted small">No skill map data recorded for this session.</li>';
      return;
    }

    overallEl.textContent = `${pct}%`;
    bridge().setSvgRing(ringFg, pct, 314.16);

    const deltaPct = computeSessionDeltaPct(tutor.skills);
    if (deltaPct != null && deltaPct !== 0) {
      deltaEl.textContent = `${deltaPct > 0 ? '+' : ''}${deltaPct}% this session`;
      deltaEl.classList.remove('hidden');
    } else {
      deltaEl.classList.add('hidden');
    }

    listEl.innerHTML = tutor.skills.map((s) => {
      const lvl = Math.max(0, Math.min(5, Number(s.level) || 0));
      const metTarget = lvl >= tutor.target;
      const delta = s.before != null && s.before !== lvl ? lvl - s.before : 0;
      const deltaStr = delta > 0 ? ` (+${delta})` : (delta < 0 ? ` (${delta})` : '');
      const label = LEVEL_LABELS[lvl] || '';

      let statusLabel;
      let pillCls = '';
      if (metTarget) {
        statusLabel = `Target Met${deltaStr}`;
        pillCls = 'met';
      } else if (delta !== 0) {
        statusLabel = `In Progress${deltaStr}`;
        pillCls = 'focus';
      } else {
        statusLabel = 'Untouched';
      }

      const noteHtml = s.note ? `<div class="skill-note">&bull; ${escapeHtml(s.note)}</div>` : '';

      return `
        <li class="review-skill-item">
          <div class="review-skill-head">
            <span class="skill-name">${escapeHtml(s.name)}</span>
            <span class="skill-pill ${pillCls}">${escapeHtml(statusLabel)}</span>
          </div>
          <div class="review-skill-stars-row">
            ${renderStarsHtml(lvl)}
            <span class="skill-level-meta">${lvl}/5 ${escapeHtml(label)}</span>
          </div>
          ${noteHtml}
        </li>`;
    }).join('');
  }

  function renderCompletionPanel() {
    const result = tutor.result;
    renderFinalSkillMapPanel();

    if (!result) {
      $('tutor-outcome-badge').textContent = 'SESSION COMPLETE';
      $('tutor-result-meta').textContent = `${tutor.deck} · ${harnessDisplayName(tutor.harness)} Tutor`;
      $('tutor-result-metrics').innerHTML = '';
      $('tutor-result-summary-text').textContent = 'Session finished, but no structured result payload was found.';
      $('tutor-ratings-list').innerHTML = '';
      $('tutor-newcards-list').innerHTML = '';
      $('tutor-confirm-actions').classList.add('hidden');
      $('tutor-post-apply-actions').classList.remove('hidden');
      return;
    }

    if (tutor.resultRenderedForTask === tutor.taskId) {
      renderAppliedBannerState();
      return;
    }
    tutor.resultRenderedForTask = tutor.taskId;

    const isReached = result.outcome === 'target_reached';
    const banner = document.querySelector('.completion-banner');
    if (banner) banner.classList.toggle('ended-early', !isReached);

    const pct = computeOverallPct(tutor.skills);
    const pctText = pct != null ? ` (${pct}% overall mastery)` : '';
    const harnessName = harnessDisplayName(tutor.harness);

    $('tutor-outcome-badge').textContent = isReached
      ? '🎉 SESSION COMPLETE: TARGET MET!'
      : 'SESSION COMPLETE: WRAPPED UP';
    $('tutor-result-meta').textContent =
      `${tutor.deck} · ${harnessName} Tutor · Target Level ${tutor.target}${isReached ? ' Achieved' : ''}${pctText}`;

    const cards = Array.isArray(result.cards) ? result.cards : [];
    const newCards = Array.isArray(result.newCards) ? result.newCards : [];
    const elapsedMin = Math.max(1, Math.round((Date.now() - (tutor.startedWatchingAt || Date.now())) / 60000));
    const turns = getTutorTurnCount();

    $('tutor-result-metrics').innerHTML = `
      <span>⏱ ${elapsedMin} min elapsed</span>
      <span>&middot;</span>
      <span>${turns} conversation turn${turns === 1 ? '' : 's'}</span>
      <span>&middot;</span>
      <span>${cards.length} card${cards.length === 1 ? '' : 's'} reviewed</span>
      <span>&middot;</span>
      <span>${newCards.length} new card${newCards.length === 1 ? '' : 's'} drafted</span>`;

    // Show ONLY structured session summary (never show last unanswered Socrates question)
    $('tutor-result-summary-text').textContent = result.summary || 'Session completed.';

    // Suggested Anki card ratings
    $('tutor-ratings-count').textContent = String(cards.length);
    $('tutor-ratings-empty').classList.toggle('hidden', cards.length > 0);
    const ratingsList = $('tutor-ratings-list');
    ratingsList.innerHTML = '';

    for (const c of cards) {
      const info = tutor.cardsById[String(c.cardId)] || {};
      const early = Number(c.ease) > 1 && tutor.earlyCards.includes(Number(c.cardId));
      const li = document.createElement('li');
      li.className = 'tutor-review-item';
      li.dataset.cardId = String(c.cardId);

      const optionsHtml = EASE_OPTIONS.map((o) =>
        `<option value="${o.value}"${Number(c.ease) === o.value ? ' selected' : ''}>${escapeHtml(o.label)}</option>`,
      ).join('');

      li.innerHTML = `
        <label class="review-check">
          <input type="checkbox" class="rating-include"${early ? '' : ' checked'} aria-label="Include card ${escapeHtml(String(c.cardId))}">
        </label>
        <div class="review-body">
          <div class="review-front">${escapeHtml(info.front || `Card #${c.cardId}`)}</div>
          ${c.reason ? `<div class="review-reason">Socrates: ${escapeHtml(c.reason)}</div>` : ''}
          ${early ? '<div class="review-reason">Not due yet. Saving a pass now would push this card too far ahead.</div>' : ''}
          ${info.back ? `<details class="review-back-details"><summary>Preview answer</summary><div class="review-back tutor-markdown">${renderMarkdown(info.back)}</div></details>` : ''}
        </div>
        <div class="review-control">
          <select class="rating-ease-select" aria-label="Anki rating for card ${escapeHtml(String(c.cardId))}">
            ${optionsHtml}
          </select>
        </div>`;
      ratingsList.appendChild(li);
    }

    // Proposed new cards
    $('tutor-newcards-count').textContent = String(newCards.length);
    $('tutor-newcards-empty').classList.toggle('hidden', newCards.length > 0);
    $('tutor-newcards-deck-wrap').classList.toggle('hidden', newCards.length === 0);

    const deckSelect = $('tutor-newcards-deck');
    const allDecks = bridge().getDecks();
    deckSelect.innerHTML = '';
    for (const d of allDecks) {
      const o = document.createElement('option');
      o.value = d;
      o.textContent = d;
      deckSelect.appendChild(o);
    }
    if (tutor.deckName && tutor.deckName !== 'All' && allDecks.includes(tutor.deckName)) {
      deckSelect.value = tutor.deckName;
    } else if (allDecks.length) {
      deckSelect.value = allDecks[0];
    }

    const newCardsList = $('tutor-newcards-list');
    newCardsList.innerHTML = '';
    newCards.forEach((nc, idx) => {
      const li = document.createElement('li');
      li.className = 'tutor-review-item new-card-item';
      li.dataset.newCardIndex = String(idx);
      const tagsStr = Array.isArray(nc.tags) ? nc.tags.join(', ') : '';
      li.innerHTML = `
        <label class="review-check">
          <input type="checkbox" class="newcard-include" checked aria-label="Include new card ${idx + 1}">
        </label>
        <div class="review-body">
          ${nc.reason ? `<div class="insight-callout">💡 Key Insight: ${escapeHtml(nc.reason)}</div>` : ''}
          <div class="newcard-two-col">
            <label class="field-label">Front
              <textarea class="newcard-front" rows="3">${escapeHtml(nc.front || '')}</textarea>
            </label>
            <label class="field-label">Back
              <textarea class="newcard-back" rows="3">${escapeHtml(nc.back || '')}</textarea>
            </label>
          </div>
          <label class="field-label">Tags
            <input type="text" class="newcard-tags" value="${escapeHtml(tagsStr)}" placeholder="e.g. sql-joins, sql-filter">
          </label>
        </div>`;
      newCardsList.appendChild(li);
    });

    updateConfirmButtonLabel();
    renderAppliedBannerState();
  }

  function gatherSelectedUpdates() {
    const ratings = [];
    for (const li of document.querySelectorAll('#tutor-ratings-list .tutor-review-item')) {
      const cb = li.querySelector('.rating-include');
      if (!cb || !cb.checked) continue;
      const cardId = Number(li.dataset.cardId);
      const ease = Number(li.querySelector('.rating-ease-select').value);
      ratings.push({ cardId, ease });
    }

    const targetDeck = $('tutor-newcards-deck') ? $('tutor-newcards-deck').value : tutor.deckName;
    const newCards = [];
    for (const li of document.querySelectorAll('#tutor-newcards-list .new-card-item')) {
      const cb = li.querySelector('.newcard-include');
      if (!cb || !cb.checked) continue;
      const front = li.querySelector('.newcard-front').value.trim();
      const back = li.querySelector('.newcard-back').value.trim();
      const tagsRaw = li.querySelector('.newcard-tags').value.trim();
      const tags = tagsRaw ? tagsRaw.split(/[\s,]+/).filter(Boolean) : [];
      newCards.push({ front, back, tags, deckName: targetDeck });
    }
    return { ratings, newCards };
  }

  function updateConfirmButtonLabel() {
    const btn = $('tutor-confirm-apply-btn');
    if (!btn) return;
    const { ratings, newCards } = gatherSelectedUpdates();
    const parts = [];
    if (ratings.length) parts.push(`${ratings.length} rating${ratings.length === 1 ? '' : 's'}`);
    if (newCards.length) parts.push(`${newCards.length} card${newCards.length === 1 ? '' : 's'}`);
    if (parts.length) {
      btn.textContent = `Confirm & Apply to Anki (${parts.join(', ')})`;
      btn.disabled = false;
    } else {
      btn.textContent = 'Confirm & Apply to Anki (nothing selected)';
      btn.disabled = true;
    }
  }

  function renderAppliedBannerState() {
    const applied = tutor.applied;
    const notice = $('tutor-confirm-notice');
    const statusBanner = $('tutor-apply-status');
    const confirmActions = $('tutor-confirm-actions');
    const postActions = $('tutor-post-apply-actions');

    if (!applied) {
      notice.textContent = 'Nothing written to Anki yet. Confirm changes below.';
      statusBanner.classList.add('hidden');
      confirmActions.classList.remove('hidden');
      postActions.classList.add('hidden');
      if ($('tutor-select-all-ratings')) $('tutor-select-all-ratings').disabled = false;
      if ($('tutor-clear-all-ratings')) $('tutor-clear-all-ratings').disabled = false;
      return;
    }

    confirmActions.classList.add('hidden');
    postActions.classList.remove('hidden');
    statusBanner.classList.remove('hidden');

    for (const el of document.querySelectorAll('#tutor-result-panel input, #tutor-result-panel select, #tutor-result-panel textarea')) {
      el.disabled = true;
    }
    if ($('tutor-select-all-ratings')) $('tutor-select-all-ratings').disabled = true;
    if ($('tutor-clear-all-ratings')) $('tutor-clear-all-ratings').disabled = true;

    if (applied.skipped) {
      notice.textContent = 'Skipped Anki updates.';
      statusBanner.className = 'tutor-banner info';
      statusBanner.textContent = 'Skipped Anki updates. Nothing was written to Anki.';
    } else {
      const failCount = (applied.ratingFailures ? applied.ratingFailures.length : 0) +
        (applied.noteFailures ? applied.noteFailures.length : 0);
      statusBanner.className = failCount ? 'tutor-banner warn' : 'tutor-banner ok';
      const msgParts = [];
      msgParts.push(`Reviewed ${applied.scheduled || 0} card${applied.scheduled === 1 ? '' : 's'}`);
      if (applied.addedCount) {
        msgParts.push(`added ${applied.addedCount} new card${applied.addedCount === 1 ? '' : 's'}`);
      }
      let msg = `Applied to Anki: ${msgParts.join(' and ')}.`;
      if (failCount) {
        const reasons = [
          ...(applied.ratingFailures || []).map((f) => `card #${f.id}: ${f.error}`),
          ...(applied.noteFailures || []).map((f) => `"${f.front}": ${f.error}`),
        ];
        msg += ` ${failCount} item(s) failed: ${reasons.join('; ')}`;
      }
      notice.textContent = 'Anki sync complete.';
      statusBanner.textContent = msg;
    }
  }

  async function confirmAndApplyToAnki() {
    if (!tutor.taskId || !tutor.result) return;
    const { ratings, newCards } = gatherSelectedUpdates();
    if (!ratings.length && !newCards.length) return;

    const btn = $('tutor-confirm-apply-btn');
    const skipBtn = $('tutor-skip-apply-btn');
    btn.disabled = true;
    skipBtn.disabled = true;
    btn.textContent = 'Applying to Anki...';

    const statusBanner = $('tutor-apply-status');
    statusBanner.classList.add('hidden');

    try {
      const data = await bridge().api(`/api/tutor/${encodeURIComponent(tutor.taskId)}/apply`, {
        method: 'POST',
        body: JSON.stringify({
          ratings,
          newCards,
          skills: tutor.skills,
          deck: tutor.deck,
          deckName: tutor.deckName,
          tag: tutor.tag,
          outcome: tutor.result.outcome,
          summary: tutor.result.summary,
        }),
      });
      tutor.applied = data.applied;
      clearActiveStorage();
      refreshRejoinBanner();
      renderAppliedBannerState();
    } catch (e) {
      statusBanner.className = 'tutor-banner bad';
      statusBanner.textContent = `Could not apply to Anki: ${e.message}`;
      statusBanner.classList.remove('hidden');
      skipBtn.disabled = false;
      updateConfirmButtonLabel();
    }
  }

  async function skipAnkiUpdates() {
    if (!tutor.taskId) return;
    const skipBtn = $('tutor-skip-apply-btn');
    skipBtn.disabled = true;
    try {
      const data = await bridge().api(`/api/tutor/${encodeURIComponent(tutor.taskId)}/skip`, {
        method: 'POST',
        body: JSON.stringify({
          deckName: tutor.deckName,
          tag: tutor.tag,
          skills: tutor.skills,
        }),
      });
      tutor.applied = data.applied || { skipped: true };
    } catch {
      tutor.applied = { skipped: true };
    }
    clearActiveStorage();
    refreshRejoinBanner();
    renderAppliedBannerState();
  }

  // --- Event wiring -----------------------------------------------------

  $('tutor-deck-select').addEventListener('change', () => {
    loadTutorTagsAndPreview();
  });

  $('tutor-tag-select').addEventListener('change', () => {
    loadTutorPreview();
  });

  $('tutor-refresh-decks').addEventListener('click', async () => {
    await bridge().refreshHealthAndDecks();
    await loadTutorConfig();
  });

  $('start-tutor-btn').addEventListener('click', startTutorSession);

  $('tutor-rejoin-btn').addEventListener('click', () => {
    const saved = loadActiveFromStorage();
    if (!saved || !saved.taskId) return;
    openTutorSession({
      taskId: saved.taskId,
      deck: saved.deck,
      deckName: saved.deckName,
      tag: saved.tag,
      target: saved.target,
      harness: saved.harness,
      startedAt: saved.startedAt,
      initialState: 'starting',
    });
  });

  $('tutor-dismiss-rejoin-btn').addEventListener('click', () => {
    clearActiveStorage();
    refreshRejoinBanner();
    bridge().refreshDashboard();
  });

  function leaveToSetup() {
    stopPolling();
    stopTicker();
    refreshRejoinBanner();
    bridge().showScreen('setup');
  }

  $('tutor-leave-btn').addEventListener('click', leaveToSetup);
  $('tutor-error-setup-btn').addEventListener('click', leaveToSetup);
  $('step-pill-setup').addEventListener('click', leaveToSetup);

  $('tutor-mobile-skill-btn').addEventListener('click', () => {
    const sidebar = $('tutor-skill-sidebar');
    if (sidebar) sidebar.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  $('tutor-insert-code-btn').addEventListener('click', () => {
    const ta = $('tutor-answer-input');
    const start = ta.selectionStart || ta.value.length;
    const end = ta.selectionEnd || ta.value.length;
    const selected = ta.value.slice(start, end);
    const snippet = `\n\`\`\`\n${selected}\n\`\`\`\n`;
    ta.value = ta.value.slice(0, start) + snippet + ta.value.slice(end);
    const caret = start + 5 + selected.length;
    ta.focus();
    ta.setSelectionRange(caret, caret);
  });

  $('tutor-stalled-retry-btn').addEventListener('click', () => {
    $('tutor-stalled-banner').classList.add('hidden');
    startPolling();
  });

  $('tutor-resume-poll-btn').addEventListener('click', () => {
    $('tutor-error-banner').classList.add('hidden');
    tutor.sessionState = 'starting';
    renderSessionHeader();
    startTicker();
    startPolling();
  });

  $('tutor-answer-form').addEventListener('submit', (e) => {
    e.preventDefault();
    sendStudentMessage($('tutor-answer-input').value, { fromDraft: true });
  });

  $('tutor-answer-input').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      sendStudentMessage($('tutor-answer-input').value, { fromDraft: true });
    }
  });

  for (const btn of document.querySelectorAll('[data-tutor-cmd]')) {
    btn.addEventListener('click', () => {
      const cmd = btn.getAttribute('data-tutor-cmd');
      if (cmd) sendStudentMessage(cmd, { fromDraft: false });
    });
  }

  $('tutor-ratings-list').addEventListener('change', updateConfirmButtonLabel);
  $('tutor-newcards-list').addEventListener('change', updateConfirmButtonLabel);

  $('tutor-select-all-ratings').addEventListener('click', () => {
    for (const cb of document.querySelectorAll('#tutor-ratings-list .rating-include')) {
      if (!cb.disabled) cb.checked = true;
    }
    updateConfirmButtonLabel();
  });

  $('tutor-clear-all-ratings').addEventListener('click', () => {
    for (const cb of document.querySelectorAll('#tutor-ratings-list .rating-include')) {
      if (!cb.disabled) cb.checked = false;
    }
    updateConfirmButtonLabel();
  });

  $('tutor-confirm-apply-btn').addEventListener('click', confirmAndApplyToAnki);
  $('tutor-skip-apply-btn').addEventListener('click', skipAnkiUpdates);

  $('tutor-new-session-btn').addEventListener('click', leaveToSetup);

  $('tutor-view-history-btn').addEventListener('click', () => {
    stopPolling();
    stopTicker();
    bridge().openHistoryList();
  });

  // React to app.js lifecycle events
  document.addEventListener('decksloaded', (e) => {
    const decks = e.detail && e.detail.decks ? e.detail.decks : [];
    const selected = e.detail && e.detail.selectedDeck ? e.detail.selectedDeck : bridge().getSelectedDeck();
    syncTutorDecks(decks, selected);
  });

  document.addEventListener('deckselected', (e) => {
    const deck = e.detail && e.detail.deck;
    if (!deck) return;
    const sel = $('tutor-deck-select');
    if (sel && Array.from(sel.options).some((o) => o.value === deck)) {
      sel.value = deck;
      loadTutorTagsAndPreview();
    }
  });

  document.addEventListener('screenchange', (e) => {
    const screen = e.detail && e.detail.screen;
    if (screen !== 'tutor') {
      stopPolling();
      stopTicker();
    }
    if (screen === 'setup') {
      refreshRejoinBanner();
    }
  });

  document.addEventListener('sessiontypechange', (e) => {
    if (e.detail && e.detail.sessionType === 'tutor') {
      refreshRejoinBanner();
      const selected = bridge().getSelectedDeck();
      const sel = $('tutor-deck-select');
      if (sel.options.length <= 1) {
        const decks = bridge().getDecks();
        if (decks.length) syncTutorDecks(decks, selected);
      } else if (selected && sel.value !== selected && Array.from(sel.options).some((o) => o.value === selected)) {
        sel.value = selected;
        loadTutorTagsAndPreview();
      }
    }
  });

  // Boot
  (async function initTutor() {
    await loadTutorConfig();
    refreshRejoinBanner();
    const decks = bridge().getDecks();
    if (decks.length) syncTutorDecks(decks, bridge().getSelectedDeck());
  })();
})();
