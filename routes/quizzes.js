// Mixed quizzes from the question bank. Nothing here writes to Anki.

const express = require('express');
const { bankStats } = require('../lib/questions/bank');
const { createQuiz, getQuiz, answerQuestion, finishQuiz, historyEntry } = require('../lib/quizzes');

function quizRoutes({ db, cardSync, saveHistory }) {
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
  router.post('/api/quizzes/:id/finish', route(async (req, res) => {
    const wasOpen = !getQuiz(db, req.params.id).finishedAt;
    const result = finishQuiz(db, req.params.id);
    if (wasOpen && result.answered) await saveHistory(historyEntry(getQuiz(db, req.params.id), result));
    res.json(result);
  }));

  router.get('/api/questions/stats', route(async (_req, res) => {
    await cardSync.ensureFresh();
    res.json({ questions: bankStats(db) });
  }));

  return router;
}

module.exports = { quizRoutes };
