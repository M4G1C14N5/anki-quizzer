const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tutorLib = require('../lib/tutor');

const WRITES = ['answerCards', 'setDueDate', 'setEaseFactors', 'addNote'];

describe('lib/tutor pure helpers', () => {
  it('builds Anki queries for deck, tag, and deck+tag', () => {
    assert.deepEqual(tutorLib.buildCardQuery({ deck: 'UFW', tag: '' }), {
      query: 'deck:"UFW"',
      label: 'UFW',
      deckName: 'UFW',
      tag: null,
    });
    assert.deepEqual(tutorLib.buildCardQuery({ deck: 'UFW', tag: 'firewall-concepts' }), {
      query: 'deck:"UFW" tag:"firewall-concepts"',
      label: 'UFW (#firewall-concepts)',
      deckName: 'UFW',
      tag: 'firewall-concepts',
    });
    assert.deepEqual(tutorLib.buildCardQuery({ deck: 'All', tag: 'docker' }), {
      query: 'tag:"docker"',
      label: '#docker',
      deckName: 'All',
      tag: 'docker',
    });
    const empty = tutorLib.buildCardQuery({ deck: 'All', tag: '' });
    assert.ok(empty.error);
  });

  it('fits cards within context budget and deduplicates/cleans', () => {
    const raw = [
      { id: 1, front: 'Q1', back: 'A1' },
      { id: 1, front: 'Duplicate', back: 'Dup' },
      { id: 2, front: '   ', back: 'Empty front' },
      { id: 3, front: 'Q3'.repeat(200), back: 'A3'.repeat(200) },
      { id: 4, front: 'Q4'.repeat(200), back: 'A4'.repeat(200) },
    ];
    const fit = tutorLib.fitCardsToContextBudget({
      deckLabel: 'Test',
      target: 4,
      skills: [{ name: 'Basics', level: 2 }],
      rawCards: raw,
      maxContextChars: 1200,
    });
    assert.equal(fit.totalAvailable, 3);
    assert.equal(fit.truncated, true);
    assert.equal(fit.cards.length, 2);
    assert.equal(fit.cards[0].id, 1);
    assert.equal(fit.cards[1].id, 3);
  });

  it('validates apply payload strictly', () => {
    const ok = tutorLib.validateApplyPayload({
      ratings: [{ cardId: 1001, ease: 3 }, { cardId: 1002, ease: 1 }],
      newCards: [{ front: 'What is NAT?', back: 'Network Address Translation', tags: ['net work'], deckName: 'Linux' }],
      skills: [{ name: 'Firewall', level: 4 }],
    });
    assert.equal(ok.error, undefined);
    assert.equal(ok.ratings.length, 2);
    assert.equal(ok.ratings[0].rating, 'good');
    assert.equal(ok.ratings[1].rating, 'again');
    assert.deepEqual(ok.newCards[0].tags, ['net-work']);

    assert.ok(tutorLib.validateApplyPayload({ ratings: [{ cardId: 1001, ease: 5 }] }).error);
    assert.ok(tutorLib.validateApplyPayload({ newCards: [{ front: 'F', back: 'B', deckName: 'All' }] }).error);
  });

  it('persists and loads saved skills per deck/tag scope', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quizzer-tutor-unit-'));
    try {
      await tutorLib.saveSkills(tmpDir, 'UFW', 'firewall-concepts', [
        { name: 'Default policies', level: 4 },
        { name: 'Rule order', level: 3 },
      ]);
      const loaded = await tutorLib.loadSavedSkills(tmpDir, 'UFW', 'firewall-concepts');
      assert.deepEqual(loaded, [
        { name: 'Default policies', level: 4 },
        { name: 'Rule order', level: 3 },
      ]);
      const other = await tutorLib.loadSavedSkills(tmpDir, 'UFW', null);
      assert.deepEqual(other, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Express server tutor proxy + confirmation-only Anki writes', () => {
  let ankiServer;
  let mcServer;
  let appServer;
  let appBaseUrl;
  let tmpDataDir;

  const ankiCalls = [];
  const mcState = {
    startedSessions: [],
    messages: [],
    result: null,
    sessionStatus: 'active',
    state: 'live',
    conflictTaskId: null,
  };

  function listen(server) {
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
  }

  before(async () => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quizzer-tutor-int-'));

    // Mock AnkiConnect
    ankiServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        ankiCalls.push(parsed);
        let result = null;
        switch (parsed.action) {
          case 'version':
            result = 6;
            break;
          case 'deckNames':
            result = ['UFW', 'Docker'];
            break;
          case 'getTags':
            result = ['firewall-concepts', 'docker-basics'];
            break;
          case 'findNotes':
            result = [101, 102];
            break;
          case 'notesInfo':
            result = [
              { noteId: 101, tags: ['firewall-concepts', 'infra'] },
              { noteId: 102, tags: ['firewall-rules'] },
            ];
            break;
          case 'findCards':
            result = String(parsed.params?.query || '').includes('is:due') ? [101] : [101, 102];
            break;
          case 'cardsInfo':
            result = (parsed.params.cards || []).map((id) => ({
              cardId: id,
              note: id,
              deckName: 'UFW',
              interval: 1,
              ease: 2500,
              factor: 2500,
              fields: {
                Front: { value: `Front of ${id}` },
                Back: { value: `Back of ${id}` },
              },
            }));
            break;
          case 'answerCards':
            result = parsed.params.answers.map(() => true);
            break;
          case 'addNote':
            result = 999001;
            break;
          default:
            result = null;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result, error: null }));
      });
    });

    // Mock Mission Control /api/tutor/*
    mcServer = http.createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer test-tutor-secret') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (req.method === 'POST' && url.pathname === '/api/tutor/sessions') {
          if (mcState.conflictTaskId) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'A tutoring session is already open.', taskId: mcState.conflictTaskId }));
            return;
          }
          const payload = JSON.parse(body || '{}');
          mcState.startedSessions.push(payload);
          const taskId = `task-${mcState.startedSessions.length}`;
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ taskId, state: 'queued', startedToday: 0, cap: 5 }));
          return;
        }
        const msgMatch = /^\/api\/tutor\/([^/]+)\/messages$/.exec(url.pathname);
        if (msgMatch && req.method === 'GET') {
          const after = Number(url.searchParams.get('after') || 0);
          const fresh = mcState.messages.filter((m) => m.seq > after);
          const cursor = fresh.length ? fresh[fresh.length - 1].seq : after;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            session: { taskId: msgMatch[1], title: 'Tutoring session: UFW', status: mcState.sessionStatus, state: mcState.state },
            messages: fresh,
            cursor,
            idleMs: 100,
            result: mcState.result,
          }));
          return;
        }
        if (msgMatch && req.method === 'POST') {
          const payload = JSON.parse(body || '{}');
          const m = {
            seq: mcState.messages.length + 1,
            role: 'student',
            kind: 'message',
            text: payload.text,
            data: null,
            at: new Date().toISOString(),
          };
          mcState.messages.push(m);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: m }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      });
    });

    const ankiUrl = await listen(ankiServer);
    const mcUrl = await listen(mcServer);

    process.env.ANKI_URL = ankiUrl;
    process.env.MC_API_URL = mcUrl;
    process.env.MC_TUTOR_SECRET = 'test-tutor-secret';
    process.env.DATA_DIR = tmpDataDir;

    delete require.cache[require.resolve('../server')];
    const { app } = require('../server');
    appServer = http.createServer(app);
    appBaseUrl = await listen(appServer);
  });

  after(async () => {
    await new Promise((r) => appServer.close(r));
    await new Promise((r) => ankiServer.close(r));
    await new Promise((r) => mcServer.close(r));
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  });

  it('finishing a recall quiz returns the ratings to confirm', async () => {
    const qRes = await fetch(`${appBaseUrl}/api/quiz`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deck: 'UFW', count: 2, mode: 'recall' }),
    });
    assert.equal(qRes.status, 200);
    const qData = await qRes.json();
    assert.deepEqual(qData.cards.map((c) => c.id), [101], 'only the card that is due');

    const fRes = await fetch(`${appBaseUrl}/api/finish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deck: 'UFW',
        count: 2,
        results: [{ id: 101, rating: 'good' }, { id: 102, rating: 'easy' }],
      }),
    });
    assert.equal(fRes.status, 200);
    const fData = await fRes.json();
    assert.deepEqual(fData.review.ratings.map((r) => [r.cardId, r.rating]), [[101, 'good'], [102, 'easy']]);
  });

  it('never writes to Anki during tutor start, chat, completion, or skip — only on explicit apply', async () => {
    ankiCalls.length = 0;

    // 1. Tags & preview
    const tagsRes = await fetch(`${appBaseUrl}/api/tags?deck=UFW`);
    assert.equal(tagsRes.status, 200);
    const tagsData = await tagsRes.json();
    assert.deepEqual(tagsData.tags, ['firewall-concepts', 'firewall-rules', 'infra']);

    const prevRes = await fetch(`${appBaseUrl}/api/tutor/preview?deck=UFW&tag=firewall-concepts`);
    const prevData = await prevRes.json();
    assert.equal(prevData.cardCount, 2);

    // 2. Start session
    const startRes = await fetch(`${appBaseUrl}/api/tutor/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deck: 'UFW', tag: 'firewall-concepts', target: 4, harness: 'claude' }),
    });
    assert.equal(startRes.status, 201);
    const started = await startRes.json();
    assert.equal(started.taskId, 'task-1');
    assert.deepEqual(mcState.startedSessions[0].cards.map((c) => c.id), [101], 'only the card that is due');
    assert.equal(mcState.startedSessions[0].target, 4);

    // 3. Student sends answer & tutor completes with result
    const postRes = await fetch(`${appBaseUrl}/api/tutor/task-1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'UFW wraps iptables.', clientId: 'stu_1' }),
    });
    assert.equal(postRes.status, 201);

    mcState.sessionStatus = 'completed';
    mcState.state = 'completed';
    mcState.result = {
      version: 1,
      outcome: 'target_reached',
      summary: 'Strong understanding of UFW basics.',
      skills: [{ name: 'UFW basics', before: 2, level: 4, note: null }],
      cards: [{ cardId: 101, ease: 3, reason: 'Recalled cleanly' }],
      newCards: [{ front: 'Default UFW incoming policy?', back: 'Deny', tags: ['ufw'], reason: 'Gap' }],
    };

    const pollRes = await fetch(`${appBaseUrl}/api/tutor/task-1/messages?after=0&wait=0`);
    assert.equal(pollRes.status, 200);
    const pollData = await pollRes.json();
    assert.equal(pollData.session.state, 'completed');
    assert.equal(pollData.result.outcome, 'target_reached');
    assert.equal(pollData.cardsById['101'].front, 'Front of 101');
    assert.ok(Array.isArray(pollData.earlyCards));

    // CRITICAL INVARIANT: ZERO Anki write actions happened up to completion!
    const writeActionsBeforeConfirm = ankiCalls.filter((c) => WRITES.includes(c.action));
    assert.equal(writeActionsBeforeConfirm.length, 0, 'No Anki writes may occur before explicit confirmation');

    // 4. Explicit confirm -> applies ratings + adds new card
    const applyRes = await fetch(`${appBaseUrl}/api/tutor/task-1/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ratings: [{ cardId: 101, ease: 3 }],
        newCards: [{ front: 'Default UFW incoming policy?', back: 'Deny', tags: ['ufw'], deckName: 'UFW' }],
        skills: [{ name: 'UFW basics', level: 4 }],
        deck: 'UFW (#firewall-concepts)',
        deckName: 'UFW',
        tag: 'firewall-concepts',
        outcome: 'target_reached',
        summary: 'Strong understanding of UFW basics.',
      }),
    });
    assert.equal(applyRes.status, 200);
    const applyData = await applyRes.json();
    assert.equal(applyData.ok, true);
    assert.equal(applyData.applied.scheduled, 1);
    assert.equal(applyData.applied.addedCount, 1);

    const writeActionsAfterConfirm = ankiCalls.filter((c) => WRITES.includes(c.action));
    assert.ok(writeActionsAfterConfirm.some((c) => c.action === 'answerCards' && c.params.answers[0].ease === 3));
    assert.ok(writeActionsAfterConfirm.some((c) => c.action === 'addNote'));

    // 5. Repeat apply is rejected with 409 (prevents accidental double writes)
    const dupApply = await fetch(`${appBaseUrl}/api/tutor/task-1/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ratings: [{ cardId: 101, ease: 3 }], newCards: [] }),
    });
    assert.equal(dupApply.status, 409);

    // 6. Saved skills carry over into next preview
    const nextPrev = await fetch(`${appBaseUrl}/api/tutor/preview?deck=UFW&tag=firewall-concepts`);
    const nextPrevData = await nextPrev.json();
    assert.deepEqual(nextPrevData.savedSkills, [{ name: 'UFW basics', level: 4 }]);
  });

  it('returns per-deck total and due counts from /api/decks/stats', async () => {
    const res = await fetch(`${appBaseUrl}/api/decks/stats`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.decks.length, 2);
    assert.equal(data.decks[0].name, 'UFW');
    assert.equal(data.decks[0].total, 2);
    assert.equal(data.decks[0].due, 1);
    assert.equal(data.totalCards, 4);
    assert.equal(data.totalDue, 2);
  });

  it('skip endpoint never writes to Anki', async () => {
    ankiCalls.length = 0;
    const skipRes = await fetch(`${appBaseUrl}/api/tutor/task-skip/skip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deckName: 'UFW', skills: [{ name: 'UFW basics', level: 3 }] }),
    });
    assert.equal(skipRes.status, 200);
    const writeActions = ankiCalls.filter((c) => WRITES.includes(c.action));
    assert.equal(writeActions.length, 0);
  });
});

describe('getTutorConfig', () => {
  it('uses only MC_TUTOR_SECRET, never INTERNAL_API_SECRET', () => {
    const only = tutorLib.getTutorConfig({ MC_API_URL: 'http://mc:3000', INTERNAL_API_SECRET: 'x' });
    assert.equal(only.secret, '');
    assert.equal(only.configured, false);
    const ok = tutorLib.getTutorConfig({ MC_API_URL: 'http://mc:3000', MC_TUTOR_SECRET: 't', INTERNAL_API_SECRET: 'x' });
    assert.equal(ok.secret, 't');
    assert.equal(ok.configured, true);
  });
});
