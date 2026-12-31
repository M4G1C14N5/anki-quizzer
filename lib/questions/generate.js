// Card -> questions, by code only. Every answer is text from a card.
// Pure: the same cards always give the same questions.

const { classify } = require('./classify');

// Raise this when the questions themselves change: the bank is then remade.
const GENERATOR_VERSION = 1;

const WRONG_OPTIONS = 3;
const MIN_WRONG_OPTIONS = 2;
const ENOUGH_WRONG = 12;
const MAX_OPTION_CHARS = 180;

const STOP_WORDS = new Set('the and for with from into that this are you your its how what does all any can'.split(' '));
const words = (s) => new Set((s.toLowerCase().match(/[a-z0-9]{2,}/g) || []).filter((w) => !STOP_WORDS.has(w)));
const flat = (s) => s.toLowerCase().replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim();

// Text this close to the right answer could be right as well.
function tooSimilar(a, b) {
  const x = flat(a);
  const y = flat(b);
  if (!x || !y || x.includes(y) || y.includes(x)) return true;
  const wa = words(a);
  const wb = words(b);
  const shared = [...wa].filter((w) => wb.has(w)).length;
  return shared / Math.max(1, wa.size + wb.size - shared) > 0.5;
}

// Long backs become one option-sized line.
function brief(text) {
  const main = text.split(/\n\s*\n(?=\s*(?:Examples?|Note)\b)/i)[0];
  const line = main.replace(/\s+/g, ' ').trim();
  const sentence = /^.{25,}?[a-z)`"'\d]{2}[.!?](?=\s|$)/i.exec(line)?.[0];
  const best = sentence && !/\b(?:e\.g|i\.e|vs|etc)\.$/i.test(sentence) ? sentence : line;
  if (best.length <= MAX_OPTION_CHARS) return best;
  return `${best.slice(0, MAX_OPTION_CHARS).replace(/\s+\S*$/, '')}…`;
}

// "What is UFW?" -> "UFW". Null for anything that does not ask for a definition.
function definedTerm(front) {
  const m = /^What(?:'s| is| are) (?:an? |the )?(.+?)\?$/is.exec(front.trim());
  if (!m || /^(?:difference|relationship|main)\b/i.test(m[1])) return null;
  return m[1][0].toUpperCase() + m[1].slice(1);
}

// What a card says, in the form used for answers and options.
const described = new WeakMap();
function describe(card) {
  if (!described.has(card)) described.set(card, describeNew(card));
  return described.get(card);
}

function describeNew(card) {
  const c = classify(card);
  if (c.kind !== 'concept') return { ...c, card, text: brief(c.meaning) };
  return { ...c, card, text: brief(card.back), term: definedTerm(card.front) };
}

function pickWrong(self, others) {
  const picked = [];
  // An option that answers another sort of question, or was cut short, is easy to rule out: use those last.
  const oddOneOut = (o) => Number(Boolean(o.term) !== Boolean(self.term)) + Number(o.text.endsWith('…'));
  const ordered = self.kind === 'concept' ? [...others].sort((a, b) => oddOneOut(a) - oddOneOut(b)) : others;
  for (const o of ordered) {
    if (picked.length >= ENOUGH_WRONG) break;
    if (o.kind !== self.kind || o.card.id === self.card.id) continue;
    if (self.kind === 'command' && flat(o.command) === flat(self.command)) continue;
    if ([self, ...picked].some((p) => tooSimilar(p.text, o.text))) continue;
    picked.push(o);
  }
  return picked;
}

// Whether one card's text names the other's term. "Regression" is a kind of "supervised learning", so
// the definition of one can be true of the other, and a statement mixing them up is not simply false.
function overlaps(a, b) {
  const names = (o) => [o.term.replace(/\s*\(.*?\)/g, ''), ...[...o.term.matchAll(/\((.*?)\)/g)].map((m) => m[1])];
  const mentions = (o, other) => {
    const text = `${o.card.front} ${o.card.back}`.toLowerCase();
    return names(other).some((n) => n && text.includes(n.toLowerCase()));
  };
  return mentions(a, b) || mentions(b, a);
}

const label = (o) => (o.kind === 'command' ? o.command : o.card.front);

// `related`: other cards, most closely linked first.
function questionsFor(card, related) {
  if (!card.front.trim() || !card.back.trim()) return [];
  const self = describe(card);
  const wrong = pickWrong(self, related.filter((c) => c.front.trim() && c.back.trim()).map(describe));
  const out = [];
  const add = (slot, q, usedCards = []) => out.push({
    slot, code: null, options: null, explanation: null, ...q, cards: usedCards.map((o) => o.card),
  });

  // Two sets of wrong options, so the same question does not always look the same.
  const choice = (slot, q, textOf) => {
    for (const [n, set] of [wrong.slice(0, WRONG_OPTIONS), wrong.slice(WRONG_OPTIONS, 2 * WRONG_OPTIONS)].entries()) {
      if (set.length < (n === 0 ? MIN_WRONG_OPTIONS : WRONG_OPTIONS)) break;
      add(`${slot}:${n + 1}`, {
        type: 'mc',
        ...q,
        answer: textOf(self),
        options: [
          { text: textOf(self), correct: true },
          ...set.map((o) => ({ text: textOf(o), correct: false, explanation: `That is: ${textOf === byText ? label(o) : o.text}` })),
        ],
      }, set);
    }
  };
  const byText = (o) => o.text;
  const byCommand = (o) => o.command;

  // Always as a pair: with only true ones, "true" would always be right.
  const trueFalse = (q, other, statementOf) => {
    if (!other) return;
    add('tf:true', { type: 'tf', ...q, prompt: `True or false?\n${statementOf(self)}`, answer: 'true', explanation: self.text });
    add('tf:false', {
      type: 'tf', ...q, prompt: `True or false?\n${statementOf(other)}`, answer: 'false', explanation: self.text,
    }, [other]);
  };

  if (self.kind === 'command') {
    choice('mc:what', { skill: 'read-command', prompt: 'What does this command do?', code: self.command }, byText);
    choice('mc:which', { skill: 'pick-command', prompt: `Which command does this?\n${self.text}` }, byCommand);
    trueFalse({ skill: 'read-command', code: self.command }, wrong[0], (o) => `This command does the following: ${o.text}`);
    if (self.basic) {
      add('short:write', { type: 'short', skill: 'write-command', prompt: `Write the command.\n${self.text}`, answer: self.command });
    } else {
      add('short:what', { type: 'short', skill: 'read-command', prompt: 'What does this command do?', code: self.command, answer: self.meaning });
    }
  } else if (self.kind === 'code') {
    choice('mc:what', { skill: 'read-code', prompt: 'What is this program for? Pick the best description.', code: self.code }, byText);
    add('short:what', {
      type: 'short', skill: 'read-code', prompt: 'Explain what this program does.', code: self.code, answer: `${self.meaning}\n\n${card.back}`,
    });
  } else {
    choice('mc:answer', { skill: 'concept', prompt: card.front }, byText);
    if (self.term) {
      const other = wrong.find((o) => o.term && !overlaps(self, o));
      trueFalse({ skill: 'concept' }, other, (o) => `This is the definition of ${self.term}: ${o.text}`);
    }
    add('short:explain', { type: 'short', skill: 'concept', prompt: card.front, answer: card.back });
  }
  return out;
}

module.exports = { questionsFor, tooSimilar, brief, GENERATOR_VERSION };
