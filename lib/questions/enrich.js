// Optional: asks the LLM for questions that connect two linked cards from different decks, and adds
// them to the bank. The right answer is always one of the two cards' own text. Quizzes never wait for this.

const { transaction } = require('../db');
const { listCards, linkedCards } = require('../cards');
const { storeQuestion } = require('./bank');
const { brief, tooSimilar } = require('./generate');

const MIN_LINK = 1;

const PROMPT = `Two flashcards from different decks share the topic {{tags}}.

{{cards}}

Write one multiple-choice question that makes the learner connect the two cards. The right answer must be
exactly what card A or card B says, so do not write the right answer yourself: only say which card it is.
Never ask the learner to write a program. Do not give the answer away in the question.

Return only JSON:
{"question": "...", "answerCard": "A" or "B", "wrong": [{"text": "...", "why": "why this is wrong"}, 3 in total], "explanation": "how the two cards connect, 1-2 sentences"}`;

// Pairs that have no such question yet, strongest link first.
function openPairs(db) {
  const done = new Set(db.prepare("SELECT slot FROM questions WHERE source = 'llm' AND status = 'active'").all().map((r) => r.slot));
  const pairs = new Map();
  for (const card of listCards(db)) {
    for (const other of linkedCards(db, card.id, { limit: 3, otherDecks: true })) {
      const [a, b] = card.id < other.id ? [card, other] : [other, card];
      const slot = `llm:${a.id}-${b.id}`;
      if (other.strength >= MIN_LINK && !done.has(slot)) pairs.set(slot, { slot, a, b, tags: other.shared, strength: other.strength });
    }
  }
  return [...pairs.values()].sort((x, y) => y.strength - x.strength);
}

// Turns a reply into a question, or throws with the reason it is not usable.
function checkReply(reply, pair) {
  const text = (v, max) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s || s.length > max) throw new Error('missing or too long text');
    return s;
  };
  const prompt = text(reply?.question, 500);
  const card = { A: pair.a, B: pair.b }[reply?.answerCard];
  if (!card) throw new Error('answerCard is not A or B');
  const answer = brief(card.back);
  if (prompt.toLowerCase().includes(answer.toLowerCase())) throw new Error('the question contains the answer');
  if (!Array.isArray(reply.wrong) || reply.wrong.length !== 3) throw new Error('needs exactly 3 wrong options');
  const wrong = reply.wrong.map((w) => ({ text: text(w?.text, 300), correct: false, explanation: text(w?.why, 400) }));
  const all = [answer, ...wrong.map((w) => w.text)];
  if (all.some((x, i) => all.slice(i + 1).some((y) => tooSimilar(x, y)))) throw new Error('two options are too similar');
  return {
    cardId: card.id, slot: pair.slot, type: 'mc', skill: 'connect', source: 'llm', prompt, answer,
    options: [{ text: answer, correct: true }, ...wrong], explanation: text(reply.explanation, 600),
  };
}

async function enrichBank(db, { callLLM, limit = 5 }) {
  const result = { added: 0, rejected: [], remaining: 0 };
  const pairs = openPairs(db);
  for (const pair of pairs.slice(0, limit)) {
    const cards = [pair.a, pair.b].map((c, i) => `Card ${'AB'[i]} (deck ${c.deck})\nFront: ${c.front}\nBack: ${c.back.slice(0, 1500)}`).join('\n\n');
    const userPrompt = PROMPT.replace('{{tags}}', () => pair.tags.join(', ')).replace('{{cards}}', () => cards);
    // An LLM that can not be reached stops the run; a poor answer only skips this pair.
    const reply = await callLLM({ userPrompt, expectJson: true });
    try {
      const q = checkReply(reply, pair);
      transaction(db, () => storeQuestion(db, q, [pair.a, pair.b]));
      result.added++;
    } catch (e) {
      result.rejected.push({ cards: [pair.a.id, pair.b.id], reason: e.message });
    }
  }
  result.remaining = pairs.length - result.added;
  return result;
}

module.exports = { enrichBank, checkReply };
