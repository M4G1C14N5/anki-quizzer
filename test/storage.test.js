// The history and tutor state that used to be in files, and the backups.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { openDb } = require('../lib/db');
const history = require('../lib/history');
const { dailyBackup } = require('../lib/backup');
const { loadSavedSkills, getSessionMeta } = require('../lib/tutor');
const { startApp } = require('./helpers/app');
const { startFakeAnki } = require('./helpers/fake-anki');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'quizzer-storage-'));
const OLD = [
  { finishedAt: '2026-12-01T10:00:00.000Z', deck: 'UFW', mode: 'mc', answered: 2, score: 50, results: [{ id: 1, rating: 'good' }] },
  { finishedAt: '2026-12-02T10:00:00.000Z', deck: 'UFW', mode: 'tutor', sessionType: 'tutor', answered: 1 },
];
function oldFiles(dir) {
  fs.writeFileSync(path.join(dir, 'history.jsonl'), `${JSON.stringify(OLD[0])}\n{"cut off\n${JSON.stringify(OLD[1])}\n`);
  fs.writeFileSync(path.join(dir, 'tutor-skills.json'), JSON.stringify({ 'UFW::': { deck: 'UFW', tag: null, updatedAt: '2026-12-02', skills: [{ name: 'Rules', level: 3 }] } }));
  fs.writeFileSync(path.join(dir, 'tutor-sessions.json'), JSON.stringify({ 'task-1': { deck: 'UFW', applied: true, updatedAt: '2026-12-02' } }));
}

describe('import of the old files', () => {
  let dir; let db;
  before(() => { dir = tmp(); oldFiles(dir); db = openDb(path.join(dir, 'quizzer.db')); });
  after(() => { db.close(); fs.rmSync(dir, { recursive: true }); });

  it('takes over everything once, in order, and leaves the files alone', () => {
    const before = fs.readFileSync(path.join(dir, 'history.jsonl'), 'utf8');
    assert.deepEqual(history.importFiles(db, dir), { history: 2, unreadable: 1, skills: 1, sessions: 1 });
    assert.equal(history.importFiles(db, dir), null);
    const list = history.listEntries(db);
    assert.deepEqual(list.map((e) => e.mode), ['mc', 'tutor']);
    assert.deepEqual(history.getEntry(db, list[0].index).results, OLD[0].results);
    assert.deepEqual(history.lastEntry(db), OLD[1]);
    assert.deepEqual(loadSavedSkills(db, 'UFW', null), [{ name: 'Rules', level: 3 }]);
    assert.equal(getSessionMeta(db, 'task-1').applied, true);
    assert.equal(fs.readFileSync(path.join(dir, 'history.jsonl'), 'utf8'), before);
  });

  it('stops instead of starting empty when a file is damaged', () => {
    const bad = tmp();
    oldFiles(bad);
    fs.writeFileSync(path.join(bad, 'tutor-skills.json'), '{"UFW');
    const other = openDb(':memory:');
    assert.throws(() => history.importFiles(other, bad), SyntaxError);
    assert.deepEqual(history.listEntries(other), [], 'nothing half imported');
    fs.rmSync(bad, { recursive: true });
  });
});

describe('backups', () => {
  let fake; let app;
  before(async () => { fake = await startFakeAnki(); app = await startApp({ ANKI_URL: fake.url }); await app.get('/api/cards'); });
  after(async () => { await app.stop(); await fake.close(); });

  it('saves one copy a day and keeps the last 7', () => {
    const dir = tmp();
    const db = openDb(path.join(dir, 'quizzer.db'));
    const folder = path.join(dir, 'backups');
    for (let day = 1; day <= 9; day++) assert.ok(dailyBackup(db, folder, new Date(Date.UTC(2026, 11, day))));
    assert.equal(dailyBackup(db, folder, new Date(Date.UTC(2026, 11, 9, 20))), null);
    const files = fs.readdirSync(folder).sort();
    assert.equal(files.length, 7);
    assert.equal(files[0], 'quizzer-2026-12-03.db');
    db.close();
    fs.rmSync(dir, { recursive: true });
  });

  it('starts from a copy pulled over the network with everything in it', async () => {
    await app.post('/api/finish', { deck: 'UFW', results: [{ id: fake.cards[0].id, rating: 'good' }] });
    const dir = tmp();
    const env = { ...process.env, QUIZZER_URL: app.base, BACKUP_DIR: dir, KEEP: '2' };
    for (const d of ['2026-01-01', '2026-01-02']) fs.writeFileSync(path.join(dir, `quizzer-${d}.db`), 'old');
    const out = execFileSync(path.join(__dirname, '..', 'scripts', 'pull-backup.sh'), { env, encoding: 'utf8' });
    assert.match(out, new RegExp(`${fake.cards.length} cards, 1 history`));
    const [, newest, ...rest] = fs.readdirSync(dir).sort();
    assert.deepEqual(rest, []);

    const restored = tmp();
    fs.copyFileSync(path.join(dir, newest), path.join(restored, 'quizzer.db'));
    const second = await startApp({ ANKI_URL: fake.url }, { dataDir: restored });
    try {
      assert.equal((await second.get('/api/history')).body.count, 1);
      assert.equal((await second.get('/api/cards')).body.count, fake.cards.length);
    } finally { await second.stop(); fs.rmSync(dir, { recursive: true }); }
  });
});
