// Asking Socrates for questions, and looking after the ones he wrote. Nothing here writes to Anki.

const express = require('express');
const socrates = require('../lib/questions/socrates');
const { getTutorConfig, mcRequest } = require('../lib/tutor');

function socratesRoutes({ db, cardSync }) {
  const router = express.Router();
  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (e) {
      if (e.status >= 400 && e.status < 500 && !e.type) res.status(e.status).json({ error: e.message });
      else next(e);
    }
  };
  let starting = false; // two clicks are one job

  // Only the button on the study screen calls this. Mission Control decides if it may run.
  router.post('/api/questions/jobs', route(async (req, res) => {
    const cfg = getTutorConfig();
    if (!cfg.configured) return res.status(503).json({ error: 'Socrates is not set up on this server.' });
    if (starting) return res.status(409).json({ error: 'Already asking Socrates.' });
    starting = true;
    try {
      if (req.body?.notes === undefined) await cardSync.ensureFresh();
      const job = socrates.prepareJob(db, req.body || {});
      const mc = await mcRequest(cfg, '/api/tutor/questions', { method: 'POST', body: job.body, timeoutMs: 15_000 });
      if (mc.status !== 201) return res.status(mc.status).json({ error: mc.body?.error || `Mission Control answered HTTP ${mc.status}.` });
      socrates.recordJob(db, mc.body.taskId, job);
      return res.status(201).json({ job: socrates.latestJob(db) });
    } finally {
      starting = false;
    }
  }));

  // Fetches the questions when they are done, also if the page was closed meanwhile.
  router.get('/api/questions/jobs/latest', route(async (_req, res) => {
    const cfg = getTutorConfig();
    let unreachable = false;
    let state = null;
    if (cfg.configured) {
      try {
        state = await socrates.refreshJob(db, (taskId) => mcRequest(cfg, `/api/tutor/${encodeURIComponent(taskId)}/messages?after=0&wait=0`, { method: 'GET', timeoutMs: 10_000 }));
      } catch (e) {
        console.warn(`[socrates] ${e.message}`);
        unreachable = true;
      }
    }
    res.json({ configured: cfg.configured, unreachable, state, job: socrates.latestJob(db) });
  }));

  router.get('/api/questions', route((req, res) => {
    res.json({ questions: socrates.listQuestions(db, { card: Number(req.query.card) || null, note: Number(req.query.note) || null }) });
  }));
  router.post('/api/questions/:id/remove', route((req, res) => {
    socrates.setRemoved(db, Number(req.params.id) || 0, req.body?.undo !== true);
    res.json({ ok: true });
  }));

  router.get('/api/notes', route((_req, res) => res.json({ notes: socrates.listNotes(db) })));
  router.delete('/api/notes/:id', route((req, res) => {
    socrates.removeNote(db, Number(req.params.id) || 0);
    res.json({ ok: true });
  }));
  return router;
}

module.exports = { socratesRoutes };
