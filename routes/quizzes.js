// Mixed quizzes from the question bank. Nothing here writes to Anki.

const express = require('express');
const { bankStats } = require('../lib/questions/bank');
const { enrichBank } = require('../lib/questions/enrich');
const { createQuiz, getQuiz, answerQuestion, finishQuiz } = require('../lib/quizzes');

function quizRoutes({ db, cardSync, callLLM }) {
  const router = express.Router();
  // Errors with a `status` are the caller's; the rest go to the app's error handler.
  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (e) {
      if (e.status >= 400 && e.status < 500 && !e.type) res.status(e.status).json({ error: e.message });
      else next(e);
    }
  };

  router.post('/api/quizzes', route(async (req, res) => {
    const { stale } = await cardSync.ensureFresh();
    res.status(201).json({ ...createQuiz(db, req.body || {}), stale });
  }));
  router.get('/api/quizzes/:id', route((req, res) => res.json(getQuiz(db, req.params.id))));
  router.post('/api/quizzes/:id/questions/:position/answer', route((req, res) => {
    res.json(answerQuestion(db, req.params.id, req.params.position, req.body || {}));
  }));
  router.post('/api/quizzes/:id/finish', route((req, res) => res.json(finishQuiz(db, req.params.id))));

  router.get('/api/questions/stats', route(async (_req, res) => {
    await cardSync.ensureFresh();
    res.json({ questions: bankStats(db) });
  }));

  let enriching = false;
  router.post('/api/questions/enrich', route(async (req, res) => {
    if (enriching) return res.status(409).json({ error: 'Already making questions. Try again in a minute.' });
    enriching = true;
    try {
      await cardSync.ensureFresh();
      const limit = Math.max(1, Math.min(10, Number(req.body?.limit) || 3));
      return res.json(await enrichBank(db, { callLLM, limit }));
    } catch (e) {
      // 503, not 502: Cloudflare replaces 502 bodies with its own page.
      return res.status(503).json({ error: `Could not make questions: ${e.message.slice(0, 200)}` });
    } finally {
      enriching = false;
    }
  }));

  return router;
}

module.exports = { quizRoutes };
