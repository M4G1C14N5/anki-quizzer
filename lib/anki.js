// AnkiConnect client.

const net = require('net');

// Node gives up on a connect after 250ms by default when the host has several addresses.
// A connection dropped by AnkiConnect's small backlog is only retried after 1s.
net.setDefaultAutoSelectFamilyAttemptTimeout(3000);

// AnkiConnect did not answer at all (as opposed to answering with an error).
function ankiUnreachable(message, cause) {
  const e = new Error(message, { cause });
  e.code = 'ANKI_UNREACHABLE';
  return e;
}

function createAnki({ url, timeoutMs = 8000 }) {
  return async function anki(action, params = {}) {
    let data;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, version: 6, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`AnkiConnect HTTP ${res.status} for action=${action}`);
      data = await res.json();
    } catch (e) {
      if (e.name === 'TimeoutError') {
        throw ankiUnreachable(`Anki is not responding (no answer in ${timeoutMs / 1000}s). Check that Anki is running.`, e);
      }
      if (e.message === 'fetch failed') {
        throw ankiUnreachable("Can't reach Anki. Check that Anki is running.", e);
      }
      throw e;
    }
    if (data.error) throw new Error(`AnkiConnect error [${action}]: ${data.error}`);
    return data.result;
  };
}

module.exports = { createAnki };
