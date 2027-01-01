const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb } = require('../lib/db');
const { createAnki } = require('../lib/anki');
const { stripHtml } = require('../lib/text');
const store = require('../lib/cards');
const { startFakeAnki } = require('./helpers/fake-anki');
const { startApp } = require('./helpers/app');

describe('stripHtml', () => {
  it('keeps placeholders in angle brackets', () => {
    assert.equal(stripHtml('docker run -p <host_port>:<container_port> <image>'), 'docker run -p <host_port>:<container_port> <image>');
  });
  it('removes markup and keeps line breaks', () => {
    assert.equal(stripHtml('<div class="x">one</div><b>two</b><br/>three<img src="a.png">'), 'one\ntwo\nthree');
  });
  it('decodes entities once', () => {
    assert.equal(stripHtml('&lt;b&gt; &amp;lt; &#39;x&#x27; a &amp;&amp; b'), "<b> &lt; 'x' a && b");
  });
  it('handles empty values', () => {
    assert.equal(stripHtml(null), '');
  });
});

describe('openDb', () => {
  it('keeps data when opened again and refuses a newer schema', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quizzer-db-'));
    const file = path.join(dir, 'a.db');
    try {
      let db = openDb(file);
      db.exec("INSERT INTO meta VALUES ('k', 'v')");
      db.close();
      db = openDb(file);
      assert.equal(store.getMeta(db, 'k'), 'v');
      db.exec('PRAGMA user_version = 999');
      db.close();
      assert.throws(() => openDb(file), /newer than this version/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('card copy and links', () => {
  let fake; let db; let anki;
  const idOf = (front) => fake.cards.find((c) => c.front === front).id;

  beforeEach(async () => {
    fake = await startFakeAnki();
    db = openDb(':memory:');
    anki = createAnki({ url: fake.url, timeoutMs: 1000 });
  });
  afterEach(async () => { db.close(); await fake.close(); });

  const sync = async () => store.writeCards(db, await store.readCards(anki));

  it('copies cards with their tags, and never writes to Anki', async () => {
    assert.deepEqual(await sync(), { total: fake.cards.length, added: fake.cards.length, changed: 0, removed: 0 });
    const card = store.getCard(db, idOf('ssh user@host'));
    assert.deepEqual(card.tags, ['cli-basics', 'networking', 'ssh']);
    assert.equal(card.deck, 'Linux');
    assert.equal(store.listCards(db, { deck: 'Git' }).length, 4);
    assert.equal(store.listCards(db, { tag: 'firewall-concepts' }).length, 3);
    assert.deepEqual(fake.writes(), []);
  });

  it('includes subdecks but not decks that only start with the same letters', async () => {
    fake.cards[0].deck = 'Git::Advanced';
    fake.cards[1].deck = 'Github';
    await sync();
    assert.equal(store.listCards(db, { deck: 'Git' }).length, 5);
  });

  it('follows edits, deletions and cards that come back', async () => {
    await sync();
    const [gone] = fake.cards.splice(0, 1);
    fake.cards[0].back = 'Something else';
    assert.deepEqual(await sync(), { total: fake.cards.length, added: 0, changed: 1, removed: 1 });
    assert.equal(store.getCard(db, gone.id), null);
    fake.cards.push(gone);
    assert.equal((await sync()).added, 1);
    assert.equal(store.getCard(db, gone.id).front, 'pwd');
  });

  it('refuses to empty the copy when Anki returns no cards', async () => {
    await sync();
    const { length } = fake.cards;
    fake.cards = [];
    await assert.rejects(sync, /returned no cards/);
    assert.equal(store.listCards(db).length, length);
  });

  it('counts rare tags more than common ones', async () => {
    await sync();
    const weight = Object.fromEntries(store.listTags(db).map((t) => [t.tag, t.weight]));
    assert.ok(weight['docker-networking'] > weight['cli-basics']);
    assert.ok(Math.abs(weight['docker-networking'] - Math.log(fake.cards.length / 2)) < 1e-9);
  });

  it('links cards across decks, strongest first', async () => {
    await sync();
    const id = idOf("What does Docker port mapping '3001:3000' mean?");
    const [first, second] = store.linkedCards(db, id, { otherDecks: true });
    assert.equal(first.front, 'What is the DOCKER-USER chain?');
    assert.deepEqual(first.shared, ['docker-networking', 'firewall-concepts']);
    assert.equal(second.front, 'What is UFW?');
    assert.ok(first.strength > second.strength);
    const topic = store.listTags(db, { deck: 'Docker' }).find((t) => t.tag === 'firewall-concepts');
    assert.deepEqual(topic.decks, ['Docker', 'UFW']);
  });

  it('shares one sync between callers and falls back to the last copy', async () => {
    let time = 0;
    const s = store.createSync({ db, anki, maxAgeMs: 1000, now: () => time });
    await Promise.all([s.ensureFresh(), s.ensureFresh()]);
    assert.equal(fake.calls.filter((c) => c.action === 'notesInfo').length, 1);
    await s.ensureFresh();
    assert.equal(fake.calls.filter((c) => c.action === 'notesInfo').length, 1);
    fake.down = true;
    time = 5000;
    assert.equal((await s.ensureFresh()).stale, true);
  });

  it('fails when Anki is down and there is no copy yet', async () => {
    fake.down = true;
    await assert.rejects(store.createSync({ db, anki }).ensureFresh(), { code: 'ANKI_UNREACHABLE' });
  });
});

describe('what is up for review', () => {
  const card = (id, kind) => ({ id, due: kind === 'due', isNew: kind === 'new' });
  const ids = (cards, count) => store.upForReview(cards, count).map((c) => c.id);
  const deck = [card(1, 'later'), card(2, 'new'), card(3, 'due'), card(4, 'later'), card(5, 'due'), card(6, 'new')];

  it('takes due cards, then new ones, and never a card planned for later', () => {
    assert.deepEqual(ids(deck, 10), [3, 5, 2, 6]);
    assert.deepEqual(ids(deck, 3), [3, 5, 2]);
    assert.deepEqual(ids(deck, 1), [3]);
  });

  it('offers the other cards as extra practice when nothing is due or new', () => {
    assert.deepEqual(ids([card(1, 'later'), card(4, 'later')], 10), [1, 4]);
    assert.deepEqual(ids([], 10), []);
  });
});

describe('card routes', () => {
  it('serve cards, links and topics, also after a restart with Anki down', async () => {
    const fake = await startFakeAnki();
    let app = await startApp({ ANKI_URL: fake.url });
    try {
      const list = await app.get('/api/cards?deck=UFW');
      assert.equal(list.body.count, 4);
      const one = await app.get(`/api/cards/${list.body.cards[0].id}`);
      assert.ok(one.body.links.some((l) => l.deck === 'Docker'));
      assert.equal((await app.get('/api/cards/5')).status, 404);
      const { topics } = (await app.get('/api/topics')).body;
      assert.deepEqual(topics.find((t) => t.tag === 'docker-networking').decks, ['Docker', 'UFW']);

      await app.stop({ keepData: true });
      fake.down = true;
      app = await startApp({ ANKI_URL: fake.url }, { dataDir: app.dataDir });
      const offline = await app.get('/api/cards');
      assert.equal(offline.status, 200);
      assert.equal(offline.body.stale, true);
      assert.equal(offline.body.count, fake.cards.length);
      assert.deepEqual(fake.writes(), []);
    } finally {
      await app.stop();
      await fake.close();
    }
  });
});
