// The cards of the chosen subject, and what each one is linked to in other decks.

(function () {
  const { $, h, api, deckLabel, linkButton, topicButton, selectScope } = window.AnkiQuizzer;
  const FIRST = 8;
  let cards = [];
  let everything = false;

  function render() {
    const search = $('cards-search').value.trim().toLowerCase();
    const found = cards.filter((c) => !search || `${c.front}\n${c.back}\n${c.tags.join(' ')}`.toLowerCase().includes(search));
    const shown = everything ? found : found.slice(0, FIRST);
    $('cards-empty').textContent = search ? 'No card matches this search.' : 'No cards here.';
    $('cards-empty').classList.toggle('hidden', found.length > 0);
    $('cards-list').replaceChildren(...shown.map(cardRow));
    $('cards-more').textContent = `Show all ${found.length}`;
    $('cards-more').classList.toggle('hidden', shown.length === found.length);
  }

  function cardRow(card) {
    const links = h('div', { className: 'links' });
    const questions = h('div', {});
    const row = h('details', { className: 'row' },
      h('summary', {},
        h('span', { className: 'row-main' }, card.front || '(empty)'),
        h('span', { className: 'row-side' }, deckLabel(card.deck), card.due ? h('span', { className: 'due' }, 'due') : card.isNew ? h('span', { className: 'due fresh' }, 'new') : null)),
      h('div', { className: 'row-body' },
        h('p', { className: 'card-back' }, card.back || '(empty)'),
        card.tags.length ? h('div', { className: 'topics' }, ...card.tags.map((t) => topicButton(t, () => {
          selectScope({ deck: 'All', topic: t });
          $('subject-title').scrollIntoView({ block: 'start' });
        }))) : null,
        links, questions));
    row.addEventListener('toggle', async () => {
      if (!row.open || links.childElementCount) return;
      window.Socrates.showQuestions(questions, { card: card.id }, 'Questions by Socrates about this card');
      try {
        const { otherDecks } = await api(`/api/cards/${card.id}`);
        links.replaceChildren(otherDecks.length
          ? h('ul', {}, ...otherDecks.map((l) => {
            const jump = h('button', { type: 'button', className: 'link-jump' }, h('span', {}, h('strong', {}, `${deckLabel(l.deck)}: `), l.front, ` (${l.shared.join(', ')})`));
            jump.addEventListener('click', () => {
              selectScope({ deck: l.deck, topic: '' });
              $('subject-title').scrollIntoView({ block: 'start', behavior: 'smooth' });
            });
            return h('li', {}, jump);
          }))
          : h('p', {}, 'Not linked to cards in other decks.'));
      } catch (e) {
        links.textContent = `Could not load the links: ${e.message}`;
      }
    });
    return row;
  }

  document.addEventListener('scopechange', (e) => { cards = e.detail.cards; everything = false; render(); });
  $('cards-search').addEventListener('input', render);
  $('cards-more').addEventListener('click', () => { everything = true; render(); });
})();
