// SQLite storage. The only file that knows which SQLite driver is used (see docs/adr/0001).

const fs = require('node:fs');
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
  `
  CREATE TABLE questions (
    id          INTEGER PRIMARY KEY,
    key         TEXT NOT NULL UNIQUE,   -- hash of the content, so the same question is stored once
    card_id     INTEGER NOT NULL REFERENCES cards(id),   -- the card being tested
    slot        TEXT NOT NULL,          -- which question about the card, e.g. 'mc:what:1'
    type        TEXT NOT NULL CHECK (type IN ('mc', 'tf', 'short')),
    skill       TEXT NOT NULL,
    source      TEXT NOT NULL CHECK (source IN ('card', 'llm')),
    prompt      TEXT NOT NULL,
    code        TEXT,
    options     TEXT,                   -- JSON [{text, correct, explanation?}], mc only
    answer      TEXT NOT NULL,
    explanation TEXT,
    status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
    created_at  TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX questions_active_slot ON questions(card_id, slot) WHERE status = 'active';

  -- Every card a question takes text from, as it was then.
  CREATE TABLE question_cards (
    question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
    card_id     INTEGER NOT NULL REFERENCES cards(id),
    card_hash   TEXT NOT NULL,
    PRIMARY KEY (question_id, card_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX question_cards_card ON question_cards(card_id);

  CREATE TABLE quizzes (
    id          INTEGER PRIMARY KEY,
    scope       TEXT NOT NULL,          -- JSON {deck, tag, types, connected}
    created_at  TEXT NOT NULL,
    finished_at TEXT
  ) STRICT;

  CREATE TABLE quiz_questions (
    quiz_id      INTEGER NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
    position     INTEGER NOT NULL,
    question_id  INTEGER NOT NULL REFERENCES questions(id),
    option_order TEXT,                  -- JSON list of indexes into questions.options
    via          TEXT,                  -- JSON list of tags, if it came in through a link
    response     TEXT,
    revealed_at  TEXT,                  -- short answers: when the answer was shown
    correct      INTEGER,
    answered_at  TEXT,
    PRIMARY KEY (quiz_id, position)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX quiz_questions_question ON quiz_questions(question_id);
  `,
  `
  CREATE TABLE reviews (
    id           INTEGER PRIMARY KEY,
    quiz_id      INTEGER UNIQUE REFERENCES quizzes(id) ON DELETE CASCADE,
    proposed     TEXT NOT NULL,         -- JSON [{cardId, rating, early}]
    created_at   TEXT NOT NULL,
    confirmed    TEXT,                  -- the ratings Tom confirmed; nothing is written to Anki before that
    confirmed_at TEXT,
    result       TEXT                   -- JSON {scheduled, failures, next}
  ) STRICT;
  `,
  // Questions by Socrates, from cards or from pasted notes. SQLite can not relax a column, so `questions` is rebuilt.
  `
  CREATE TABLE notes (
    id         INTEGER PRIMARY KEY,
    title      TEXT NOT NULL,
    goal       TEXT,
    text       TEXT NOT NULL,           -- emptied when the notes are removed
    created_at TEXT NOT NULL,
    deleted_at TEXT
  ) STRICT;

  CREATE TABLE questions_new (
    id          INTEGER PRIMARY KEY,
    key         TEXT NOT NULL UNIQUE,   -- hash of the content, so the same question is stored once
    card_id     INTEGER REFERENCES cards(id),   -- the card being tested, or
    note_id     INTEGER REFERENCES notes(id),   -- the notes it was made from
    slot        TEXT NOT NULL,          -- which question about the card, e.g. 'mc:what:1'
    type        TEXT NOT NULL CHECK (type IN ('mc', 'tf', 'short')),
    skill       TEXT NOT NULL,
    source      TEXT NOT NULL CHECK (source IN ('card', 'socrates')),
    prompt      TEXT NOT NULL,
    code        TEXT,
    options     TEXT,                   -- JSON [{text, correct, explanation?}], mc only
    answer      TEXT NOT NULL,
    explanation TEXT,
    passage     TEXT,                   -- the part of the notes that holds the answer
    status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired', 'removed')),
    created_at  TEXT NOT NULL,
    CHECK ((card_id IS NULL) <> (note_id IS NULL))
  ) STRICT;
  INSERT INTO questions_new (id, key, card_id, slot, type, skill, source, prompt, code, options, answer, explanation, status, created_at)
    SELECT id, key, card_id, slot, type, skill, CASE source WHEN 'llm' THEN 'socrates' ELSE source END, prompt, code, options, answer,
           explanation, status, created_at FROM questions;
  DROP TABLE questions;
  ALTER TABLE questions_new RENAME TO questions;
  CREATE UNIQUE INDEX questions_active_slot ON questions(card_id, slot) WHERE status = 'active';
  CREATE INDEX questions_note ON questions(note_id) WHERE note_id IS NOT NULL;

  CREATE TABLE question_jobs (
    id          INTEGER PRIMARY KEY,
    task_id     TEXT NOT NULL UNIQUE,   -- the task in Mission Control
    note_id     INTEGER REFERENCES notes(id),
    cards       TEXT,                   -- JSON [{id, hash}], the cards that were sent
    created_at  TEXT NOT NULL,
    finished_at TEXT,
    added       INTEGER NOT NULL DEFAULT 0,
    error       TEXT
  ) STRICT;
  `,
  // What used to be in files: history.jsonl, tutor-skills.json and tutor-sessions.json (see lib/history.js).
  `
  CREATE TABLE history (
    id          INTEGER PRIMARY KEY,
    finished_at TEXT NOT NULL,
    entry       TEXT NOT NULL           -- JSON, the shape depends on its mode
  ) STRICT;

  CREATE TABLE tutor_state (
    kind       TEXT NOT NULL CHECK (kind IN ('skills', 'sessions')),
    key        TEXT NOT NULL,           -- deck::tag, or the task in Mission Control
    value      TEXT NOT NULL,           -- JSON
    updated_at TEXT NOT NULL,
    PRIMARY KEY (kind, key)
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
  // Foreign keys stay off while migrating: dropping a table that is being rebuilt would delete the rows that point to it.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;');
  const { user_version: current } = db.prepare('PRAGMA user_version').get();
  if (current > MIGRATIONS.length) {
    db.close();
    throw new Error(`${file} is at schema ${current}, newer than this version of the app (${MIGRATIONS.length}).`);
  }
  // A copy from before the upgrade, next to the original: quizzer.db.v3
  const copy = `${file}.v${current}`;
  if (current > 0 && current < MIGRATIONS.length && file !== ':memory:' && !fs.existsSync(copy)) {
    db.prepare('VACUUM INTO ?').run(copy);
    console.log(`[db] saved ${copy} before upgrading`);
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]);
      const broken = db.prepare('PRAGMA foreign_key_check').all();
      if (broken.length) throw new Error(`Migration ${v + 1} would break ${broken.length} reference(s) in ${file}.`);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

module.exports = { openDb, transaction, MIGRATIONS };
