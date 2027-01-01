// Copies of the database. VACUUM INTO makes a complete, consistent file while the app is running.

const fs = require('fs');
const path = require('path');

const KEEP = 7;
const HOUR = 3_600_000;

function copyTo(db, file) {
  const tmp = `${file}.tmp`;
  fs.rmSync(tmp, { force: true });
  db.prepare('VACUUM INTO ?').run(tmp);
  fs.renameSync(tmp, file); // a half-written copy never gets the real name
  return file;
}

// One copy a day, the last KEEP days. Returns the file, or null if today's is already there.
function dailyBackup(db, dir, now = new Date()) {
  const file = path.join(dir, `quizzer-${now.toISOString().slice(0, 10)}.db`);
  if (fs.existsSync(file)) return null;
  fs.mkdirSync(dir, { recursive: true });
  copyTo(db, file);
  const copies = fs.readdirSync(dir).filter((f) => /^quizzer-\d{4}-\d\d-\d\d\.db$/.test(f)).sort();
  for (const old of copies.slice(0, -KEEP)) fs.rmSync(path.join(dir, old));
  return file;
}

function startBackups(db, dir) {
  const run = () => {
    try {
      const file = dailyBackup(db, dir);
      if (file) console.log(`[backup] saved ${file}`);
    } catch (e) {
      console.error(`[backup] failed: ${e.message}`);
    }
  };
  run();
  setInterval(run, HOUR).unref();
}

module.exports = { copyTo, dailyBackup, startBackups };
