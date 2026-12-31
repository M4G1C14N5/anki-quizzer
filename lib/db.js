// SQLite storage. The only file that knows which SQLite driver is used (see docs/adr/0001).

const { DatabaseSync } = require('node:sqlite');

// Append only: each entry runs once, in order. Never edit one that has been released.
const MIGRATIONS = [
  `
  CREATE TABLE cards (
    id           INTEGER PRIMARY KEY,   -- Anki card id
    note_id      INTEGER NOT NULL,
    deck         TEXT NOT NULL,
    front        TEXT NOT NULL,
    back         TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    interval     INTEGER NOT NULL DEFAULT 0,
    factor       INTEGER NOT NULL DEFAULT 0,
    reps         INTEGER NOT NULL DEFAULT 0,
    lapses       INTEGER NOT NULL DEFAULT 0,
    is_due       INTEGER NOT NULL DEFAULT 0,
    deleted_at   TEXT
  ) STRICT;
  CREATE INDEX cards_deck ON cards(deck) WHERE deleted_at IS NULL;

  CREATE TABLE card_tags (
    card_id INTEGER NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    tag     TEXT NOT NULL,
    PRIMARY KEY (card_id, tag)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX card_tags_tag ON card_tags(tag);

  CREATE TABLE tag_stats (
    tag        TEXT PRIMARY KEY,
    card_count INTEGER NOT NULL,
    deck_count INTEGER NOT NULL,
    weight     REAL NOT NULL            -- ln(cards / cards with this tag)
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  `,
];

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const { user_version: current } = db.prepare('PRAGMA user_version').get();
  if (current > MIGRATIONS.length) {
    db.close();
    throw new Error(`${file} is at schema ${current}, newer than this version of the app (${MIGRATIONS.length}).`);
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
  return db;
}

module.exports = { openDb, transaction };
