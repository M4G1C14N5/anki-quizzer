// Socratic Tutoring helpers: Mission Control proxy, card query/budgeting,
// skill persistence, and Anki apply payload validation.

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const MAX_CARDS = 200;
const MAX_CONTEXT_CHARS = 56000; // safely below MC's 60,000-char MAX_CONTEXT
const MAX_CARD_FIELD_CHARS = 4000;
const MAX_STORED_SESSIONS = 50;

const EASE_TO_RATING = {
  1: 'again',
  2: 'hard',
  3: 'good',
  4: 'easy',
};

function getTutorConfig(env = process.env) {
  const apiUrl = String(env.MC_API_URL || '').trim().replace(/\/+$/, '');
  const secret = String(env.MC_TUTOR_SECRET || env.INTERNAL_API_SECRET || '').trim();
  const publicUrl = String(env.MC_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  return {
    apiUrl,
    secret,
    publicUrl,
    configured: Boolean(apiUrl && secret),
  };
}

function escapeAnkiTerm(str) {
  return String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildCardQuery({ deck, tag }) {
  const cleanDeck = typeof deck === 'string' ? deck.trim() : '';
  const cleanTag = typeof tag === 'string' ? tag.trim() : '';
  const hasDeck = Boolean(cleanDeck && cleanDeck !== 'All');
  const hasTag = Boolean(cleanTag);

  if (!hasDeck && !hasTag) {
    return { error: 'Pick a deck or a tag to start a tutoring session.' };
  }

  const parts = [];
  if (hasDeck) parts.push(`deck:"${escapeAnkiTerm(cleanDeck)}"`);
  if (hasTag) parts.push(`tag:"${escapeAnkiTerm(cleanTag)}"`);

  let label;
  if (hasDeck && hasTag) label = `${cleanDeck} (#${cleanTag})`;
  else if (hasDeck) label = cleanDeck;
  else label = `#${cleanTag}`;

  return {
    query: parts.join(' '),
    label,
    deckName: hasDeck ? cleanDeck : 'All',
    tag: hasTag ? cleanTag : null,
  };
}

function sanitizeSkillsForStart(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const name = typeof s.name === 'string' ? s.name.trim().slice(0, 120) : '';
    const level = Number(s.level);
    if (!name || seen.has(name)) continue;
    if (!Number.isInteger(level) || level < 0 || level > 5) continue;
    seen.add(name);
    out.push({ name, level });
    if (out.length >= 30) break;
  }
  return out;
}

function fitCardsToContextBudget({
  deckLabel,
  target,
  skills = [],
  rawCards = [],
  maxCards = MAX_CARDS,
  maxContextChars = MAX_CONTEXT_CHARS,
}) {
  const cleanSkills = sanitizeSkillsForStart(skills);
  const cleaned = [];
  const seen = new Set();
  for (const c of rawCards) {
    if (!c) continue;
    const id = Number(c.id);
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
    const front = String(c.front || '').trim().slice(0, MAX_CARD_FIELD_CHARS);
    const back = String(c.back || '').trim().slice(0, MAX_CARD_FIELD_CHARS);
    if (!front) continue;
    seen.add(id);
    cleaned.push({ id, front, back });
  }

  const chosen = [];
  const baseOverhead = JSON.stringify({
    deck: deckLabel,
    target,
    skills: cleanSkills,
    cards: [],
  }).length;
  let runningLen = baseOverhead;

  for (const card of cleaned) {
    if (chosen.length >= maxCards) break;
    const cardLen = JSON.stringify(card).length + (chosen.length ? 1 : 0);
    if (runningLen + cardLen > maxContextChars) break;
    chosen.push(card);
    runningLen += cardLen;
  }

  return {
    cards: chosen,
    totalAvailable: cleaned.length,
    truncated: chosen.length < cleaned.length,
  };
}

function easeToRating(ease) {
  return EASE_TO_RATING[Number(ease)] || null;
}

function validateApplyPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Request body must be a JSON object.' };
  }

  const ratings = [];
  const seenIds = new Set();
  if (raw.ratings != null) {
    if (!Array.isArray(raw.ratings)) return { error: 'ratings must be an array.' };
    for (const [i, r] of raw.ratings.entries()) {
      const cardId = r && Number(r.cardId);
      const ease = r && Number(r.ease);
      if (!Number.isSafeInteger(cardId) || cardId <= 0) {
        return { error: `ratings[${i}].cardId must be a valid Anki card id.` };
      }
      if (seenIds.has(cardId)) continue;
      if (!easeToRating(ease)) {
        return { error: `ratings[${i}].ease must be 1, 2, 3, or 4.` };
      }
      seenIds.add(cardId);
      ratings.push({ cardId, ease, rating: easeToRating(ease) });
    }
  }

  const newCards = [];
  if (raw.newCards != null) {
    if (!Array.isArray(raw.newCards)) return { error: 'newCards must be an array.' };
    for (const [i, c] of raw.newCards.entries()) {
      const front = c && typeof c.front === 'string' ? c.front.trim() : '';
      const back = c && typeof c.back === 'string' ? c.back.trim() : '';
      const deckName = c && typeof c.deckName === 'string' ? c.deckName.trim() : '';
      if (!front || !back) {
        return { error: `newCards[${i}] requires both front and back text.` };
      }
      if (!deckName || deckName === 'All') {
        return { error: `newCards[${i}] requires a specific target deck.` };
      }
      const tags = Array.isArray(c.tags)
        ? c.tags.map((t) => String(t || '').trim().replace(/\s+/g, '-')).filter(Boolean).slice(0, 10)
        : [];
      newCards.push({ front, back, deckName, tags });
    }
  }

  const skills = sanitizeSkillsForStart(raw.skills || []);
  return { ratings, newCards, skills };
}

// --- Local JSON storage ------------------------------------------------

function skillScopeKey(deck, tag) {
  return `${String(deck || 'All').trim()}::${String(tag || '').trim()}`;
}

async function readJsonFile(filePath, fallback) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
  await fsp.rename(tmp, filePath);
}

async function loadSavedSkills(dataDir, deck, tag) {
  const store = await readJsonFile(path.join(dataDir, 'tutor-skills.json'), {});
  const entry = store[skillScopeKey(deck, tag)];
  if (!entry || !Array.isArray(entry.skills)) return [];
  return sanitizeSkillsForStart(entry.skills);
}

async function saveSkills(dataDir, deck, tag, skills) {
  const clean = sanitizeSkillsForStart(skills);
  if (!clean.length) return;
  const filePath = path.join(dataDir, 'tutor-skills.json');
  const store = await readJsonFile(filePath, {});
  store[skillScopeKey(deck, tag)] = {
    deck: deck || 'All',
    tag: tag || null,
    updatedAt: new Date().toISOString(),
    skills: clean,
  };
  await writeJsonFile(filePath, store);
}

async function saveSessionMeta(dataDir, taskId, meta) {
  const filePath = path.join(dataDir, 'tutor-sessions.json');
  const store = await readJsonFile(filePath, {});
  store[taskId] = {
    ...store[taskId],
    ...meta,
    updatedAt: new Date().toISOString(),
  };
  const keys = Object.keys(store);
  if (keys.length > MAX_STORED_SESSIONS) {
    keys
      .sort((a, b) => String(store[a]?.updatedAt || '').localeCompare(String(store[b]?.updatedAt || '')))
      .slice(0, keys.length - MAX_STORED_SESSIONS)
      .forEach((k) => { delete store[k]; });
  }
  await writeJsonFile(filePath, store);
  return store[taskId];
}

async function getSessionMeta(dataDir, taskId) {
  const store = await readJsonFile(path.join(dataDir, 'tutor-sessions.json'), {});
  return store[taskId] || null;
}

// --- Mission Control HTTP client --------------------------------------

async function mcRequest(config, apiPath, { method = 'GET', body = null, timeoutMs = 15000 } = {}) {
  if (!config || !config.configured) {
    const err = new Error('Tutor integration is not configured (set MC_API_URL and MC_TUTOR_SECRET).');
    err.status = 503;
    throw err;
  }
  const url = `${config.apiUrl}${apiPath}`;
  const headers = {
    Authorization: `Bearer ${config.secret}`,
    Accept: 'application/json',
  };
  const opts = {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body != null) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, opts);
  } catch (e) {
    const err = new Error(`Could not reach Mission Control (${e.message})`);
    err.status = 502;
    throw err;
  }
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { error: text || `Mission Control HTTP ${res.status}` };
  }
  return { status: res.status, body: parsed };
}

module.exports = {
  MAX_CARDS,
  MAX_CONTEXT_CHARS,
  getTutorConfig,
  escapeAnkiTerm,
  buildCardQuery,
  sanitizeSkillsForStart,
  fitCardsToContextBudget,
  easeToRating,
  validateApplyPayload,
  skillScopeKey,
  loadSavedSkills,
  saveSkills,
  saveSessionMeta,
  getSessionMeta,
  mcRequest,
};
