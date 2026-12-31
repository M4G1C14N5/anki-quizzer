// Checks a typed command against the card. Only a suggestion: short answers are marked by Tom.

const PLACEHOLDER = /\[[^\]]*\]|<[^>]*>/;

function tokens(command) {
  return (command.trim().replace(/^\$\s+/, '').match(/(?:\[[^\]]*\]|"[^"]*"|'[^']*'|\S)+/g) || [])
    .map((t) => t.replace(/["']/g, ''))
    .filter((t, i) => !(i === 0 && t === 'sudo'));
}

function tokenMatches(expected, given) {
  const e = expected.replace(/\buser@host\b/, '[user]@[host]');
  if (!PLACEHOLDER.test(e)) return e === given;
  const parts = e.split(new RegExp(PLACEHOLDER, 'g'));
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (given.length <= parts.join('').length || !given.startsWith(first) || !given.endsWith(last)) return false;
  let at = first.length;
  for (const p of parts.slice(1, -1)) {
    const found = given.indexOf(p, at + 1);
    if (found < 0) return false;
    at = found + p.length;
  }
  return true;
}

function commandMatches(expected, given) {
  const e = tokens(expected);
  const g = tokens(given);
  // "[files]" at the end can stand for several words.
  const open = e.length > 0 && /^\[[^\]]*s\]$/.test(e[e.length - 1]);
  if (g.length < e.length || (!open && g.length > e.length)) return false;
  return e.every((t, i) => tokenMatches(t, g[i]));
}

module.exports = { commandMatches };
