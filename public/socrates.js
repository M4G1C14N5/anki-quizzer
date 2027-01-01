// Questions written by Socrates: asking for them, from cards or from notes, and removing bad ones.
// Nothing starts here without a click.

window.Socrates = (function () {
  const ui = window.AnkiQuizzer;
  const { $, h, api, post, plural, deckLabel, linkButton } = ui;
  const POLL_MS = 5000;
  const SEEN = 'quizzer.seenJob';
  const TYPES = { mc: 'multiple choice', tf: 'true or false', short: 'short answer' };

  let configured = false;
  let job = null;
  let timer = null;

  const seen = () => { try { return Number(localStorage.getItem(SEEN)) || 0; } catch { return 0; } };
  const markSeen = () => { try { localStorage.setItem(SEEN, job.id); } catch { /* private mode */ } renderJob(); };
  const writing = () => Boolean(job && !job.finishedAt);

  // --- Asking --------------------------------------------------------------

  async function ask(body) {
    ui.showStartError('');
    $('ask-btn').disabled = true;
    $('notes-send').disabled = true;
    try {
      ({ job } = await post('/api/questions/jobs', { ...body, count: Math.min(ui.count(), 20) }));
      schedule();
      return true;
    } catch (e) {
      ui.showStartError(e.message);
      return false;
    } finally {
      renderJob();
    }
  }

  function renderAsk() {
    const { deck, topic, note } = ui.getScope();
    const cards = note === null && (deck !== 'All' || topic);
    $('ask-line').classList.toggle('hidden', !configured || !cards || writing());
    $('ask-text').textContent = 'Want new or harder questions?';
    $('ask-btn').disabled = writing();
    $('notes-form').classList.toggle('hidden', note !== 'new');
    $('notes-send').disabled = writing() || !configured;
    $('notes-send').textContent = writing() ? 'Socrates is busy' : `Have Socrates write ${plural(Math.min(ui.count(), 20), 'question')}`;
  }

  function renderJob() {
    renderAsk();
    if (!job || (job.finishedAt && job.id <= seen())) return ui.setOpenWork('job');
    const from = job.note ? ` from your notes "${job.note}"` : '';
    if (writing()) return ui.setOpenWork('job', `Socrates is writing questions${from}. It takes a few minutes and you can go on studying.`);
    if (job.error) return ui.setOpenWork('job', `Socrates wrote no questions${from}. ${job.error}`, linkButton('OK', markSeen));
    return ui.setOpenWork('job', `Socrates wrote ${plural(job.added, 'question')}${from}. ${job.noteId ? '' : 'They now come up in your quizzes.'}`,
      job.noteId ? linkButton('Look at them', () => { markSeen(); ui.selectScope({ note: job.noteId }); }) : null, linkButton('OK', markSeen));
  }

  async function refresh() {
    const before = job;
    try {
      const r = await api('/api/questions/jobs/latest');
      configured = r.configured;
      job = r.job;
    } catch { /* tried again below while a job is open */ }
    const done = before && !before.finishedAt && job?.finishedAt;
    if (!before || done) await loadNotes();
    renderJob();
    schedule();
  }

  function schedule() {
    clearTimeout(timer);
    if (writing()) timer = setTimeout(refresh, POLL_MS);
  }

  // --- Notes -----------------------------------------------------------------

  async function loadNotes() {
    try {
      const { notes } = await api('/api/notes');
      ui.setNotes(configured || notes.length ? notes : null);
    } catch { /* the rest of the page works without them */ }
  }

  $('notes-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!(await ask({ notes: $('notes-text').value, goal: $('notes-goal').value }))) return;
    $('notes-form').reset();
    await loadNotes();
    ui.selectScope({ note: job.noteId });
  });

  $('ask-btn').addEventListener('click', () => {
    const { deck, topic } = ui.getScope();
    ask({ deck, tag: topic });
  });

  // The text of the notes is really gone afterwards, so it takes a second click.
  $('note-remove').addEventListener('click', async () => {
    const b = $('note-remove');
    if (!b.dataset.sure) {
      b.dataset.sure = '1';
      b.textContent = 'Really remove the notes and their questions?';
      return;
    }
    try {
      await api(`/api/notes/${ui.getScope().note}`, { method: 'DELETE' });
      await loadNotes();
    } catch (e) { ui.showStartError(e.message); }
  });

  document.addEventListener('scopechange', (e) => {
    renderAsk();
    delete $('note-remove').dataset.sure;
    $('note-remove').textContent = 'Remove these notes';
    const { note } = e.detail;
    $('note-questions').classList.toggle('hidden', !note);
    if (note) showQuestions($('note-questions-list'), { note: note.id });
  });
  $('choices').addEventListener('input', renderAsk);

  // --- His questions ----------------------------------------------------------

  // A button that takes a question out of the bank, and puts it back.
  function removeButton(id, removed = false, onChange = () => {}) {
    const b = linkButton('', async () => {
      b.disabled = true;
      try {
        await post(`/api/questions/${id}/remove`, { undo: removed });
        removed = !removed;
        draw();
      } catch (e) { b.textContent = e.message; }
      b.disabled = false;
    });
    const draw = () => { b.textContent = removed ? 'Removed. Undo' : 'Remove this question'; onChange(removed); };
    draw();
    return b;
  }

  async function showQuestions(box, { card, note }, title) {
    const key = card ? `card=${card}` : `note=${note}`;
    box.dataset.for = key;
    try {
      const { questions } = await api(`/api/questions?${key}`);
      if (box.dataset.for !== key) return;
      box.replaceChildren(...(title && questions.length ? [h('h3', {}, title)] : []), ...questions.map((q) => {
        const row = h('div', { className: 'question' },
          h('div', {}, `${q.prompt} (${TYPES[q.type]})`, q.code ? h('pre', { className: 'result-code' }, q.code) : null));
        row.append(removeButton(q.id, false, (gone) => row.classList.toggle('gone', gone)));
        return row;
      }));
    } catch (e) { box.textContent = `Could not load the questions: ${e.message}`; }
  }

  // Under an answered question: what it was made from.
  function origin(q) {
    return h('div', { className: 'origin' },
      h('p', { className: 'muted' }, q.passage ? 'Written by Socrates from this part of your notes:' : `Written by Socrates from ${q.sources.length === 1 ? 'this card' : 'these cards'}:`),
      q.passage
        ? h('blockquote', {}, q.passage)
        : h('ul', {}, ...q.sources.map((c) => h('li', {}, h('details', { className: 'more' },
          h('summary', {}, `${deckLabel(c.deck)}: ${c.front}`), h('p', { className: 'card-back' }, c.back))))),
      removeButton(q.questionId, q.removed, (gone) => { q.removed = gone; }));
  }

  refresh();
  return { origin, showQuestions };
})();
