// Finished quizzes, rounds of cards and tutoring sessions, oldest first.

const fs = require('fs');
const path = require('path');
const { transaction } = require('./db');
const { getMeta, setMeta } = require('./cards');

function addEntry(db, entry) {
  db.prepare('INSERT INTO history (finished_at, entry) VALUES (?, ?)').run(entry.finishedAt || '', JSON.stringify(entry));
}

// Without the questions and answers, which can be long.
function listEntries(db) {
  return db.prepare('SELECT id, entry FROM history ORDER BY id').all().map(({ id, entry }) => {
    const e = JSON.parse(entry);
    return {
      index: id,
      finishedAt: e.finishedAt,
      deck: e.deck,
      mode: e.mode,
      sessionType: e.sessionType || 'daily',
      requested: e.requested,
      answered: e.answered,
      score: e.score,
      byRating: e.byRating,
    };
  });
}

function getEntry(db, id) {
  const row = db.prepare('SELECT id, entry FROM history WHERE id = ?').get(id);
  return row ? { index: row.id, ...JSON.parse(row.entry) } : null;
}

const lastEntry = (db) => {
  const row = db.prepare('SELECT entry FROM history ORDER BY id DESC LIMIT 1').get();
  return row ? JSON.parse(row.entry) : null;
};

// The app used to keep these in files. They are read once; the files stay as they were.
function importFiles(db, dataDir) {
  if (getMeta(db, 'files_imported')) return null;
  const read = (name) => {
    try { return fs.readFileSync(path.join(dataDir, name), 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return '';
      throw e;
    }
  };
  // A file that is there but can not be read stops the start: better than losing it quietly.
  const json = (name) => JSON.parse(read(name) || '{}');
  return transaction(db, () => {
    const counts = { history: 0, unreadable: 0, skills: 0, sessions: 0 };
    for (const line of read('history.jsonl').split('\n').filter((l) => l.trim())) {
      try { addEntry(db, JSON.parse(line)); counts.history++; } catch { counts.unreadable++; }
    }
    const put = db.prepare('INSERT OR REPLACE INTO tutor_state (kind, key, value, updated_at) VALUES (?, ?, ?, ?)');
    for (const [kind, name] of [['skills', 'tutor-skills.json'], ['sessions', 'tutor-sessions.json']]) {
      for (const [key, value] of Object.entries(json(name))) {
        put.run(kind, key, JSON.stringify(value), value.updatedAt || '');
        counts[kind]++;
      }
    }
    setMeta(db, 'files_imported', new Date().toISOString());
    return counts;
  });
}

module.exports = { addEntry, listEntries, getEntry, lastEntry, importFiles };
