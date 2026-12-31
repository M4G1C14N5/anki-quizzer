const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { classify, isBasicCommand } = require('../lib/questions/classify');
const { questionsFor, brief, tooSimilar } = require('../lib/questions/generate');
const { commandMatches } = require('../lib/questions/grade');
const { sampleCards } = require('./helpers/fake-anki');

const card = (front, back) => ({ id: 1, front, back, tags: [] });
const cards = sampleCards();
const find = (front) => cards.find((c) => c.front === front);
const generate = (front) => questionsFor(find(front), cards.filter((c) => c.front !== front));
const slots = (qs) => qs.map((q) => q.slot);

describe('classify', () => {
  const command = (front, back) => { const c = classify(card(front, back)); return c.kind === 'command' ? c.command : c.kind; };

  it('finds commands on either side of the card', () => {
    assert.equal(command('docker ps -a', 'List all containers'), 'docker ps -a');
    assert.equal(command('uname -a', 'Shows system information'), 'uname -a');
    assert.equal(command('[command] &', 'Runs a command in the background'), '[command] &');
    assert.equal(command('What does git init do?', 'Creates a repository'), 'git init');
    assert.equal(command("What does 'sudo ufw allow from 10.0.0.1 to any port 22' mean?", 'Allows one address'), 'sudo ufw allow from 10.0.0.1 to any port 22');
    assert.equal(command('How do you block HTTP traffic in UFW?', 'ufw deny 80'), 'ufw deny 80');
    assert.equal(classify(card('How do you block HTTP traffic in UFW?', 'ufw deny 80')).meaning, 'Block HTTP traffic in UFW');
  });

  it('does not take prose for commands', () => {
    for (const front of ['find the derivative of a product', 'What is top of mind?', 'overfitting', "What does '8000:8001/tcp' mean?"]) {
      assert.equal(command(front, 'Some explanation of it.'), 'concept', front);
    }
  });

  it('finds programs, but not an example of a line or two', () => {
    const c = classify(find('Instantiate a KNN classifier'));
    assert.equal(c.kind, 'code');
    assert.match(c.code, /^from sklearn/);
    assert.ok(!c.code.includes('is the k value'), 'prose is not part of the program');
    assert.equal(classify(card('Array shapes', 'X must be 2D.\n\nExample:\n  X.shape = (3, 2)\n  y.shape = (3,)')).kind, 'concept');
    assert.equal(classify(card('Naming', 'feature = predictor variable = independent variable\ntarget = response variable')).kind, 'concept');
  });

  it('calls only short commands basic', () => {
    for (const c of ['ls', 'mkdir [directory]', 'git commit -m "[a long message]"', 'sudo systemctl stop [service]', 'docker ps -a']) {
      assert.equal(isBasicCommand(c), true, c);
    }
    for (const c of ['tar -czvf [a.tar.gz] [files]', 'docker run -p 8080:80 nginx', 'ps aux | grep node', 'git log --oneline --graph']) {
      assert.equal(isBasicCommand(c), false, c);
    }
  });
});

describe('questionsFor', () => {
  it('asks to write basic commands, but only to explain long ones', () => {
    assert.ok(slots(generate('pwd')).includes('short:write'));
    const long = generate('tar -czvf [name.tar.gz] [files]');
    assert.ok(!slots(long).includes('short:write'));
    assert.ok(slots(long).includes('short:what'));
  });

  it('only asks to read programs, never to write them', () => {
    const qs = generate('Full KNN example');
    assert.deepEqual(slots(qs), ['mc:what:1', 'short:what']);
    assert.ok(qs.every((q) => q.skill === 'read-code' && q.code.includes('knn.fit(X, y)')));
  });

  it('gives multiple choice one right answer, taken from the card, and distinct options', () => {
    for (const c of cards) {
      for (const q of generate(c.front).filter((x) => x.type === 'mc')) {
        const right = q.options.filter((o) => o.correct);
        assert.equal(right.length, 1);
        assert.equal(right[0].text, q.answer);
        assert.ok(q.options.length >= 3);
        assert.equal(new Set(q.options.map((o) => o.text)).size, q.options.length);
      }
    }
  });

  it('makes true/false in pairs, each traceable to the cards it uses', () => {
    const qs = generate('pwd').filter((q) => q.type === 'tf');
    assert.deepEqual(qs.map((q) => q.answer), ['true', 'false']);
    assert.equal(qs[0].cards.length, 0);
    assert.equal(qs[1].cards.length, 1);
    for (const c of cards) {
      const n = generate(c.front).filter((q) => q.type === 'tf').length;
      assert.ok(n === 0 || n === 2, c.front);
    }
  });

  it('does not call a broader definition false', () => {
    const regression = card('What is regression?', 'Type of supervised learning used to predict continuous values.');
    const broader = { ...card('What is supervised learning?', 'Learning where the values to be predicted are already known.'), id: 2 };
    const unrelated = { ...card('What is Docker?', 'A platform for running containers.'), id: 3 };
    const wrongStatement = questionsFor(regression, [broader, unrelated]).find((q) => q.slot === 'tf:false');
    assert.match(wrongStatement.prompt, /platform for running containers/);
    assert.equal(questionsFor(regression, [broader]).some((q) => q.type === 'tf'), false);
  });

  it('is repeatable, and skips cards it can not use', () => {
    assert.deepEqual(generate('ls'), generate('ls'));
    assert.deepEqual(questionsFor(card('Picture only', ''), cards), []);
    assert.deepEqual(slots(questionsFor(card('What is Git?', 'A version control system.'), [])), ['short:explain']);
  });
});

describe('text helpers', () => {
  it('shortens to a sentence or a word boundary', () => {
    assert.equal(brief('Uses majority voting, e.g. for labels. More text.\n\nExample: x'), 'Uses majority voting, e.g. for labels.');
    const long = brief('word '.repeat(100));
    assert.ok(long.length <= 181 && long.endsWith('word…'));
  });
  it('spots answers that could both be right', () => {
    assert.equal(tooSimilar('List all containers', 'List all containers.'), true);
    assert.equal(tooSimilar('Remove a file', 'Remove a directory and all its contents'), false);
  });
});

describe('commandMatches', () => {
  it('ignores spacing, sudo, quotes and placeholder values', () => {
    assert.equal(commandMatches('sudo systemctl stop [service]', '  systemctl   stop nginx '), true);
    assert.equal(commandMatches('git commit -m "[message]"', "git commit -m 'fix the bug'"), true);
    assert.equal(commandMatches('scp [source] user@host:[destination]', 'scp a.txt tom@server:/tmp'), true);
    assert.equal(commandMatches('rm [files]', 'rm a b c'), true);
  });
  it('rejects different commands', () => {
    assert.equal(commandMatches('docker ps -a', 'docker ps'), false);
    assert.equal(commandMatches('mkdir [directory]', 'mkdir'), false);
    assert.equal(commandMatches('cat [file]', 'cat a b'), false);
    assert.equal(commandMatches('ls', ''), false);
    assert.equal(commandMatches('scp [source] user@host:[destination]', 'scp a.txt /tmp'), false);
  });
});
