// Runs the real server in a child process with its own data folder.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function startApp(env, { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quizzer-test-')) } = {}) {
  // The app picks a free port itself and logs it. Picking one here first let two tests running at the same time get the same.
  const child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'server.js')], {
    env: { PATH: process.env.PATH, PORT: '0', DATA_DIR: dataDir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((r) => { child.once('exit', r); });
  const port = await new Promise((resolve, reject) => {
    let stdout = '';
    const fail = () => { child.kill('SIGKILL'); reject(new Error(`app did not start: ${stderr}`)); };
    const timer = setTimeout(fail, 20_000);
    child.stdout.on('data', (d) => {
      stdout += d;
      const found = /listening on :(\d+)/.exec(stdout);
      if (found) { clearTimeout(timer); resolve(found[1]); }
    });
    exited.then(() => { clearTimeout(timer); fail(); });
  });
  const base = `http://127.0.0.1:${port}`;
  const request = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, body: await res.json() };
  };
  return {
    base,
    dataDir,
    get: (url) => request('GET', url),
    post: (url, body = {}) => request('POST', url, body),
    async stop({ keepData = false } = {}) {
      child.kill('SIGKILL');
      await exited;
      if (!keepData) fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

module.exports = { startApp };
