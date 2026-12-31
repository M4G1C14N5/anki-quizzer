// Works out what kind of card this is, which decides the questions it can carry.

// Programs a card may be about. Needed because a bare `top` can not be told from a word otherwise.
const PROGRAMS = new Set(`
  alias apt apt-get awk bash bg brew cargo cat cd chgrp chmod chown clear cp crontab curl cut date dd df diff dig
  dnf docker docker-compose du echo env export fg file find free gh git go grep groups gunzip gzip head helm history
  hostname hostnamectl htop id ifconfig ip iptables jobs journalctl jq kill killall kubectl less ln locate ls lsblk
  lscpu lsof make man mkdir more mount mv nano nc netplan netstat nohup node npm npx nslookup passwd pgrep ping pip
  pip3 pkill pnpm podman printenv ps psql pwd python python3 rm rmdir rsync scp sed service sh sort source sqlite3 ss
  ssh ssh-keygen sudo su systemctl tail tar tee terraform timedatectl tmux top touch traceroute tree ufw umount uname
  uniq unzip uptime uv vi vim watch wc wget which who whoami xargs yarn yum zip zsh
`.trim().split(/\s+/));

const PROSE_WORDS = /(?<![-\w])(?:the|an?|of|is|are|to|you|your|with|and)\b/i;

function looksLikeCommand(text, { quoted = false } = {}) {
  const s = text.trim();
  if (!s || s.length > 200 || s.includes('\n') || /[?:;]$/.test(s)) return false;
  // Words inside [placeholders] and quotes are free text.
  const bare = s.replace(/\[[^\]]*\]|"[^"]*"|'[^']*'/g, 'X');
  if (!quoted && PROSE_WORDS.test(bare)) return false;
  if (/^\[command\]\s/i.test(s)) return true;
  return PROGRAMS.has(s.replace(/^sudo\s+/, '').split(/\s+/)[0]);
}

const unquote = (s) => s.trim().replace(/^(['"`])(.*)\1$/s, '$2').trim();

// "How do you allow SSH traffic?" -> "Allow SSH traffic"
function taskFromQuestion(front) {
  const m = /^How (?:do|can|would|to) (?:(?:you|I) )?(.+?)\??$/is.exec(front.trim());
  const task = m ? m[1] : front.trim();
  return task[0].toUpperCase() + task.slice(1);
}

// Basic = worth being able to type from memory. Everything longer is only asked as "what does it do".
function isBasicCommand(command) {
  const words = command.replace(/^sudo\s+/, '').replace(/"[^"]*"|'[^']*'|\[[^\]]*\]/g, 'X').split(/\s+/);
  const flags = words.filter((w) => /^-/.test(w));
  return words.length <= 4
    && flags.length <= 1
    && !flags.some((f) => /^-[a-z]{3,}$/i.test(f) && !/^-name$/.test(f))
    && !/[|<>;$\\]|&&/.test(command);
}

const STATEMENT = [
  /^\s*(?:from\s+[\w.]+\s+import|import\s+[\w{*'"]|const\s|let\s|var\s|return\b|await\s|async\s|print\(|console\.|#include)/,
  /^\s*(?:def|class|for|while|if|elif|else|try|except|with|function)\b.*[:{]\s*(?:[#/].*)?$/,
  /^\s*[A-Za-z_][\w.]*(?:\[[^\]]*\])?\s*[-+*/]?=\s*(?:\.\.\.|\S*[([{'"\d])/, // assignment, but not "a = b = c" in prose
  /^\s*[A-Za-z_][\w.]*\(.*\)[;,]?\s*(?:[#/].*)?$/,
  /=>\s*\{\s*$/,
  /^\s*(?:SELECT|INSERT|UPDATE|DELETE|CREATE|FROM|WHERE|JOIN|LEFT JOIN|INNER JOIN|GROUP BY|ORDER BY)\b/,
];
const FILLER = /^\s*(?:#.*|\/\/.*|[\])}][\])};,(]*|\[.*\],?\s*(?:#.*)?)?$/; // comments, closers, array rows, blank

// The longest run of program lines in a card's back.
function findProgram(back) {
  const lines = back.split('\n');
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    const isStatement = (l) => STATEMENT.some((r) => r.test(l));
    if (!isStatement(lines[i]) && !/^\s*(?:#|\/\/)/.test(lines[i])) continue;
    let end = i;
    let statements = 0;
    while (end < lines.length && (isStatement(lines[end]) || FILLER.test(lines[end]))) {
      if (isStatement(lines[end])) statements++;
      end++;
    }
    if (statements && (!best || statements > best.statements)) best = { start: i, end, statements };
    i = end;
  }
  if (!best) return null;
  const block = lines.slice(best.start, best.end);
  while (block.length && !block[block.length - 1].trim()) block.pop();
  const indent = Math.min(...block.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length));
  return {
    code: block.map((l) => l.slice(indent)).join('\n'),
    statements: best.statements,
    leads: !lines.slice(0, best.start).some((l) => l.trim()),
  };
}

function classify({ front, back }) {
  const asked = /^What does (.+?) (?:do|show|mean)\s*\??$/is.exec(front);
  const subject = (asked ? asked[1] : front).trim();
  const inFront = unquote(subject);
  if (looksLikeCommand(inFront, { quoted: inFront !== subject })) {
    return { kind: 'command', command: inFront, meaning: back, basic: isBasicCommand(inFront) };
  }
  const inBack = unquote(back);
  if (looksLikeCommand(inBack)) {
    return { kind: 'command', command: inBack, meaning: taskFromQuestion(front), basic: isBasicCommand(inBack) };
  }
  // A program is what the card is about if the back starts with it or it is long. A couple of
  // lines further down are only an example.
  const program = findProgram(back);
  if (program && ((program.leads && program.statements >= 2) || program.statements >= 5)) {
    return { kind: 'code', code: program.code, meaning: taskFromQuestion(front) };
  }
  return { kind: 'concept' };
}

module.exports = { classify, looksLikeCommand, isBasicCommand };
