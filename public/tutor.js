// Learning with Socrates: the conversation, then what to save from it (through /api/tutor/*).
// Nothing is written to Anki until it is confirmed.

(function () {
  const ui = window.AnkiQuizzer;
  const { $, h, escapeHtml, plural, deckLabel } = ui;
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
    { value: 1, label: 'Again' },
    { value: 2, label: 'Hard' },
    { value: 3, label: 'Good' },
    { value: 4, label: 'Easy' },
  ];

  const tutor = {
    configured: false,
    mcPublicUrl: '',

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

  // --- Before a session --------------------------------------------------

  async function loadTutorConfig() {
    try {
      const cfg = await ui.api('/api/tutor/config');
      tutor.configured = Boolean(cfg.configured);
      if (cfg.mcPublicUrl) tutor.mcPublicUrl = cfg.mcPublicUrl;
    } catch {
      tutor.configured = false;
    }
    updateStartButton();
    updateMcLinks();
  }

  function updateStartButton(cards) {
    const btn = $('start-tutor-btn');
    if (cards) tutor.anyCards = cards.length > 0;
    btn.disabled = !tutor.configured || !tutor.anyCards;
    btn.title = tutor.configured ? '' : 'Socrates is not set up on this server.';
  }

  function updateMcLinks() {
    for (const id of ['tutor-stalled-mc-link', 'tutor-error-mc-link', 'tutor-approval-mc-link']) {
      $(id).classList.toggle('hidden', !tutor.mcPublicUrl);
      if (tutor.mcPublicUrl) $(id).href = tutor.mcPublicUrl;
    }
  }

  function offerRejoin() {
    const saved = loadActiveFromStorage();
    if (!saved) return ui.setOpenWork('tutor');
    ui.setOpenWork('tutor', `You were learning ${saved.deck ? `about ${deckLabel(saved.deck)} ` : ''}with Socrates.`,
      ui.linkButton('Continue', () => openTutorSession({ ...saved, initialState: 'starting' })),
      ui.linkButton('Forget it', () => { clearActiveStorage(); offerRejoin(); }));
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
    $('tutor-startup-panel').classList.remove('hidden');
    $('tutor-chat-panel').classList.add('hidden');
    $('tutor-result-panel').classList.add('hidden');
    $('tutor-send-error').classList.add('hidden');
    $('tutor-answer-input').value = '';
    $('tutor-log').replaceChildren();
    $('tutor-skills').open = false;
    $('tutor-past').open = false;
  }

  async function startTutorSession() {
    const { deck, topic: tag } = ui.getScope();
    if (deck === 'All' && !tag) return ui.showStartError('Socrates needs one subject. Pick a deck or a topic above.');
    const targetRadio = document.querySelector('input[name="tutor-target"]:checked');
    const harnessRadio = document.querySelector('input[name="tutor-harness"]:checked');
    const target = targetRadio ? parseInt(targetRadio.value, 10) : 4;
    const harness = harnessRadio ? harnessRadio.value : 'claude';

    ui.showStartError('');
    const btn = $('start-tutor-btn');
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Starting...';

    try {
      const res = await fetch('/api/tutor/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deck, tag, target, harness, count: ui.count() }),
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
        offerRejoin();
        ui.showStartError('You already have a session with Socrates. Continue it at the top of this page.');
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
      ui.showStartError(e.message);
    } finally {
      btn.textContent = prev;
      updateStartButton();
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
    ui.showScreen('tutor');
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

    if (['waiting_approval', 'queued', 'starting'].includes(tutor.sessionState)) {
      $('tutor-startup-elapsed').textContent = formatDuration(elapsed);

      if (tutor.sessionState !== 'waiting_approval' && elapsed >= STALLED_THRESHOLD_MS) {
        showStalledBanner(
          'Startup is taking longer than usual',
          `No start after ${formatDuration(elapsed)}.`,
        );
      }
      return;
    }

    if (tutor.sessionState === 'live' && tutor.waitingForReplySince) {
      const waitMs = now - tutor.waitingForReplySince;
      $('tutor-thinking').textContent = `Socrates is thinking, ${formatDuration(waitMs)}`;
      if (waitMs >= STALLED_THRESHOLD_MS) {
        showStalledBanner(
          'Socrates is taking longer than usual',
          `No reply after ${formatDuration(waitMs)}.`,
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

  function renderSessionHeader() {
    const lastChat = tutor.messages.filter((m) => m.kind === 'message').pop();
    const thinking = tutor.sessionState === 'live' && lastChat?.role === 'student';
    $('tutor-title').textContent = deckLabel(tutor.deck || 'Socrates');
    $('tutor-state-text').textContent = {
      waiting_approval: 'needs your approval', queued: 'waiting to start', starting: 'starting', live: thinking ? 'thinking' : 'your turn',
      completed: 'finished', interrupted: 'interrupted', failed: 'failed', stopped: 'stopped', blocked: 'blocked',
    }[tutor.sessionState] || 'connecting';
  }

  function renderStateView() {
    const st = tutor.sessionState;
    const activeWorkspace = $('tutor-active-workspace');
    const startupPanel = $('tutor-startup-panel');
    const chatPanel = $('tutor-chat-panel');
    const resultPanel = $('tutor-result-panel');
    const errorBanner = $('tutor-error-banner');

    // Completed view -> Review & Sync screen
    if (st === 'completed') {
      activeWorkspace.classList.add('hidden');
      errorBanner.classList.add('hidden');
      $('tutor-stalled-banner').classList.add('hidden');
      resultPanel.classList.remove('hidden');
      renderCompletionPanel();
      return;
    }

    activeWorkspace.classList.remove('hidden');
    resultPanel.classList.add('hidden');

    // Halted / error states
    if (['interrupted', 'failed', 'stopped', 'blocked'].includes(st)) {
      $('tutor-stalled-banner').classList.add('hidden');
      const copy = {
        interrupted: {
          title: 'Socrates stopped before the end.',
          desc: 'Restart the task in Mission Control, then check again.',
        },
        failed: {
          title: 'This session failed.',
          desc: 'Go back and start a new one. Mission Control has the details.',
        },
        stopped: {
          title: 'This session was stopped',
          desc: 'in Mission Control.',
        },
        blocked: {
          title: 'Socrates is stuck.',
          desc: 'Mission Control says why.',
        },
      }[st];
      showErrorBanner(copy.title, copy.desc);

      const hasTutorMsg = tutor.messages.some((m) => m.role === 'tutor' && m.kind === 'message');
      startupPanel.classList.toggle('hidden', hasTutorMsg);
      if (!hasTutorMsg) {
        $('tutor-startup-heading').textContent = '';
        $('tutor-startup-desc').textContent = '';
        $('tutor-startup-elapsed').textContent = '';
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

      const approval = st === 'waiting_approval';
      $('tutor-startup-heading').textContent = approval ? 'Waiting for you to approve this' : 'Socrates is reading your cards';
      $('tutor-startup-desc').textContent = approval ? 'Agy only starts once you approve it.' : 'This usually takes 15 to 45 seconds.';
      $('tutor-approval-actions').classList.toggle('hidden', !approval);
      return;
    }

    startupPanel.classList.add('hidden');
    chatPanel.classList.remove('hidden');
    renderChatView(false);
  }

  // Adds the messages that are not on screen yet, oldest first. Returns how many.
  function renderChat(box, messages) {
    const fresh = messages.filter((m) => m.kind === 'message').slice(box.childElementCount);
    for (const m of fresh) {
      const mine = m.role === 'student';
      const at = new Date(m.at);
      const text = h('div', { className: 'bubble prose' });
      text.innerHTML = renderMarkdown(m.text); // escapes the text first
      box.append(h('div', { className: `said${mine ? ' mine' : ''}` },
        h('p', { className: 'who' }, mine ? 'You' : 'Socrates', Number.isNaN(at.getTime()) ? null
          : h('time', { dateTime: m.at }, at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))),
        text));
    }
    return fresh.length;
  }

  const nearBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160;
  const toBottom = () => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });

  function renderChatView(readOnly) {
    // Follow the conversation, unless you scrolled up to read something again.
    const first = !$('tutor-log').childElementCount;
    const follow = first || nearBottom();
    const added = renderChat($('tutor-log'), tutor.messages);
    const last = tutor.messages.filter((m) => m.kind === 'message').pop();
    $('tutor-thinking').classList.toggle('hidden', readOnly || last?.role !== 'student');

    // Input controls
    const inputArea = $('tutor-input-area');
    inputArea.classList.toggle('hidden', readOnly);
    const disabled = readOnly || tutor.sending;
    $('tutor-answer-input').disabled = disabled;
    $('tutor-send-btn').disabled = disabled;
    for (const b of document.querySelectorAll('[data-tutor-cmd]')) {
      b.disabled = disabled;
    }
    if (added && (follow || last.role === 'student')) toBottom();
  }

  function skillRow(s) {
    const level = Math.max(0, Math.min(5, Number(s.level) || 0));
    const before = s.before != null && s.before !== level ? `, was ${s.before}` : '';
    return h('li', {}, h('span', {}, s.name), h('span', { className: 'muted' }, `${LEVEL_LABELS[level]}${before}`), ui.meter(level, 5),
      s.note ? h('small', {}, s.note) : null);
  }

  function renderSkillMap() {
    $('tutor-skills').classList.toggle('hidden', !tutor.skills.length || tutor.sessionState === 'completed');
    $('tutor-skills-summary').textContent = `What you know so far (${plural(tutor.skills.length, 'skill')})`;
    $('skill-map-list').replaceChildren(...tutor.skills.map(skillRow));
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
    $('tutor-send-btn').textContent = 'Sending';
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
      errEl.textContent = `Not sent: ${e.message} Try again.`;
      errEl.classList.remove('hidden');
    } finally {
      tutor.sending = false;
      $('tutor-send-btn').textContent = 'Send';
      if (tutor.sessionState === 'live') {
        renderChatView(false);
        if (fromDraft) $('tutor-answer-input').focus();
      }
    }
  }

  // --- Completion & Review & Sync Screen (NO last unanswered question) --

  function renderCompletionPanel() {
    const result = tutor.result;
    renderChat($('tutor-past-log'), tutor.messages);
    $('review-skill-list').replaceChildren(...tutor.skills.map(skillRow));

    if (!result) {
      $('tutor-outcome-badge').textContent = 'Finished';
      $('tutor-result-meta').textContent = '';
      $('tutor-result-summary-text').textContent = 'Socrates left no summary or ratings, so there is nothing to save.';
      $('tutor-confirm-notice').textContent = '';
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

    const cards = Array.isArray(result.cards) ? result.cards : [];
    const newCards = Array.isArray(result.newCards) ? result.newCards : [];
    const turns = tutor.messages.filter((m) => m.kind === 'message' && m.role === 'tutor').length;
    $('tutor-outcome-badge').textContent = result.outcome === 'target_reached' ? 'You got there' : 'Stopped for now';
    $('tutor-result-meta').textContent = `${deckLabel(tutor.deck)}, ${plural(turns, 'question')}.`;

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
        <input type="checkbox" class="rating-include"${early ? '' : ' checked'} aria-label="Save this rating">
        <div class="pick">
          <strong>${escapeHtml(info.front || `Card ${c.cardId}`)}</strong>
          ${c.reason ? `<span class="muted">${escapeHtml(c.reason)}</span>` : ''}
          ${early ? '<span class="rating-note">Not due yet. Saving a pass now would push this card too far ahead.</span>' : ''}
          <select class="rating-ease-select" aria-label="Rating for ${escapeHtml(info.front || String(c.cardId))}">${optionsHtml}</select>
          ${info.back ? `<details class="more"><summary>Show the answer</summary><div class="prose">${renderMarkdown(info.back)}</div></details>` : ''}
        </div>`;
      ratingsList.appendChild(li);
    }

    // Proposed new cards
    $('tutor-newcards-count').textContent = String(newCards.length);
    $('tutor-newcards-empty').classList.toggle('hidden', newCards.length > 0);
    $('tutor-newcards-deck-wrap').classList.toggle('hidden', newCards.length === 0);

    const deckSelect = $('tutor-newcards-deck');
    const allDecks = ui.getDecks();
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
        <input type="checkbox" class="newcard-include" checked aria-label="Add card ${idx + 1}">
        <div class="pick">
          ${nc.reason ? `<span class="muted">${escapeHtml(nc.reason)}</span>` : ''}
          <label>Front <textarea class="newcard-front" rows="2">${escapeHtml(nc.front || '')}</textarea></label>
          <label>Back <textarea class="newcard-back" rows="3">${escapeHtml(nc.back || '')}</textarea></label>
          <label>Tags <input type="text" class="newcard-tags" value="${escapeHtml(tagsStr)}"></label>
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
    if (ratings.length) parts.push(plural(ratings.length, 'rating'));
    if (newCards.length) parts.push(plural(newCards.length, 'new card'));
    btn.textContent = parts.length ? `Save ${parts.join(' and ')} to Anki` : 'Nothing selected';
    btn.disabled = !parts.length;
  }

  function renderAppliedBannerState() {
    const applied = tutor.applied;
    const notice = $('tutor-confirm-notice');
    const statusBanner = $('tutor-apply-status');
    const confirmActions = $('tutor-confirm-actions');
    const postActions = $('tutor-post-apply-actions');

    if (!applied) {
      notice.textContent = 'Nothing is saved to Anki yet.';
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
      notice.textContent = '';
      statusBanner.className = 'note';
      statusBanner.textContent = 'Not saved to Anki. Your cards are unchanged.';
    } else {
      const failCount = (applied.ratingFailures ? applied.ratingFailures.length : 0) +
        (applied.noteFailures ? applied.noteFailures.length : 0);
      statusBanner.className = failCount ? 'note' : 'note ok';
      const saved = [plural(applied.scheduled || 0, 'rating'), ...(applied.addedCount ? [plural(applied.addedCount, 'new card')] : [])];
      let msg = `Saved ${saved.join(' and ')} to Anki.`;
      if (failCount) {
        const reasons = [
          ...(applied.ratingFailures || []).map((f) => `card ${f.id}: ${f.error}`),
          ...(applied.noteFailures || []).map((f) => `"${f.front}": ${f.error}`),
        ];
        msg += ` ${failCount} not saved: ${reasons.join('; ')}`;
      }
      notice.textContent = '';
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
    btn.textContent = 'Saving';

    const statusBanner = $('tutor-apply-status');
    statusBanner.classList.add('hidden');

    try {
      const data = await ui.api(`/api/tutor/${encodeURIComponent(tutor.taskId)}/apply`, {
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
      ui.loadCards();
      clearActiveStorage();
      offerRejoin();
      renderAppliedBannerState();
    } catch (e) {
      statusBanner.className = 'note bad';
      statusBanner.textContent = `Not saved: ${e.message}`;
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
      const data = await ui.api(`/api/tutor/${encodeURIComponent(tutor.taskId)}/skip`, {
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
    offerRejoin();
    renderAppliedBannerState();
  }

  // --- Event wiring -----------------------------------------------------

  $('start-tutor-btn').addEventListener('click', startTutorSession);

  function leaveToSetup() {
    stopPolling();
    stopTicker();
    offerRejoin();
    ui.showScreen('setup');
  }

  $('tutor-leave-btn').addEventListener('click', leaveToSetup);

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
    // Enter sends, Shift+Enter starts a new line. On a touch keyboard Enter is always a new line.
    const send = e.key === 'Enter' && !e.shiftKey && !e.isComposing && (e.ctrlKey || e.metaKey || window.matchMedia('(pointer: fine)').matches);
    if (send) {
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

  $('tutor-ratings-list').addEventListener('click', (e) => {
    if (e.target.closest('input, select, details, summary, a, button, label')) return;
    const row = e.target.closest('.tutor-review-item');
    const cb = row?.querySelector('.rating-include');
    if (!cb || cb.disabled) return;
    cb.checked = !cb.checked;
    updateConfirmButtonLabel();
  });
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

  document.addEventListener('scopechange', (e) => updateStartButton(e.detail.cards));

  document.addEventListener('screenchange', (e) => {
    const screen = e.detail && e.detail.screen;
    if (screen !== 'tutor') {
      stopPolling();
      stopTicker();
    }
    if (screen === 'setup') {
      offerRejoin();
    }
  });

  window.TutorChat = { render: renderChat };

  loadTutorConfig();
  offerRejoin();
})();
