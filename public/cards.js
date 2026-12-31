// The Cards screen: browse the cards of a deck or topic, and see what they are linked to in other decks.

(function () {
  const $ = (id) => document.getElementById(id);
  const ui = window.AnkiQuizzer;
  const { h } = ui;

  let cards = [];

  async function load() {
    const deck = ui.getSelectedDeck() || 'All';
    const tag = $('cards-topic').value;
    try {
      const data = await ui.api(`/api/cards?deck=${encodeURIComponent(deck)}&tag=${encodeURIComponent(tag)}`);
      if (deck !== (ui.getSelectedDeck() || 'All') || tag !== $('cards-topic').value) return; // changed meanwhile
      cards = data.cards;
      $('cards-stale').classList.toggle('hidden', !data.stale);
      render();
    } catch (e) {
      cards = [];
      $('cards-list').replaceChildren();
      $('cards-summary').textContent = `Could not load the cards: ${e.message}`;
    }
  }

  function render() {
    const search = $('cards-search').value.trim().toLowerCase();
    const shown = cards.filter((c) => !search || `${c.front}\n${c.back}\n${c.tags.join(' ')}`.toLowerCase().includes(search));
    const due = shown.filter((c) => c.due).length;
    $('cards-summary').textContent = shown.length
      ? `${shown.length} card${shown.length === 1 ? '' : 's'}${due ? `, ${due} due` : ''}`
      : (search ? 'No card matches this search.' : 'No cards here. Pick another deck or topic.');
    $('cards-list').replaceChildren(...shown.map(cardRow));
  }

  const topicButton = (tag) => {
    const b = h('button', { type: 'button', className: 'topic-chip', title: `All cards about ${tag}` }, tag);
    b.addEventListener('click', () => showTopic(tag));
    return b;
  };

  function cardRow(card) {
    const links = h('div', { className: 'card-links' });
    const row = h('details', { className: 'browse-card' },
      h('summary', {},
        h('span', { className: 'browse-front' }, card.front || '(empty)'),
        h('span', { className: 'browse-meta' }, card.deck, card.due ? h('strong', {}, 'due') : null)),
      h('div', { className: 'browse-body' },
        h('p', { className: 'browse-back' }, card.back || '(empty)'),
        card.tags.length ? h('div', { className: 'topic-chips' }, ...card.tags.map(topicButton)) : null,
        links));
    row.addEventListener('toggle', async () => {
      if (!row.open || links.childElementCount) return;
      try {
        const data = await ui.api(`/api/cards/${card.id}`);
        const others = data.otherDecks;
        links.replaceChildren(h('h4', {}, others.length ? 'Linked in other decks' : 'No links to other decks'),
          ...(others.length ? [h('ul', {}, ...others.map((l) => h('li', {},
            h('strong', {}, l.deck), ` ${l.front} `, h('span', { className: 'muted' }, `(${l.shared.join(', ')})`))))] : []));
      } catch (e) {
        links.textContent = `Could not load the links: ${e.message}`;
      }
    });
    return row;
  }

  // A topic across every deck.
  async function showTopic(tag) {
    ui.selectDeck('All');
    await ui.loadTopics();
    $('cards-topic').value = tag;
    $('cards-search').value = '';
    await load();
    $('config-title').scrollIntoView({ block: 'center' });
  }

  document.addEventListener('topicsloaded', load);
  $('cards-topic').addEventListener('change', load);
  $('cards-search').addEventListener('input', render);
})();
