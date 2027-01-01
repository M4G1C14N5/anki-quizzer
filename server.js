// Anki Quizzer — Node.js 24 + Express 4 server.
//
// Proxies AnkiConnect requests from the browser to avoid CORS / API key leakage,
// keeps a copy of the cards and a question bank in SQLite, and persists quiz results.
//
// AnkiConnect reachable at: ANKI_URL env (default http://anki-desktop:8765)
//   - Inside Coolify/coolify network: http://anki-desktop:8765 (container hostname)
//   - From the host or outside: http://192.168.192.119:8764 → 8765
//
// Endpoints:
//   GET  /api/health              -> { ok, ankiUrl, ankiReachable, ankiVersion }
//   GET  /api/health/full         -> same, with actual AnkiConnect probe
//   GET  /api/cards?deck=&tag=    -> cards from the local copy, with tags
//   GET  /api/cards/:id           -> { card, links, otherDecks } (cards sharing tags; otherDecks only the real links outside its deck)
//   POST /api/quizzes ...         -> mixed quizzes from the question bank, see routes/quizzes.js
//   /api/questions/*, /api/notes  -> questions by Socrates, see routes/socrates.js
//   POST /api/quiz {deck, tag?, count} -> cards to go through from memory
//   POST /api/finish {deck, tag?, count, results:[{id, rating}], quiz?:[...]}
//        -> saves to history, returns { saved, review } with the ratings to confirm. Never writes to Anki.
//   POST /api/reviews/:id/confirm {ratings:[{cardId, rating}]} -> writes the confirmed ratings to Anki
//   GET  /api/last-results        -> last quiz summary
//   GET  /api/history             -> { count, history: [...] } (list view, no quiz payload)
//   GET  /api/history/:index      -> single history entry with full quiz payload
//   GET  /api/backup              -> the whole database, for a copy on another machine
//   GET  /                        -> static public/index.html

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const tutorLib = require('./lib/tutor');
const { createAnki } = require('./lib/anki');
const { createAnkiWriter, RATINGS } = require('./lib/anki-writer');
const cardStore = require('./lib/cards');
const { openDb } = require('./lib/db');
const { refreshBank } = require('./lib/questions/bank');
const { createReview, confirmReview, isEarly } = require('./lib/reviews');
const { quizRoutes } = require('./routes/quizzes');
const { socratesRoutes } = require('./routes/socrates');
const history = require('./lib/history');
const { copyTo, startBackups } = require('./lib/backup');
const { missedQuestions, relatedCards, withBackground } = require('./lib/tutor-background');
const { stripHtml } = require('./lib/text');

const PORT = parseInt(process.env.PORT || '4318', 10);
const ANKI_URL = process.env.ANKI_URL || 'http://anki-desktop:8765';
const ANKI_TIMEOUT_MS = parseInt(process.env.ANKI_TIMEOUT_MS || '8000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = openDb(path.join(DATA_DIR, 'quizzer.db'));
const imported = history.importFiles(db, DATA_DIR);
if (imported) console.log(`[db] read the old files: ${JSON.stringify(imported)}`);

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// --- AnkiConnect helpers -----------------------------------------------

const anki = createAnki({ url: ANKI_URL, timeoutMs: ANKI_TIMEOUT_MS }); // read-only
const ankiWriter = createAnkiWriter(createAnki({ url: ANKI_URL, timeoutMs: ANKI_TIMEOUT_MS, allowWrites: true }));

const cardSync = cardStore.createSync({
  db,
  anki,
  onSync(counts) {
    const bank = refreshBank(db);
    if (bank.added || bank.retired) {
      console.log(`[bank] cards=${counts.total} questions added=${bank.added} retired=${bank.retired}`);
    }
  },
});

async function ankiOk() {
  try {
    const v = await anki('version');
    return { ok: true, version: v };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function fetchCardsByIds(cardIds) {
  if (!Array.isArray(cardIds) || !cardIds.length) return [];
  const info = await anki('cardsInfo', { cards: cardIds });
  const out = [];
  for (const c of info) {
    if (!c || !c.fields) continue;
    const fieldNames = Object.keys(c.fields || {});
    const frontField = fieldNames[0];
    const backField = fieldNames[1] || fieldNames[0];
    out.push({
      id: c.cardId,
      front: stripHtml(c.fields[frontField]?.value || ''),
      back: stripHtml(c.fields[backField]?.value || ''),
      deckName: c.deckName || '',
      interval: c.interval || 0,
      ease: c.ease || 0,
    });
  }
  return out;
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// --- Routes ------------------------------------------------------------

app.get('/api/health', async (_req, res) => {
  res.json({
    ok: true,
    ankiUrl: ANKI_URL,
    port: PORT,
    time: new Date().toISOString(),
  });
});

app.get('/api/health/full', async (_req, res) => {
  const ok = await ankiOk();
  const tutorCfg = tutorLib.getTutorConfig();
  res.json({
    ok: ok.ok,
    ankiUrl: ANKI_URL,
    ankiVersion: ok.version || null,
    tutorConfigured: tutorCfg.configured,
    error: ok.error || null,
    port: PORT,
    time: new Date().toISOString(),
  });
});

// --- Cards and their links (local copy, see lib/cards.js) ---------------

const queryText = (v) => (typeof v === 'string' && v.trim() && v.trim() !== 'All' ? v.trim() : null);

app.get('/api/cards', async (req, res, next) => {
  try {
    const sync = await cardSync.ensureFresh();
    const cards = cardStore.listCards(db, { deck: queryText(req.query.deck), tag: queryText(req.query.tag) });
    res.json({ count: cards.length, cards, stale: sync.stale });
  } catch (e) { next(e); }
});

// One card with the cards it is linked to through shared tags, other decks included.
app.get('/api/cards/:id', async (req, res, next) => {
  try {
    const sync = await cardSync.ensureFresh();
    const card = cardStore.getCard(db, Number(req.params.id) || 0);
    if (!card) return res.status(404).json({ error: 'No such card.' });
    const otherDecks = cardStore.linkedCards(db, card.id, { limit: 5, otherDecks: true })
      .filter((c) => c.strength >= cardStore.MIN_LINK);
    res.json({ card, links: cardStore.linkedCards(db, card.id), otherDecks, stale: sync.stale });
  } catch (e) { next(e); }
});

// --- Socratic Tutor proxy routes (Mission Control /api/tutor/*) --------

app.get('/api/tutor/config', (_req, res) => {
  const cfg = tutorLib.getTutorConfig();
  res.json({
    configured: cfg.configured,
    mcPublicUrl: cfg.publicUrl,
  });
});

app.post('/api/tutor/sessions', async (req, res, next) => {
  try {
    const cfg = tutorLib.getTutorConfig();
    if (!cfg.configured) {
      return res.status(503).json({
        error: 'Tutor integration is not configured on the server (set MC_API_URL and MC_TUTOR_SECRET).',
      });
    }

    const body = req.body || {};
    const q = tutorLib.sessionScope({ deck: body.deck, tag: body.tag });
    if (q.error) return res.status(400).json({ error: q.error });

    const target = Number(body.target ?? 4);
    if (!Number.isInteger(target) || target < 1 || target > 5) {
      return res.status(400).json({ error: 'target must be a whole number from 1 to 5.' });
    }
    const harness = body.harness === 'agy' ? 'agy' : 'claude';

    await cardSync.ensureFresh();
    const inScope = cardStore.listCards(db, { deck: queryText(body.deck), tag: queryText(body.tag) });
    if (!inScope.length) return res.status(400).json({ error: `No cards found for ${q.label}.` });
    // The same choice as for going through the cards: what Anki has due, then new cards.
    const count = Math.max(1, Math.min(50, parseInt(body.count, 10) || 10));
    const rawCards = cardStore.upForReview(shuffleInPlace(inScope), count);
    const savedSkills = tutorLib.loadSavedSkills(db, q.deckName, q.tag);
    const fitted = tutorLib.fitCardsToContextBudget({
      deckLabel: q.label,
      target,
      skills: savedSkills,
      rawCards,
    });

    if (!fitted.cards.length) {
      return res.status(400).json({ error: `No cards with non-empty text found for ${q.label}.` });
    }

    const mcRes = await tutorLib.mcRequest(cfg, '/api/tutor/sessions', {
      method: 'POST',
      body: withBackground({ deck: q.label, target, harness, skills: savedSkills, cards: fitted.cards }, {
        missed: missedQuestions(db, fitted.cards.map((c) => c.id)),
        related: relatedCards(db, fitted.cards),
      }, tutorLib.MAX_CONTEXT_CHARS),
      timeoutMs: 15_000,
    });

    if (mcRes.status !== 201) {
      return res.status(mcRes.status).json(mcRes.body);
    }

    const cardsById = {};
    for (const c of fitted.cards) {
      cardsById[String(c.id)] = { id: c.id, front: c.front, back: c.back };
    }

    tutorLib.saveSessionMeta(db, mcRes.body.taskId, {
      taskId: mcRes.body.taskId,
      deck: q.label,
      deckName: q.deckName,
      tag: q.tag,
      target,
      harness,
      cardCount: fitted.cards.length,
      totalAvailable: inScope.length,
      truncated: fitted.truncated,
      startedAt: new Date().toISOString(),
      cardsById,
      applied: null,
    });

    console.log(
      `[tutor] started taskId=${mcRes.body.taskId} deck="${q.label}" target=${target}` +
      ` harness=${harness} cards=${fitted.cards.length}/${inScope.length} state=${mcRes.body.state}`,
    );

    res.status(201).json({
      ...mcRes.body,
      deck: q.label,
      deckName: q.deckName,
      tag: q.tag,
      target,
      harness,
      cardCount: fitted.cards.length,
      totalAvailable: inScope.length,
      truncated: fitted.truncated,
    });
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    next(e);
  }
});

app.get('/api/tutor/:taskId/messages', async (req, res, next) => {
  try {
    const cfg = tutorLib.getTutorConfig();
    if (!cfg.configured) {
      return res.status(503).json({ error: 'Tutor integration is not configured.' });
    }
    const taskId = String(req.params.taskId || '').trim();
    const after = Math.max(0, parseInt(String(req.query.after ?? '0'), 10) || 0);
    const wait = Math.max(0, Math.min(25, parseInt(String(req.query.wait ?? '0'), 10) || 0));

    const qs = new URLSearchParams({ after: String(after), wait: String(wait) }).toString();
    const mcRes = await tutorLib.mcRequest(cfg, `/api/tutor/${encodeURIComponent(taskId)}/messages?${qs}`, {
      method: 'GET',
      timeoutMs: (wait + 12) * 1000,
    });

    if (mcRes.status !== 200) {
      return res.status(mcRes.status).json(mcRes.body);
    }

    const meta = tutorLib.getSessionMeta(db, taskId);
    const cardsById = { ...(meta && meta.cardsById ? meta.cardsById : {}) };

    // When a result arrives, ensure we have front/back for every rated card (read-only lookup).
    const resultCards = mcRes.body && mcRes.body.result && Array.isArray(mcRes.body.result.cards)
      ? mcRes.body.result.cards
      : [];
    const missingIds = resultCards
      .map((c) => Number(c.cardId))
      .filter((id) => Number.isSafeInteger(id) && id > 0 && !cardsById[String(id)]);
    if (missingIds.length) {
      try {
        const fetched = await fetchCardsByIds(missingIds);
        for (const c of fetched) {
          cardsById[String(c.id)] = { id: c.id, front: c.front, back: c.back, deckName: c.deckName };
        }
      } catch (e) {
        console.warn(`[tutor] cardsInfo lookup failed for taskId=${taskId}: ${e.message}`);
      }
    }

    res.json({
      ...mcRes.body,
      // Not due yet: the screen leaves a pass on these unticked (see lib/reviews.js).
      earlyCards: resultCards.map((c) => Number(c.cardId)).filter((id) => isEarly(db, id)),
      meta: meta
        ? {
            deck: meta.deck,
            deckName: meta.deckName,
            tag: meta.tag,
            target: meta.target,
            harness: meta.harness,
            cardCount: meta.cardCount,
            startedAt: meta.startedAt,
            applied: meta.applied || null,
          }
        : null,
      cardsById,
      mcPublicUrl: cfg.publicUrl,
    });
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    next(e);
  }
});

app.post('/api/tutor/:taskId/messages', async (req, res, next) => {
  try {
    const cfg = tutorLib.getTutorConfig();
    if (!cfg.configured) {
      return res.status(503).json({ error: 'Tutor integration is not configured.' });
    }
    const taskId = String(req.params.taskId || '').trim();
    const text = req.body && typeof req.body.text === 'string' ? req.body.text : '';
    const clientId = req.body && typeof req.body.clientId === 'string' ? req.body.clientId : null;

    const mcRes = await tutorLib.mcRequest(cfg, `/api/tutor/${encodeURIComponent(taskId)}/messages`, {
      method: 'POST',
      body: { text, ...(clientId ? { clientId } : {}) },
      timeoutMs: 15_000,
    });
    res.status(mcRes.status).json(mcRes.body);
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    next(e);
  }
});

// Explicitly confirmed by the student on completion. Never called automatically.
app.post('/api/tutor/:taskId/apply', async (req, res, next) => {
  try {
    const taskId = String(req.params.taskId || '').trim();
    if (!taskId) return res.status(400).json({ error: 'taskId is required.' });

    const existingMeta = tutorLib.getSessionMeta(db, taskId);
    if (existingMeta && existingMeta.applied && !existingMeta.applied.skipped) {
      return res.status(409).json({
        error: 'Anki updates for this tutoring session were already applied.',
        applied: existingMeta.applied,
      });
    }

    const checked = tutorLib.validateApplyPayload(req.body);
    if (checked.error) return res.status(400).json({ error: checked.error });

    const { ratings, newCards, skills } = checked;

    let scheduled = 0;
    let ratingFailures = [];
    if (ratings.length) {
      const rOut = await ankiWriter.applyRatings(ratings.map((r) => ({ id: r.cardId, rating: r.rating })));
      scheduled = rOut.scheduled;
      ratingFailures = rOut.failures;
      await cardSync.run().catch((e) => console.warn(`[sync] after tutor apply: ${e.message}`));
    }

    let addedNotes = [];
    let noteFailures = [];
    if (newCards.length) {
      const nOut = await ankiWriter.addNotes(newCards);
      addedNotes = nOut.added;
      noteFailures = nOut.failures;
    }

    const deckLabel = (req.body && typeof req.body.deck === 'string' && req.body.deck.trim())
      || (existingMeta && existingMeta.deck)
      || 'Tutor';
    const deckName = (req.body && typeof req.body.deckName === 'string' && req.body.deckName.trim())
      || (existingMeta && existingMeta.deckName)
      || deckLabel;
    const tag = (req.body && typeof req.body.tag === 'string' && req.body.tag.trim())
      || (existingMeta && existingMeta.tag)
      || null;

    if (skills.length) {
      tutorLib.saveSkills(db, deckName, tag, skills);
    }

    const appliedRecord = {
      at: new Date().toISOString(),
      skipped: false,
      scheduled,
      ratingFailures,
      addedCount: addedNotes.length,
      addedNotes,
      noteFailures,
    };

    tutorLib.saveSessionMeta(db, taskId, {
      taskId,
      deck: deckLabel,
      deckName,
      tag,
      applied: appliedRecord,
    });

    const outcome = req.body && typeof req.body.outcome === 'string' ? req.body.outcome : 'completed';
    const summaryText = req.body && typeof req.body.summary === 'string' ? req.body.summary.trim() : '';
    const passedRatings = ratings.filter((r) => r.rating === 'good' || r.rating === 'easy').length;
    const byRating = ratings.reduce((acc, r) => {
      acc[r.rating] = (acc[r.rating] || 0) + 1;
      return acc;
    }, {});

    const historyEntry = {
      finishedAt: appliedRecord.at,
      deck: deckLabel,
      mode: 'tutor',
      sessionType: 'tutor',
      taskId,
      outcome,
      tutorSummary: summaryText,
      skills,
      requested: ratings.length,
      answered: ratings.length,
      byRating,
      score: ratings.length ? Math.round((passedRatings / ratings.length) * 100) : (outcome === 'target_reached' ? 100 : 0),
      scheduled,
      addedNotes: addedNotes.length,
      failures: [...ratingFailures, ...noteFailures],
      quiz: null,
      results: ratings.map((r) => ({ id: r.cardId, rating: r.rating, ease: r.ease })),
    };

    saveHistory(historyEntry);

    console.log(
      `[tutor] confirmed apply taskId=${taskId} scheduled=${scheduled} addedNotes=${addedNotes.length}` +
      ` failures=${ratingFailures.length + noteFailures.length}`,
    );

    res.json({
      ok: true,
      applied: appliedRecord,
    });
  } catch (e) { next(e); }
});

// Mark session as skipped (no Anki writes!). Optionally saves local skill map progress.
app.post('/api/tutor/:taskId/skip', async (req, res, next) => {
  try {
    const taskId = String(req.params.taskId || '').trim();
    if (!taskId) return res.status(400).json({ error: 'taskId is required.' });

    const existingMeta = tutorLib.getSessionMeta(db, taskId);
    const deckName = (req.body && typeof req.body.deckName === 'string' && req.body.deckName.trim())
      || (existingMeta && existingMeta.deckName)
      || 'All';
    const tag = (req.body && typeof req.body.tag === 'string' && req.body.tag.trim())
      || (existingMeta && existingMeta.tag)
      || null;
    const skills = tutorLib.sanitizeSkillsForStart(req.body && req.body.skills);
    if (skills.length) {
      tutorLib.saveSkills(db, deckName, tag, skills);
    }

    const appliedRecord = {
      at: new Date().toISOString(),
      skipped: true,
      scheduled: 0,
      addedCount: 0,
    };
    tutorLib.saveSessionMeta(db, taskId, {
      taskId,
      applied: appliedRecord,
    });
    res.json({ ok: true, applied: appliedRecord });
  } catch (e) { next(e); }
});

app.use(quizRoutes({ db, cardSync, saveHistory }));
app.use(socratesRoutes({ db, cardSync }));

// Used by the current UI. Multiple choice comes from the question bank.
// Cards to go through from memory. Quizzes with questions are in routes/quizzes.js.
app.post('/api/quiz', async (req, res, next) => {
  try {
    const deck = (req.body && req.body.deck) || 'All';
    const count = Math.max(1, Math.min(50, parseInt(req.body && req.body.count, 10) || 10));
    await cardSync.ensureFresh();
    const inScope = cardStore.listCards(db, { deck: queryText(deck), tag: queryText(req.body && req.body.tag) });
    if (!inScope.length) return res.json({ deck, count, cards: [], message: 'No cards found here.' });
    const cards = cardStore.upForReview(shuffleInPlace(inScope), count).map((c) => ({
      id: c.id, front: c.front, back: c.back, tags: c.tags, interval: c.interval, ease: c.factor, deckName: c.deck,
    }));
    res.json({ deck, count, cards });
  } catch (e) { next(e); }
});

function saveHistory(entry) {
  history.addEntry(db, entry);
}

app.post('/api/finish', async (req, res, next) => {
  try {
    const { deck, count, results, quiz } = req.body || {};
    const tag = queryText(req.body && req.body.tag);
    if (!Array.isArray(results) || !results.length) {
      return res.status(400).json({ error: 'results must be a non-empty array' });
    }
    const valid = (r) => r && Number.isSafeInteger(Number(r.id)) && RATINGS.includes(r.rating);
    if (!results.every(valid)) return res.status(400).json({ error: `Each result needs a card id and a rating: ${RATINGS.join(', ')}.` });

    // Nothing is written to Anki here: this only stores the ratings to confirm.
    const review = createReview(db, { ratings: results.map((r) => ({ cardId: Number(r.id), rating: r.rating })) });
    const byRating = {};
    for (const { rating } of results) byRating[rating] = (byRating[rating] || 0) + 1;
    const summary = {
      finishedAt: new Date().toISOString(),
      deck: tag ? (queryText(deck) ? `${deck} (#${tag})` : `#${tag}`) : deck || 'All',
      scopeDeck: deck || 'All',
      tag,
      mode: 'recall',
      sessionType: 'daily',
      requested: count || results.length,
      answered: results.length,
      byRating,
      score: Math.round((((byRating.good || 0) + (byRating.easy || 0)) / results.length) * 100),
      reviewId: review.id,
      quiz: Array.isArray(quiz) ? quiz : null, // the cards as shown, for the history view
      results,
    };
    saveHistory(summary);
    res.json({ saved: true, review, summary });
  } catch (e) { next(e); }
});

// The Confirm button. The only route that changes cards in Anki after a quiz.
app.post('/api/reviews/:id/confirm', async (req, res, next) => {
  try {
    const result = await confirmReview(db, req.params.id, req.body && req.body.ratings, ankiWriter);
    // The due dates just changed. The ratings are saved either way.
    await cardSync.run().catch((e) => console.warn(`[sync] after confirm: ${e.message}`));
    res.json(result);
  } catch (e) {
    if (e.status >= 400 && e.status < 500) return res.status(e.status).json({ error: e.message, ...e.extra });
    next(e);
  }
});

app.get('/api/last-results', (_req, res) => res.json(history.lastEntry(db) || { exists: false }));

app.get('/api/history', (_req, res) => {
  const entries = history.listEntries(db);
  res.json({ count: entries.length, history: entries });
});

// One entry with its questions and answers.
app.get('/api/history/:index', (req, res) => {
  const entry = history.getEntry(db, Number(req.params.index) || 0);
  if (!entry) return res.status(404).json({ error: 'No such entry in the history.' });
  res.json(entry);
});

// The whole database as it is now, for a backup on another machine (scripts/pull-backup.sh).
app.get('/api/backup', (_req, res, next) => {
  const file = path.join(os.tmpdir(), `quizzer-${crypto.randomUUID()}.db`);
  const done = (e) => {
    fs.rm(file, { force: true }, () => {});
    if (e && !res.headersSent) next(e);
  };
  try {
    copyTo(db, file);
    res.download(file, 'quizzer.db', done);
  } catch (e) { done(e); }
});

// Error handler
app.use((err, _req, res, _next) => {
  console.error('[error]', err);
  // 503, not 502/504: Cloudflare replaces those bodies with its own HTML page.
  const status = err.code === 'ANKI_UNREACHABLE' ? 503 : 500;
  res.status(status).json({ error: err.message || String(err) });
});

if (require.main === module) {
  startBackups(db, path.join(DATA_DIR, 'backups'));
  const server = app.listen(PORT, '0.0.0.0', () => {
    const tutorCfg = tutorLib.getTutorConfig();
    console.log(
      `[anki-quizzer] listening on :${server.address().port}, ANKI_URL=${ANKI_URL}` +
      (tutorCfg.configured ? ` TUTOR=ON(${tutorCfg.apiUrl})` : ' TUTOR=OFF'),
    );
  });
}

module.exports = { app, db };
