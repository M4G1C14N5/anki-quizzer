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
//   GET  /api/decks               -> { decks: [...] }
//   GET  /api/cards?deck=&tag=    -> cards from the local copy, with tags
//   GET  /api/cards/:id           -> { card, links } (links = cards sharing tags)
//   GET  /api/topics?deck=        -> tags, the decks they connect and their weight
//   POST /api/quizzes ...         -> mixed quizzes from the question bank, see routes/quizzes.js
//   POST /api/quiz {deck, count, mode: "recall"|"mc"} -> cards for the current UI
//   POST /api/session-quiz {goal, notes}
//        -> { concepts: [{title, background, intuition, quiz:[...5 MCQs]}] }
//        (legacy fields `summary`/`memory` are accepted as aliases for `goal`/`notes`)
//   POST /api/finish {deck, count, mode, sessionType?, results:[...], quiz?:[...], goal?, notes?}
//        -> schedules via setDueDate + setEaseFactors; returns { saved, scheduled }
//        Cluster sessions (sessionType:'cluster' OR any synthetic IDs in results)
//        skip Anki scheduling entirely; everything is still persisted to history.
//        The full quiz payload (questions, options, cluster bg) is persisted so
//        the history view can replay the quiz without re-fetching from Anki.
//        For cluster sessions `goal`/`notes` are persisted to history.
//   GET  /api/last-results        -> last quiz summary
//   GET  /api/history             -> { count, history: [...] } (list view, no quiz payload)
//   GET  /api/history/:index      -> single history entry with full quiz payload
//   GET  /                        -> static public/index.html

const express = require('express');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const { callLLM } = require('./lib/llm');
const { fillSessionPrompt } = require('./lib/prompts');
const tutorLib = require('./lib/tutor');
const { createAnki } = require('./lib/anki');
const cardStore = require('./lib/cards');
const { openDb } = require('./lib/db');
const { refreshBank } = require('./lib/questions/bank');
const { createQuiz, getAnswers } = require('./lib/quizzes');
const { quizRoutes } = require('./routes/quizzes');
const { stripHtml } = require('./lib/text');

const PORT = parseInt(process.env.PORT || '4318', 10);
const ANKI_URL = process.env.ANKI_URL || 'http://anki-desktop:8765';
const ANKI_TIMEOUT_MS = parseInt(process.env.ANKI_TIMEOUT_MS || '8000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const LAST_RESULTS = path.join(DATA_DIR, 'last-results.json');
const HISTORY = path.join(DATA_DIR, 'history.jsonl');

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = openDb(path.join(DATA_DIR, 'quizzer.db'));

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// --- AnkiConnect helpers -----------------------------------------------

const anki = createAnki({ url: ANKI_URL, timeoutMs: ANKI_TIMEOUT_MS });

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

// --- Scheduling policy -------------------------------------------------
// Again=1min, Hard=6min, Good=+1day, Easy=+4days. AnkiConnect doesn't
// expose timestamp scheduling so sub-day intervals use days=0 (immediately due).

const RATINGS = { again: 1, hard: 2, good: 3, easy: 4 };

function scheduleForRating(rating) {
  switch (rating) {
    case 'again': return { days: '0', easeDelta: -50 };
    case 'hard':  return { days: '0', easeDelta: -50 };
    case 'good':  return { days: '1', easeDelta: 0 };
    case 'easy':  return { days: '4', easeDelta: +100 };
    default: return null;
  }
}

// Apply AnkiConnect scheduling for [{ id, rating }] where rating is again|hard|good|easy.
// Shared by /api/finish (existing quiz modes) and /api/tutor/:taskId/apply (only after
// explicit student confirmation).
async function applyAnkiRatings(ratingEntries) {
  let scheduled = 0;
  const failures = [];
  const byDays = new Map();
  const easeDeltas = [];

  for (const entry of ratingEntries) {
    const sched = scheduleForRating(entry.rating);
    if (!sched) continue;
    if (!byDays.has(sched.days)) byDays.set(sched.days, []);
    byDays.get(sched.days).push(entry.id);
    if (sched.easeDelta) easeDeltas.push({ id: entry.id, delta: sched.easeDelta });
  }

  for (const [days, ids] of byDays) {
    try {
      await anki('setDueDate', { cards: ids, days });
      scheduled += ids.length;
    } catch (e) {
      for (const id of ids) failures.push({ id, error: `setDueDate: ${e.message}` });
    }
  }

  if (easeDeltas.length) {
    try {
      const infos = await anki('cardsInfo', { cards: easeDeltas.map((e) => e.id) });
      const factorById = new Map();
      for (const c of infos) factorById.set(c.cardId, c.factor || 2500);
      const newFactors = easeDeltas.map((e) => {
        const cur = factorById.get(e.id) || 2500;
        return Math.max(1300, Math.min(5000, cur + e.delta));
      });
      await anki('setEaseFactors', {
        cards: easeDeltas.map((e) => e.id),
        easeFactors: newFactors,
      });
    } catch (e) {
      for (const ed of easeDeltas) {
        failures.push({ id: ed.id, error: `setEaseFactors: ${e.message}` });
      }
    }
  }

  return { scheduled, failures };
}

// Add new Basic notes to Anki one by one so a single duplicate doesn't fail the whole batch.
async function addAnkiNotes(newCards) {
  const added = [];
  const failures = [];
  for (const [index, card] of newCards.entries()) {
    try {
      const noteId = await anki('addNote', {
        note: {
          deckName: card.deckName,
          modelName: 'Basic',
          fields: {
            Front: card.front,
            Back: card.back,
          },
          options: { allowDuplicate: false },
          tags: card.tags || [],
        },
      });
      added.push({ index, noteId, front: card.front, deckName: card.deckName });
    } catch (e) {
      failures.push({ index, front: card.front, error: e.message });
    }
  }
  return { added, failures };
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

// Cluster/session-mode results carry synthetic IDs like "session-0" (set in
// public/app.js startQuiz()). They have no Anki cardId, so skip scheduling
// for them — but they still count toward score / byRating in the history
// entry below. Also catch results tagged `sessionType: "cluster"` defensively,
// in case the front-end ever sets the flag without the `session-` prefix.
function isSyntheticResult(r) {
  if (!r) return false;
  if (r.sessionType === 'cluster') return true;
  return typeof r.id === 'string' && r.id.startsWith('session-');
}

// --- Notes-to-quiz helpers ----------------------------------------------
// /api/session-quiz: LLM generates 1–3 concepts from goal+notes with 5 MCQs each.

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Take a list of options (already has correct:true/false), apply a final
// server-side shuffle, and assign labels A..D.
function labelAndShuffle(options) {
  if (!Array.isArray(options)) return [];
  const cleaned = options.map((o) => ({
    text: String(o && o.text ? o.text : ''),
    isCorrect: !!(o && o.correct === true),
    explanation: (o && typeof o.explanation === 'string') ? o.explanation : undefined,
  }));
  shuffleInPlace(cleaned);
  const labels = ['A', 'B', 'C', 'D', 'E', 'F'];
  return cleaned.slice(0, 4).map((o, i) => ({
    label: labels[i],
    text: o.text,
    isCorrect: o.isCorrect,
    ...(o.explanation ? { explanation: o.explanation } : {}),
  }));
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
    llmConfigured: Boolean(process.env.LLM_API_KEY),
    llmModel: process.env.LLM_MODEL || null,
    error: ok.error || null,
    port: PORT,
    time: new Date().toISOString(),
  });
});

app.get('/api/decks', async (_req, res, next) => {
  try {
    const decks = await anki('deckNames');
    res.json({ decks });
  } catch (e) { next(e); }
});

app.get('/api/decks/stats', async (_req, res, next) => {
  try {
    const deckNames = (await anki('deckNames')) || [];

    // Read local history to attach real lastStudiedAt timestamps per deck
    const lastByDeck = new Map();
    try {
      const buf = await fsp.readFile(HISTORY, 'utf8');
      for (const line of buf.split('\n')) {
        if (!line) continue;
        try {
          const entry = JSON.parse(line);
          const rawDeck = typeof entry.deck === 'string' ? entry.deck.trim() : '';
          if (!rawDeck || !entry.finishedAt) continue;
          // Strip optional " (#tag)" suffix from tutor labels so deck matches
          const baseDeck = rawDeck.replace(/\s*\(#[^)]+\)\s*$/, '').trim();
          const prev = lastByDeck.get(baseDeck);
          if (!prev || String(entry.finishedAt) > String(prev)) {
            lastByDeck.set(baseDeck, entry.finishedAt);
          }
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // no history file yet
    }

    // Two findCards calls per deck, one deck at a time: AnkiConnect is single-threaded
    // with a listen backlog of about 5, so a larger burst gets connections dropped.
    const CONCURRENCY = 1;
    const stats = new Array(deckNames.length);
    for (let i = 0; i < deckNames.length; i += CONCURRENCY) {
      const slice = deckNames.slice(i, i + CONCURRENCY);
      const batch = await Promise.all(slice.map(async (name) => {
        const escaped = tutorLib.escapeAnkiTerm(name);
        try {
          const [allIds, dueIds] = await Promise.all([
            anki('findCards', { query: `deck:"${escaped}"` }),
            anki('findCards', { query: `deck:"${escaped}" is:due` }),
          ]);
          return {
            name,
            total: Array.isArray(allIds) ? allIds.length : 0,
            due: Array.isArray(dueIds) ? dueIds.length : 0,
            lastStudiedAt: lastByDeck.get(name) || null,
          };
        } catch (e) {
          if (e.code === 'ANKI_UNREACHABLE') throw e;
          return {
            name,
            total: 0,
            due: 0,
            lastStudiedAt: lastByDeck.get(name) || null,
          };
        }
      }));
      for (let j = 0; j < batch.length; j++) {
        stats[i + j] = batch[j];
      }
    }

    const totalCards = stats.reduce((sum, d) => sum + d.total, 0);
    const totalDue = stats.reduce((sum, d) => sum + d.due, 0);
    res.json({ decks: stats, totalCards, totalDue });
  } catch (e) { next(e); }
});

app.get('/api/tags', async (req, res, next) => {
  try {
    const deck = typeof req.query.deck === 'string' ? req.query.deck.trim() : '';
    if (!deck || deck === 'All') {
      const tags = await anki('getTags');
      return res.json({ deck: 'All', tags: (tags || []).slice().sort((a, b) => a.localeCompare(b)) });
    }
    const noteIds = await anki('findNotes', { query: `deck:"${tutorLib.escapeAnkiTerm(deck)}"` });
    if (!noteIds || !noteIds.length) {
      return res.json({ deck, tags: [] });
    }
    const notes = await anki('notesInfo', { notes: noteIds });
    const tagSet = new Set();
    for (const n of (notes || [])) {
      for (const t of (n && n.tags ? n.tags : [])) {
        if (t) tagSet.add(t);
      }
    }
    const tags = Array.from(tagSet).sort((a, b) => a.localeCompare(b));
    res.json({ deck, tags });
  } catch (e) { next(e); }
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
    res.json({ card, links: cardStore.linkedCards(db, card.id), stale: sync.stale });
  } catch (e) { next(e); }
});

// Tags with the decks they connect.
app.get('/api/topics', async (req, res, next) => {
  try {
    const sync = await cardSync.ensureFresh();
    res.json({ topics: cardStore.listTags(db, { deck: queryText(req.query.deck) }), stale: sync.stale });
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

app.get('/api/tutor/preview', async (req, res, next) => {
  try {
    const deck = typeof req.query.deck === 'string' ? req.query.deck.trim() : '';
    const tag = typeof req.query.tag === 'string' ? req.query.tag.trim() : '';
    const q = tutorLib.buildCardQuery({ deck, tag });
    if (q.error) {
      return res.json({
        deck: deck || 'All',
        tag: tag || null,
        label: null,
        cardCount: 0,
        maxCards: tutorLib.MAX_CARDS,
        savedSkills: [],
        error: q.error,
      });
    }
    const cardIds = await anki('findCards', { query: q.query });
    const savedSkills = await tutorLib.loadSavedSkills(DATA_DIR, q.deckName, q.tag);
    res.json({
      deck: q.deckName,
      tag: q.tag,
      label: q.label,
      cardCount: Array.isArray(cardIds) ? cardIds.length : 0,
      maxCards: tutorLib.MAX_CARDS,
      savedSkills,
    });
  } catch (e) { next(e); }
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
    const q = tutorLib.buildCardQuery({ deck: body.deck, tag: body.tag });
    if (q.error) return res.status(400).json({ error: q.error });

    const target = Number(body.target ?? 4);
    if (!Number.isInteger(target) || target < 1 || target > 5) {
      return res.status(400).json({ error: 'target must be a whole number from 1 to 5.' });
    }
    const harness = body.harness === 'agy' ? 'agy' : 'claude';

    const cardIds = await anki('findCards', { query: q.query });
    if (!Array.isArray(cardIds) || !cardIds.length) {
      return res.status(400).json({ error: `No cards found for ${q.label}.` });
    }

    // Shuffle before capping so large decks get a representative sample if > MAX_CARDS.
    const poolIds = cardIds.length > tutorLib.MAX_CARDS
      ? shuffleInPlace(cardIds.slice()).slice(0, tutorLib.MAX_CARDS)
      : cardIds;
    const rawCards = await fetchCardsByIds(poolIds);
    const savedSkills = await tutorLib.loadSavedSkills(DATA_DIR, q.deckName, q.tag);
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
      body: {
        deck: q.label,
        target,
        harness,
        skills: savedSkills,
        cards: fitted.cards,
      },
      timeoutMs: 15_000,
    });

    if (mcRes.status !== 201) {
      return res.status(mcRes.status).json(mcRes.body);
    }

    const cardsById = {};
    for (const c of fitted.cards) {
      cardsById[String(c.id)] = { id: c.id, front: c.front, back: c.back };
    }

    await tutorLib.saveSessionMeta(DATA_DIR, mcRes.body.taskId, {
      taskId: mcRes.body.taskId,
      deck: q.label,
      deckName: q.deckName,
      tag: q.tag,
      target,
      harness,
      cardCount: fitted.cards.length,
      totalAvailable: cardIds.length,
      truncated: fitted.truncated || cardIds.length > tutorLib.MAX_CARDS,
      startedAt: new Date().toISOString(),
      cardsById,
      applied: null,
    });

    console.log(
      `[tutor] started taskId=${mcRes.body.taskId} deck="${q.label}" target=${target}` +
      ` harness=${harness} cards=${fitted.cards.length}/${cardIds.length} state=${mcRes.body.state}`,
    );

    res.status(201).json({
      ...mcRes.body,
      deck: q.label,
      deckName: q.deckName,
      tag: q.tag,
      target,
      harness,
      cardCount: fitted.cards.length,
      totalAvailable: cardIds.length,
      truncated: fitted.truncated || cardIds.length > tutorLib.MAX_CARDS,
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

    const meta = await tutorLib.getSessionMeta(DATA_DIR, taskId);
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

    const existingMeta = await tutorLib.getSessionMeta(DATA_DIR, taskId);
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
      const rOut = await applyAnkiRatings(ratings.map((r) => ({ id: r.cardId, rating: r.rating })));
      scheduled = rOut.scheduled;
      ratingFailures = rOut.failures;
    }

    let addedNotes = [];
    let noteFailures = [];
    if (newCards.length) {
      const nOut = await addAnkiNotes(newCards);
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
      await tutorLib.saveSkills(DATA_DIR, deckName, tag, skills);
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

    await tutorLib.saveSessionMeta(DATA_DIR, taskId, {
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

    await fsp.writeFile(LAST_RESULTS, JSON.stringify(historyEntry, null, 2));
    await fsp.appendFile(HISTORY, JSON.stringify(historyEntry) + '\n');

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

    const existingMeta = await tutorLib.getSessionMeta(DATA_DIR, taskId);
    const deckName = (req.body && typeof req.body.deckName === 'string' && req.body.deckName.trim())
      || (existingMeta && existingMeta.deckName)
      || 'All';
    const tag = (req.body && typeof req.body.tag === 'string' && req.body.tag.trim())
      || (existingMeta && existingMeta.tag)
      || null;
    const skills = tutorLib.sanitizeSkillsForStart(req.body && req.body.skills);
    if (skills.length) {
      await tutorLib.saveSkills(DATA_DIR, deckName, tag, skills);
    }

    const appliedRecord = {
      at: new Date().toISOString(),
      skipped: true,
      scheduled: 0,
      addedCount: 0,
    };
    await tutorLib.saveSessionMeta(DATA_DIR, taskId, {
      taskId,
      applied: appliedRecord,
    });
    res.json({ ok: true, applied: appliedRecord });
  } catch (e) { next(e); }
});

app.use(quizRoutes({ db, cardSync, callLLM }));

// Used by the current UI. Multiple choice comes from the question bank.
app.post('/api/quiz', async (req, res, next) => {
  try {
    const deck = (req.body && req.body.deck) || 'All';
    const count = Math.max(1, Math.min(50, parseInt(req.body && req.body.count, 10) || 10));
    const mode = (req.body && req.body.mode) === 'mc' ? 'mc' : 'recall';

    await cardSync.ensureFresh();
    const inDeck = cardStore.listCards(db, { deck: queryText(deck) });
    if (!inDeck.length) {
      return res.json({ deck, count, mode, cards: [], message: 'No cards found in this deck.' });
    }
    const toCard = (c) => ({
      id: c.id, front: c.front, back: c.back, tags: c.tags, interval: c.interval, ease: c.factor, deckName: c.deck,
    });
    if (mode === 'recall') {
      return res.json({ deck, count, mode, cards: shuffleInPlace(inDeck).slice(0, count).map(toCard) });
    }

    const quiz = createQuiz(db, { deck, count, types: ['mc'], connected: false });
    const byId = new Map(inDeck.map((c) => [c.id, c]));
    const cards = getAnswers(db, quiz.id).map((q) => ({
      ...toCard(byId.get(q.cardId)),
      ...(q.skill === 'concept' ? {} : { back: q.answer }),
      front: q.code ? `${q.prompt}\n\`\`\`\n${q.code}\n\`\`\`` : q.prompt,
      options: q.options.map((o) => ({
        label: o.key,
        text: o.text,
        isCorrect: o.correct,
        explanation: o.explanation || (o.correct ? q.explanation || 'Correct.' : undefined),
      })),
    }));
    res.json({ deck, count, mode, cards });
  } catch (e) {
    if (e.status === 404) return res.json({ deck: req.body.deck, mode: 'mc', cards: [], message: e.message });
    next(e);
  }
});

app.post('/api/session-quiz', async (req, res, next) => {
  try {
    // Field names: goal + notes. Accept the legacy `summary`/`memory`
    // aliases as a fallback so older clients keep working while we migrate.
    const body = req.body || {};
    let goal = (body.goal != null ? String(body.goal) : '');
    let notes = (body.notes != null ? String(body.notes) : '');
    if (!goal && body.summary != null) {
      console.warn('[session-quiz] legacy field "summary" used; pass "goal" instead');
      goal = String(body.summary);
    }
    if (!notes && body.memory != null) {
      console.warn('[session-quiz] legacy field "memory" used; pass "notes" instead');
      notes = String(body.memory);
    }
    if (!goal.trim() && !notes.trim()) {
      return res.status(400).json({ error: 'goal and notes are both empty' });
    }
    if (!process.env.LLM_API_KEY) {
      return res.status(503).json({
        error: 'LLM_API_KEY is not set — /api/session-quiz requires it',
      });
    }

    const userPrompt = fillSessionPrompt(goal, notes);
    const parsed = await callLLM({ userPrompt, expectJson: true });

    const rawConcepts = Array.isArray(parsed?.concepts) ? parsed.concepts : [];
    const concepts = rawConcepts.map((c) => ({
      title: String(c?.title || ''),
      background: String(c?.background || ''),
      intuition: String(c?.intuition || ''),
      quiz: Array.isArray(c?.quiz) ? c.quiz.map((q) => ({
        question: String(q?.question || ''),
        options: labelAndShuffle(q?.options || []),
      })).filter((q) => q.options.length === 4) : [],
    })).filter((c) => c.quiz.length > 0);

    if (!concepts.length) {
      return res.status(502).json({ error: 'LLM returned no usable concepts' });
    }

    res.json({ concepts });
  } catch (e) {
    // Surface auth failures with a clear message (Tom requested 500-with-clear-msg on fake keys).
    if (e && /LLM auth failed/i.test(e.message)) {
      return res.status(500).json({ error: e.message });
    }
    if (e && e.code === 'LLM_NO_KEY') {
      return res.status(503).json({ error: e.message });
    }
    next(e);
  }
});

app.post('/api/finish', async (req, res, next) => {
  try {
    const body = req.body || {};
    const { deck, count, mode, results, quiz, sessionType } = body;
    // Field names: goal + notes. Accept the legacy `summary`/`memory`
    // aliases as a fallback so older clients keep working while we migrate.
    let goal = (body.goal != null ? String(body.goal) : '');
    let notes = (body.notes != null ? String(body.notes) : '');
    if (!goal && body.summary != null) {
      console.warn('[finish] legacy field "summary" used; pass "goal" instead');
      goal = String(body.summary);
    }
    if (!notes && body.memory != null) {
      console.warn('[finish] legacy field "memory" used; pass "notes" instead');
      notes = String(body.memory);
    }
    if (!Array.isArray(results) || !results.length) {
      return res.status(400).json({ error: 'results must be a non-empty array' });
    }

    // Determine session type: explicit flag, OR heuristic from results
    // (any synthetic ID like "session-0" or sessionType:'cluster' on a result).
    const effectiveSessionType = (() => {
      if (sessionType === 'cluster') return 'cluster';
      if (sessionType === 'daily') return 'daily';
      if (results.some((r) => isSyntheticResult(r))) return 'cluster';
      return 'daily';
    })();

    let scheduled = 0;
    let skipped = 0;
    const failures = [];

    function ratingForResult(r) {
      if (mode === 'mc') {
        if (typeof r.correct === 'boolean') return r.correct ? 'good' : 'again';
        return null;
      }
      const rating = String(r.rating || '').toLowerCase();
      return RATINGS[rating] ? rating : null;
    }

    // Cluster/session-mode results (synthetic IDs like "session-0" OR
    // `sessionType: "cluster"`) are persisted to history but never sent to
    // AnkiConnect — they have no real cardId. We filter at push time so
    // only real Anki IDs are scheduled; `scheduled` then naturally reflects
    // only real cards. Cluster entries still count toward `score` and
    // `byRating` because those iterate `results` directly.
    const toSchedule = [];
    for (const r of results) {
      const rating = ratingForResult(r);
      if (!rating) continue;
      if (isSyntheticResult(r)) {
        skipped++;
        continue;
      }
      toSchedule.push({ id: r.id, rating });
    }

    const schedOut = await applyAnkiRatings(toSchedule);
    scheduled = schedOut.scheduled;
    failures.push(...schedOut.failures);

    console.log(
      `[finish] deck=${deck || 'All'} mode=${mode === 'mc' ? 'mc' : 'recall'}` +
      ` scheduled=${scheduled} skipped=${skipped} (cluster/synthetic session IDs)`,
    );

    const summary = {
      finishedAt: new Date().toISOString(),
      deck: deck || 'All',
      mode: mode === 'mc' ? 'mc' : 'recall',
      // 'daily' = Anki deck quiz; 'cluster' = LLM-generated session quiz
      // from goal+notes. Cluster sessions never hit AnkiConnect.
      sessionType: effectiveSessionType,
      // For cluster sessions, the original goal/notes are persisted so the
      // history view can show the prompt that generated the quiz.
      goal: effectiveSessionType === 'cluster' ? goal : null,
      notes: effectiveSessionType === 'cluster' ? notes : null,
      requested: count || results.length,
      answered: results.length,
      byRating: results.reduce((acc, r) => {
        const k = mode === 'mc'
          ? (r.correct ? 'correct' : 'incorrect')
          : String(r.rating || 'unknown').toLowerCase();
        acc[k] = (acc[k] || 0) + 1;
        return acc;
      }, {}),
      score: Math.round(
        (results.filter((r) => mode === 'mc'
          ? r.correct === true
          : ['good', 'easy'].includes(String(r.rating).toLowerCase())
        ).length /
          results.length) *
          100,
      ),
      scheduled,
      skipped,
      skippedReason: skipped
        ? 'cluster/synthetic session IDs (no real Anki cardId)'
        : null,
      failures,
      // Persist the full quiz payload (questions, options, cluster background)
      // so the history view can replay the quiz without re-fetching from Anki.
      // For cluster sessions this is the LLM-generated quiz; for daily sessions
      // it's the Anki deck cards as shown.
      quiz: Array.isArray(quiz) ? quiz : null,
      results,
    };

    await fsp.writeFile(LAST_RESULTS, JSON.stringify(summary, null, 2));
    await fsp.appendFile(HISTORY, JSON.stringify(summary) + '\n');

    res.json({ saved: true, scheduled, summary });
  } catch (e) { next(e); }
});

app.get('/api/last-results', async (_req, res) => {
  try {
    const buf = await fsp.readFile(LAST_RESULTS, 'utf8').catch(() => null);
    if (!buf) return res.json({ exists: false });
    res.type('application/json').send(buf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/history', async (_req, res) => {
  try {
    const buf = await fsp.readFile(HISTORY, 'utf8').catch(() => '');
    const lines = buf.split('\n').filter(Boolean);
    const entries = lines.map((l) => JSON.parse(l));
    // List view: drop the heavy `quiz` payload and `results` to keep the
    // response small. Detail view re-fetches by index.
    const summary = entries.map((e, i) => ({
      index: i,
      finishedAt: e.finishedAt,
      deck: e.deck,
      mode: e.mode,
      sessionType: e.sessionType || 'daily',
      hasGoal: typeof e.goal === 'string' && e.goal.length > 0,
      hasNotes: typeof e.notes === 'string' && e.notes.length > 0,
      requested: e.requested,
      answered: e.answered,
      score: e.score,
      byRating: e.byRating,
      hasQuiz: !!e.quiz,
    }));
    res.json({ count: entries.length, history: summary });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/history/:index — full quiz payload for one past session, including
// the original questions, options, cluster background, and Tom's picks.
app.get('/api/history/:index', async (req, res) => {
  try {
    const idx = parseInt(req.params.index, 10);
    if (!Number.isFinite(idx) || idx < 0) {
      return res.status(400).json({ error: 'index must be a non-negative integer' });
    }
    const buf = await fsp.readFile(HISTORY, 'utf8').catch(() => '');
    const lines = buf.split('\n').filter(Boolean);
    if (idx >= lines.length) {
      return res.status(404).json({ error: `no history entry at index ${idx} (have ${lines.length})` });
    }
    const entry = JSON.parse(lines[idx]);
    res.json({ index: idx, ...entry });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Error handler
app.use((err, _req, res, _next) => {
  console.error('[error]', err);
  // 503, not 502/504: Cloudflare replaces those bodies with its own HTML page.
  const status = err.code === 'ANKI_UNREACHABLE' ? 503 : 500;
  res.status(status).json({ error: err.message || String(err) });
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    const tutorCfg = tutorLib.getTutorConfig();
    console.log(
      `[anki-quizzer] listening on :${PORT}, ANKI_URL=${ANKI_URL}` +
      (process.env.LLM_API_KEY ? ' LLM=ON' : ' LLM=OFF') +
      (tutorCfg.configured ? ` TUTOR=ON(${tutorCfg.apiUrl})` : ' TUTOR=OFF'),
    );
  });
}

module.exports = { app, db };
