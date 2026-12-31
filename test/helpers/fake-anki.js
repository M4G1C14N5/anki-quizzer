// A small in-memory AnkiConnect. Records every call so tests can check what was (not) written.
const http = require('node:http');

const { READ_ACTIONS } = require('../../lib/anki');

// [deck, tags, front, back]
const SAMPLE = [
  ['Linux', 'cli-basics filesystem', 'pwd', 'Print working directory'],
  ['Linux', 'cli-basics filesystem', 'ls', 'List directory contents'],
  ['Linux', 'cli-basics filesystem', 'mkdir [directory]', 'Create a new directory'],
  ['Linux', 'cli-basics filesystem', 'rm -r [directory]', 'Remove a directory and all its contents recursively'],
  ['Linux', 'cli-basics filesystem', 'cp [source] [destination]', 'Copy a file or directory'],
  ['Linux', 'cli-basics archives', 'tar -czvf [name.tar.gz] [files]', 'Compress files into a tar.gz archive'],
  ['Linux', 'cli-basics networking ssh', 'ssh user@host', 'Connect to a remote host via SSH'],
  ['Git', 'cli-basics git-basics', 'What does git init do?', 'Initialize a new Git repository'],
  ['Git', 'cli-basics git-basics', 'What does git status show?', 'Show the working directory status (modified, staged, untracked files)'],
  ['Git', 'cli-basics git-basics', 'What does git commit -m "[message]" do?', 'Commit staged changes with a message'],
  ['Git', 'cli-basics git-remotes', 'What does git push do?', 'Push committed changes to the remote repository'],
  ['Docker', 'docker-basics', 'What is Docker?', 'A platform for running applications in portable containers.'],
  ['Docker', 'docker-basics dockerfile', 'What is a Dockerfile?', 'A plain-text file with build instructions for an image.'],
  ['Docker', 'docker-basics dockerfile', "What's the difference between CMD and ENTRYPOINT?", 'CMD is overridden by `docker run <image> other_cmd`. ENTRYPOINT always runs.'],
  ['Docker', 'docker-networking firewall-concepts', "What does Docker port mapping '3001:3000' mean?", 'Host port 3001 forwards to container port 3000.'],
  ['UFW', 'firewall-concepts', 'What is UFW?', 'Uncomplicated Firewall, a tool that wraps iptables.'],
  ['UFW', 'docker-networking firewall-concepts', 'What is the DOCKER-USER chain?', 'The iptables chain where custom Docker forwarding rules live.'],
  ['UFW', 'cli-basics firewall-rules', 'How do you allow SSH traffic in UFW?', 'ufw allow 22/tcp'],
  ['UFW', 'cli-basics firewall-rules', 'How do you block HTTP traffic in UFW?', 'ufw deny 80'],
  ['Machine Learning', 'knn scikit-learn', 'Instantiate a KNN classifier', 'from sklearn.neighbors import KNeighborsClassifier\n\nknn = KNeighborsClassifier(n_neighbors=15)\n\nn_neighbors is the k value.'],
  ['Machine Learning', 'knn scikit-learn', 'Predict on unlabeled data with .predict()', 'X_new = ...   # 2D NumPy array\n\npredictions = knn.predict(X_new)\n\nReturns one value for each row.'],
  ['Machine Learning', 'knn scikit-learn', 'Full KNN example', 'from sklearn.neighbors import KNeighborsClassifier\n\n# Step 1: separate features and target\nX = df[["day", "eve"]].values\ny = df["churn"].values\nknn = KNeighborsClassifier(n_neighbors=15)\nknn.fit(X, y)\nprint(knn.predict(X_new))'],
  ['Machine Learning', 'scikit-learn supervised-learning', 'Separate features and target', 'X = df[["day", "eve"]].values\ny = df["churn"].values'],
  ['Machine Learning', 'supervised-learning', 'What is supervised learning?', 'Learning from data where the values to be predicted are already known.'],
  ['Machine Learning', 'unsupervised-learning', 'What is unsupervised learning?', 'Uncovering hidden patterns and structures from unlabeled data.'],
];

const sampleCards = () => SAMPLE.map(([deck, tags, front, back], i) => ({
  id: 1001 + i, note: 501 + i, deck, tags: tags.split(' '), front, back, due: i % 4 === 0,
}));

async function startFakeAnki(cards = sampleCards()) {
  const fake = { cards, calls: [], down: false };
  const answer = (action, p) => {
    switch (action) {
      case 'version': return 6;
      case 'deckNames': return [...new Set(fake.cards.map((c) => c.deck))].sort();
      case 'getTags': return [...new Set(fake.cards.flatMap((c) => c.tags))].sort();
      case 'findCards': {
        const deck = /deck:"([^"]+)"/.exec(p.query)?.[1];
        return fake.cards
          .filter((c) => (!deck || c.deck === deck) && (!p.query.includes('is:due') || c.due))
          .map((c) => c.id);
      }
      case 'findNotes': return fake.cards.map((c) => c.note);
      // Like the real one: no tags here, and an empty object for an unknown id.
      case 'cardsInfo': return p.cards.map((id) => {
        const c = fake.cards.find((x) => x.id === id);
        return c ? {
          cardId: c.id, note: c.note, deckName: c.deck, interval: c.interval ?? 1, factor: 2500, reps: c.reps ?? 1, lapses: 0,
          queue: c.suspended ? -1 : 2,
          fields: { Front: { value: c.front, order: 0 }, Back: { value: c.back, order: 1 } },
        } : {};
      });
      case 'notesInfo': return p.notes.map((id) => {
        const c = fake.cards.find((x) => x.note === id);
        return c ? { noteId: c.note, tags: c.tags } : {};
      });
      // Like the real one: a missing card gives false, and answering unsuspends a card.
      case 'answerCards': return p.answers.map(({ cardId, ease }) => {
        const c = fake.cards.find((x) => x.id === cardId);
        if (!c) return false;
        Object.assign(c, { due: false, suspended: false, reps: (c.reps ?? 1) + 1, interval: ease === 1 ? 1 : (c.interval ?? 1) * ease });
        return true;
      });
      default: return null;
    }
  };
  const server = http.createServer((req, res) => {
    if (fake.down) return req.socket.destroy();
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      let call;
      try { call = JSON.parse(body); } catch { return req.socket.destroy(); } // the app was stopped in the middle of a request
      const { action, params = {} } = call;
      fake.calls.push({ action, params });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ result: answer(action, params), error: null }));
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.writes = () => fake.calls.filter((c) => !READ_ACTIONS.has(c.action));
  fake.answered = () => fake.calls.filter((c) => c.action === 'answerCards').flatMap((c) => c.params.answers);
  fake.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return fake;
}

module.exports = { startFakeAnki, sampleCards };
