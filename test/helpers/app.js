// Runs the real server in a child process with its own data folder.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function startApp(env, { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quizzer-test-')) } = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'server.js')], {
    env: { PATH: process.env.PATH, PORT: String(port), DATA_DIR: dataDir, ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((r) => { child.once('exit', r); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try { await fetch(`${base}/api/health`); break; } catch (e) {
      if (i > 100 || child.exitCode !== null) throw new Error(`app did not start: ${stderr}`, { cause: e });
      await new Promise((r) => { setTimeout(r, 50); });
    }
  }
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
