// A stand-in for Mission Control's /api/tutor. Tests play Socrates through say(), map() and finish().
const http = require('node:http');

async function startFakeMc() {
  const mc = { jobs: [], messages: [], state: 'live', result: null, refuse: null };
  const add = (role, kind, extra) => {
    const m = { seq: mc.messages.length + 1, role, kind, at: new Date().toISOString(), ...extra };
    mc.messages.push(m);
    return m;
  };
  mc.say = (text) => add('tutor', 'message', { text });
  mc.map = (skills) => add('tutor', 'map', { data: { skills } });
  mc.finish = (result, state = 'completed') => { mc.result = result; mc.state = state; };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://mc');
      const body = raw ? JSON.parse(raw) : null;
      const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (!req.headers.authorization) return send(401, { error: 'unauthorized' });
      if (req.method === 'POST' && /\/(sessions|questions)$/.test(url.pathname)) {
        if (mc.refuse) return send(mc.refuse.status, mc.refuse.body);
        mc.jobs.push({ path: url.pathname, body });
        return send(201, { taskId: `fake-task-${mc.jobs.length}`, state: 'queued', startedToday: 0, cap: 2 });
      }
      if (req.method === 'POST') return send(201, { message: add('student', 'message', { text: body.text }) });
      const after = Number(url.searchParams.get('after') || 0);
      const until = Date.now() + Math.min(Number(url.searchParams.get('wait') || 0) * 1000, 300);
      while (Date.now() < until && !mc.messages.some((m) => m.seq > after) && mc.state === 'live') await new Promise((r) => { setTimeout(r, 20); });
      const messages = mc.messages.filter((m) => m.seq > after);
      return send(200, { messages, cursor: mc.messages.length, idleMs: 0, session: { state: mc.state, title: 'Tutoring session' }, result: mc.state === 'completed' ? mc.result : null });
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  mc.env = { MC_API_URL: `http://127.0.0.1:${server.address().port}`, MC_TUTOR_SECRET: 'test-secret' };
  mc.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return mc;
}

module.exports = { startFakeMc };
