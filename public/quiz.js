// The Quiz screen: multiple choice, true/false and short answers from the question bank.
// The server grades; this file only shows. Nothing here writes to Anki (see showAnkiReview in app.js).

(function () {
  const $ = (id) => document.getElementById(id);
  const ui = window.AnkiQuizzer;
  const STORAGE_KEY = 'quizzer.openQuiz';
  const TYPE_NAMES = { mc: 'Multiple choice', tf: 'True or false', short: 'Short answer' };

  let quiz = null;
  let index = 0;
  let busy = false;

  // Text is always set as text, so card content can not add markup.
  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k in el) el[k] = v;
      else el.setAttribute(k, v);
    }
    el.append(...children.filter((c) => c !== null && c !== undefined));
    return el;
  }

  const post = (path, body = {}) => ui.api(path, { method: 'POST', body: JSON.stringify(body) });
  const remember = (id) => { try { if (id) localStorage.setItem(STORAGE_KEY, id); else localStorage.removeItem(STORAGE_KEY); } catch { /* private mode */ } };
  const remembered = () => { try { return localStorage.getItem(STORAGE_KEY); } catch { return null; } };
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  // --- Setup -------------------------------------------------------------

  async function loadTopics() {
    const deck = ui.getSelectedDeck();
    const select = $('quiz-topic');
    const before = select.value;
    try {
      const { topics } = await ui.api(`/api/topics?deck=${encodeURIComponent(deck || 'All')}`);
      if (deck !== ui.getSelectedDeck()) return; // another deck was picked meanwhile
      select.replaceChildren(new Option('All topics', ''), ...topics.map((t) => new Option(
        t.decks.length > 1 ? `${t.tag} (in ${t.decks.join(', ')})` : t.tag, t.tag,
      )));
      select.value = topics.some((t) => t.tag === before) ? before : '';
    } catch { /* the deck list already shows that Anki is unreachable */ }
    updateSetup();
  }

  const chosenTypes = () => [...document.querySelectorAll('input[name="question-type"]:checked')].map((c) => c.value);

  function updateSetup() {
    const oneDeck = ui.getSelectedDeck() && ui.getSelectedDeck() !== 'All';
    // A topic or "all decks" already spans decks.
    $('quiz-connected-row').classList.toggle('hidden', !oneDeck || Boolean($('quiz-topic').value));
    $('quiz-count-value').textContent = $('quiz-count').value;
    $('quiz-start-btn').disabled = busy || !chosenTypes().length;
    $('quiz-type-hint').classList.toggle('hidden', chosenTypes().length > 0);
  }

  function showSetupError(message) {
    $('quiz-start-error').textContent = message;
    $('quiz-start-error').classList.toggle('hidden', !message);
  }

  async function offerResume() {
    $('quiz-resume').classList.add('hidden');
    const id = remembered();
    if (!id) return;
    try {
      const saved = await ui.api(`/api/quizzes/${encodeURIComponent(id)}`);
      if (saved.finishedAt) return remember(null);
      const done = saved.questions.filter((q) => q.state === 'answered').length;
      $('quiz-resume-text').textContent = `You have an open quiz: ${done} of ${saved.questions.length} answered.`;
      $('quiz-resume').classList.remove('hidden');
    } catch (e) {
      if (e.status === 404) remember(null);
    }
  }

  async function start(scope) {
    if (busy) return;
    busy = true;
    showSetupError('');
    updateSetup();
    try {
      open(await post('/api/quizzes', scope));
      remember(quiz.id);
    } catch (e) {
      ui.showSection('quiz');
      showSetupError(e.message);
    } finally {
      busy = false;
      updateSetup();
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
    $('mixed-deck').textContent = q.deck;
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
    return [h('div', { className: q.type === 'tf' ? 'mc-options tf-options' : 'mc-options' }, ...options.map((o) => {
      const answered = q.state === 'answered';
      const mark = !answered ? '' : (o.correct ? ' correct' : (o.key === q.response ? ' incorrect' : ' dim'));
      const button = h('button', { type: 'button', className: `mc-option${mark}`, disabled: answered },
        h('span', { className: 'mc-letter' }, q.type === 'tf' ? o.text[0] : o.key),
        h('span', { className: 'mc-text' }, o.text,
          answered && o.explanation ? h('span', { className: 'option-note' }, o.explanation) : null));
      button.dataset.key = o.key;
      button.addEventListener('click', () => answer({ choice: o.key }));
      return button;
    }))];
  }

  function shortAnswer(q) {
    if (q.state !== 'open') {
      return [h('div', { className: 'own-answer' },
        h('span', { className: 'own-answer-label' }, 'Your answer'),
        h('p', { className: q.skill === 'write-command' ? 'mono' : '' }, q.response || 'No answer given'))];
    }
    const command = q.skill === 'write-command';
    const field = command
      ? h('input', { type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: false, className: 'answer-field mono' })
      : h('textarea', { rows: 3, className: 'answer-field' });
    field.id = 'mixed-field';
    const form = h('form', { className: 'answer-form' },
      h('label', { htmlFor: 'mixed-field' }, command ? 'Write the command' : 'Your answer'),
      field,
      h('button', { type: 'submit', className: 'btn-primary' }, 'Check answer'));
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
      out.push(h('div', { className: 'model-answer' },
        h('span', { className: 'own-answer-label' }, 'Answer from your card'),
        h('p', { className: command ? 'mono' : '' }, q.answer)));
      const box = h('input', { type: 'checkbox', id: 'mixed-correct', checked: q.state === 'answered' ? q.correct : q.suggested === true, disabled: q.state === 'answered' });
      out.push(h('label', { className: 'self-check' }, box, h('span', {}, 'I got this right')));
      if (command) {
        out.push(h('p', { className: 'muted small' }, q.suggested
          ? 'Your command matches the card, so this is ticked for you.'
          : 'Your command is not the same as the card. Tick the box if it still works.'));
      }
    } else {
      out.push(h('p', { className: `mc-feedback ${q.correct ? 'ok' : 'bad'}` }, q.correct ? 'Correct' : 'Not correct'));
    }
    if (q.explanation) out.push(h('p', { className: 'explanation' }, q.explanation));
    if (q.related?.length) {
      out.push(h('details', { className: 'related' },
        h('summary', {}, `Same topic in other decks (${q.related.length})`),
        h('ul', {}, ...q.related.map((r) => h('li', {}, h('strong', {}, r.deck), ` ${r.front}`)))));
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
      if (!result.answered) return ui.showSection('quiz');
      renderResults(result);
    } catch (e) {
      $('mixed-error').textContent = e.message;
    } finally {
      busy = false;
    }
  }

  function renderResults(result) {
    ui.hideAnkiReview();
    ui.showScreen('results');
    $('score-big').textContent = `${result.score}%`;
    ui.setSvgRing($('results-ring-fg'), result.score, 314.16);
    const skipped = result.total - result.answered;
    $('score-detail').textContent = `${result.correct} of ${plural(result.answered, 'question')} right${skipped ? `, ${skipped} not answered` : ''}`;
    $('schedule-status').textContent = 'Saved to history.';

    $('breakdown-title').textContent = 'Topics, weakest first';
    $('breakdown').replaceChildren(h('ul', { className: 'topic-scores' }, ...result.topics.slice(0, 8).map((t) => h('li', {},
      h('span', {}, t.tag), h('span', { className: 'muted' }, `${t.correct} of ${t.answered}`),
      h('span', { className: 'bar-track' }, h('span', { className: `bar-fill ${t.correct === t.answered ? 'good' : 'hard'}`, style: `width:${(t.correct / t.answered) * 100}%` }))))));

    $('card-list').replaceChildren(...quiz.questions.filter((q) => q.state === 'answered').map((q) => {
      const li = h('li', {},
        h('div', { className: `rating-tag ${q.correct ? 'good' : 'again'}` }, q.correct ? 'Right' : 'Wrong'),
        h('div', {},
          h('div', { className: 'q' }, q.prompt),
          q.code ? h('pre', { className: 'result-code' }, q.code) : null,
          h('div', { className: 'a' }, answerText(q)),
          h('div', { className: 'meta-line' }, `${TYPE_NAMES[q.type]}, ${q.deck}`)));
      li.dataset.cardId = q.card.id;
      return li;
    }));
    ui.showAnkiReview(result.review);
  }

  const answerText = (q) => (q.type === 'mc' ? q.options.find((o) => o.correct).text : q.type === 'tf' ? (q.answer === 'true' ? 'True' : 'False') : q.answer);

  // --- Wiring ------------------------------------------------------------

  $('quiz-start-btn').addEventListener('click', () => start({
    deck: ui.getSelectedDeck(),
    tag: $('quiz-topic').value,
    types: chosenTypes(),
    count: Number($('quiz-count').value),
    connected: $('quiz-connected').checked,
  }));
  $('quiz-resume-btn').addEventListener('click', async () => {
    try { open(await ui.api(`/api/quizzes/${encodeURIComponent(remembered())}`)); } catch (e) { showSetupError(e.message); }
  });
  $('mixed-next').addEventListener('click', next);
  $('mixed-end').addEventListener('click', finish);
  $('quiz-topic').addEventListener('change', updateSetup);
  $('quiz-count').addEventListener('input', updateSetup);
  for (const c of document.querySelectorAll('input[name="question-type"]')) c.addEventListener('change', updateSetup);
  for (const name of ['decksloaded', 'deckselected']) document.addEventListener(name, loadTopics);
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
    const button = [...document.querySelectorAll('#mixed-answer .mc-option')].find((b) => b.querySelector('.mc-letter').textContent === key);
    if (button) { e.preventDefault(); button.click(); }
  });

  window.MixedQuiz = { start };
  offerResume();
})();
