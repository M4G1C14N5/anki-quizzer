// The Quiz screen: multiple choice, true/false and short answers from the question bank.
// The server grades; this file only shows. Nothing here writes to Anki (see showAnkiReview in app.js).

(function () {
  const ui = window.AnkiQuizzer;
  const { $, h, api, post, plural, deckLabel } = ui;
  const STORAGE_KEY = 'quizzer.openQuiz';
  const TYPE_NAMES = { mc: 'Multiple choice', tf: 'True or false', short: 'Short answer' };

  let quiz = null;
  let index = 0;
  let busy = false;

  const remember = (id) => { try { if (id) localStorage.setItem(STORAGE_KEY, id); else localStorage.removeItem(STORAGE_KEY); } catch { /* private mode */ } };
  const remembered = () => { try { return localStorage.getItem(STORAGE_KEY); } catch { return null; } };

  // --- Starting ----------------------------------------------------------

  async function offerResume() {
    const id = remembered();
    if (!id) return ui.setOpenWork('quiz');
    try {
      const saved = await api(`/api/quizzes/${encodeURIComponent(id)}`);
      if (saved.finishedAt) { remember(null); return ui.setOpenWork('quiz'); }
      const done = saved.questions.filter((q) => q.state === 'answered').length;
      ui.setOpenWork('quiz', `Your last quiz is still open, ${done} of ${saved.questions.length} answered.`, ui.linkButton('Continue', () => open(saved)));
    } catch (e) {
      if (e.status === 404) { remember(null); ui.setOpenWork('quiz'); }
    }
  }

  async function start(scope) {
    if (busy) return;
    busy = true;
    const btn = $('quiz-start-btn');
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Starting...';
    ui.showStartError('');
    try {
      open(await post('/api/quizzes', scope));
      remember(quiz.id);
    } catch (e) {
      ui.showScreen('setup');
      ui.showStartError(e.message);
    } finally {
      busy = false;
      btn.textContent = prev;
      btn.disabled = !ui.chosenTypes().length;
    }
  }

  function open(data) {
    quiz = data;
    const next = quiz.questions.findIndex((q) => q.state !== 'answered');
    index = next < 0 ? quiz.questions.length - 1 : next;
    ui.showScreen('mixed');
    render();
  }

  // --- One question ------------------------------------------------------

  function render() {
    const q = quiz.questions[index];
    const total = quiz.questions.length;
    const done = quiz.questions.filter((x) => x.state === 'answered').length;
    $('mixed-count').textContent = `Question ${index + 1} of ${total}`;
    $('mixed-progress').style.width = `${(done / total) * 100}%`;
    $('mixed-progress').parentElement.setAttribute('aria-valuenow', Math.round((done / total) * 100));

    $('mixed-type').textContent = TYPE_NAMES[q.type];
    $('mixed-deck').textContent = whereOf(q);
    $('mixed-by').textContent = q.bySocrates ? 'By Socrates' : '';
    $('mixed-via').textContent = q.via ? `From another deck, linked by ${q.via.slice(0, 2).join(' and ')}` : '';
    $('mixed-prompt').textContent = q.prompt;
    $('mixed-code').textContent = q.code || '';
    $('mixed-code').classList.toggle('hidden', !q.code);

    $('mixed-answer').replaceChildren(...(q.type === 'short' ? shortAnswer(q) : choices(q)));
    $('mixed-feedback').replaceChildren(...feedback(q));
    $('mixed-error').textContent = '';
    const next = $('mixed-next');
    next.classList.toggle('hidden', q.state === 'open');
    next.textContent = index + 1 < total ? 'Next question' : 'See results';
  }

  function choices(q) {
    const options = q.type === 'mc'
      ? q.options
      : [['true', 'True'], ['false', 'False']].map(([key, text]) => ({ key, text, correct: q.answer === key }));
    return [h('div', { className: 'choices' }, ...options.map((o) => {
      const answered = q.state === 'answered';
      const mark = !answered ? '' : (o.correct ? ' correct' : (o.key === q.response ? ' incorrect' : ' dim'));
      const button = h('button', { type: 'button', className: `choice${mark}`, disabled: answered },
        h('span', { className: 'choice-key' }, q.type === 'tf' ? o.text[0] : o.key),
        h('span', { className: 'choice-text' }, o.text,
          answered && o.explanation ? h('small', {}, o.explanation) : null));
      button.dataset.key = o.key;
      button.addEventListener('click', () => answer({ choice: o.key }));
      return button;
    }))];
  }

  function shortAnswer(q) {
    if (q.state !== 'open') {
      return [h('div', { className: 'own-answer' },
        h('p', { className: 'muted' }, 'You answered'),
        h('p', { className: q.skill === 'write-command' ? 'mono' : '' }, q.response || 'No answer given'))];
    }
    const command = q.skill === 'write-command';
    const field = command
      ? h('input', { type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: false, className: 'mono' })
      : h('textarea', { rows: 3 });
    field.id = 'mixed-field';
    const form = h('form', { className: 'answer-form' },
      h('label', { htmlFor: 'mixed-field' }, command ? 'Write the command' : 'Your answer'),
      field,
      h('button', { type: 'submit', className: 'btn btn-main' }, 'Check answer'));
    form.addEventListener('submit', (e) => { e.preventDefault(); answer({ text: field.value }); });
    field.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); }
    });
    // On a phone this would open the keyboard over the question.
    if (window.matchMedia('(pointer: fine)').matches) requestAnimationFrame(() => field.focus());
    return [form];
  }

  function feedback(q) {
    if (q.state === 'open') return [];
    const out = [];
    if (q.type === 'short') {
      const command = q.skill === 'write-command';
      out.push(h('div', {},
        h('p', { className: 'muted' }, q.bySocrates ? 'The answer' : 'Your card says'),
        h('p', { className: `answer${command ? ' mono' : ''}` }, q.answer)));
      const box = h('input', { type: 'checkbox', id: 'mixed-correct', checked: q.state === 'answered' ? q.correct : q.suggested === true, disabled: q.state === 'answered' });
      out.push(h('label', { className: 'self-check' }, box, h('span', {}, 'I got this right')));
      if (command) {
        out.push(h('p', { className: 'muted' }, q.suggested
          ? 'Your command matches the card, so this is ticked for you.'
          : 'Your command is not the same as the card. Tick the box if it still works.'));
      }
    } else {
      out.push(h('p', { className: `verdict${q.correct ? ' ok' : ''}` }, q.correct ? 'Right' : 'Not right'));
    }
    if (q.explanation) out.push(h('p', { className: 'pre-line' }, q.explanation));
    if (q.bySocrates) out.push(window.Socrates.origin(q));
    else if (q.related?.length) {
      out.push(h('details', { className: 'more' },
        h('summary', {}, `Same topic in other decks (${q.related.length})`),
        h('ul', { className: 'links' }, ...q.related.map((r) => h('li', {}, h('strong', {}, `${deckLabel(r.deck)}: `), r.front)))));
    }
    return out;
  }

  async function answer(body) {
    if (busy) return;
    busy = true;
    const q = quiz.questions[index];
    try {
      quiz.questions[index] = await post(`/api/quizzes/${quiz.id}/questions/${q.position}/answer`, body);
      if (body.correct === undefined) {
        render();
        ($('mixed-correct') || $('mixed-next')).focus({ preventScroll: true });
        $('mixed-feedback').scrollIntoView({ block: 'nearest' });
      }
      return true;
    } catch (e) {
      $('mixed-error').textContent = e.message;
      return false;
    } finally {
      busy = false;
    }
  }

  async function next() {
    if (busy) return;
    const q = quiz.questions[index];
    if (q.state === 'open') return;
    // A short answer counts once its box has been settled.
    if (q.state === 'revealed' && !(await answer({ correct: $('mixed-correct').checked }))) return;
    if (index + 1 >= quiz.questions.length) return finish();
    index++;
    render();
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (!$('mixed-field')) $('mixed-prompt').focus({ preventScroll: true });
  }

  // --- Results -----------------------------------------------------------

  async function finish() {
    if (busy) return;
    busy = true;
    try {
      const result = await post(`/api/quizzes/${quiz.id}/finish`);
      remember(null);
      if (!result.answered) return ui.showScreen('setup');
      renderResults(result);
    } catch (e) {
      $('mixed-error').textContent = e.message;
    } finally {
      busy = false;
    }
  }

  function renderResults(result) {
    const skipped = result.total - result.answered;
    ui.showResults({
      score: result.score,
      detail: `${result.correct} of ${plural(result.answered, 'question')} right${skipped ? `, ${skipped} not answered` : ''}.`,
      // Weakest first.
      topics: result.topics.slice(0, 6).map((t) => h('li', {}, h('span', {}, t.tag),
        h('span', { className: 'muted' }, `${t.correct} of ${t.answered}`), ui.meter(Math.round((t.correct / t.answered) * 5), 5))),
      items: quiz.questions.filter((q) => q.state === 'answered').map((q) => ({
        cardId: q.card?.id, ...ui.verdict(q.correct), q: q.prompt, code: q.code, a: answerText(q), where: whereOf(q) + (q.bySocrates ? ', by Socrates' : ''),
      })),
    });
    ui.showAnkiReview(result.review);
  }

  const whereOf = (q) => (q.deck ? deckLabel(q.deck) : `Your notes: ${q.note}`);
  const answerText = (q) => (q.type === 'mc' ? q.options.find((o) => o.correct).text : q.type === 'tf' ? (q.answer === 'true' ? 'True' : 'False') : q.answer);

  // --- Wiring ------------------------------------------------------------

  $('quiz-start-btn').addEventListener('click', () => {
    const { deck, topic, note } = ui.getScope();
    const asked = { types: ui.chosenTypes(), count: ui.count() };
    if (note !== null) return start({ ...asked, note });
    return start({ ...asked, deck, tag: topic, connected: $('quiz-connected').checked });
  });
  $('mixed-next').addEventListener('click', next);
  $('mixed-end').addEventListener('click', finish);
  document.addEventListener('screenchange', (e) => { if (e.detail.screen === 'setup') offerResume(); });

  // Letters pick an option; Enter moves on through the focused button.
  document.addEventListener('keydown', (e) => {
    if (!$('mixed').classList.contains('active') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) {
      if (e.target.id === 'mixed-correct' && e.key === 'Enter') { e.preventDefault(); next(); }
      return;
    }
    const q = quiz?.questions[index];
    if (!q || q.state !== 'open' || q.type === 'short') return;
    const key = e.key.toUpperCase();
    const button = [...document.querySelectorAll('#mixed-answer .choice')].find((b) => b.querySelector('.choice-key').textContent === key);
    if (button) { e.preventDefault(); button.click(); }
  });

  window.MixedQuiz = { start };
  offerResume();
})();
