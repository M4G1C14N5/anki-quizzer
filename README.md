# 🃏 Anki Quizzer

A self-hosted quiz web app for Anki flashcards. Pick a deck, answer questions in **Recall** or **Multiple Choice** mode, and have results automatically fed back into Anki's spaced-repetition scheduler.

Deploy anywhere with Docker.

> Inspired by Geoffrey Litt — [Understanding is the new bottleneck](https://www.geoffreylitt.com/2026/07/02/understanding-is-the-new-bottleneck).

---

## Features

- **Four study modes**
  - **Recall** — see front → reveal back → rate Again / Hard / Good / Easy
  - **Multiple Choice** — from the question bank, which is made from the cards; no LLM needed
  - **Notes (Session)** — generate a fresh quiz from pasted goal + notes, no deck required (see [session-mode.md](references/session-mode.md))
  - **Socratic Tutor** — live 1-on-1 Socratic tutoring through Mission Control's `socrates` agent with a live skill map, skill command buttons, and explicit confirmation before applying Anki ratings or adding new cards
- **Automatic Anki scheduling** — quiz results reschedule cards via AnkiConnect (`setDueDate` + ease adjustment)
- **Deck picker** — fetches live deck list from Anki
- **Quiz history** — persisted locally (JSONL); in-app browser coming soon
- **Hotkeys** — Space to reveal, 1–4 to rate
- **Single binary deploy** — one Dockerfile, no build step for the frontend

---

## Quick Start

### Prerequisites

- Anki running with [AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on installed
- Node.js 18+ (local dev) **or** Docker (production)

### Local Development

```bash
git clone https://github.com/M4G1C14N5/anki-quizzer.git
cd anki-quizzer
cp .env.template .env
# Edit .env — set ANKI_URL (LLM_* is optional)

npm install
node server.js
# open http://localhost:4318
```

### Docker / Production

```bash
cp .env.template .env
# Edit .env

docker build -t anki-quizzer .
docker run -d -p 4318:4318 \
  --env-file .env \
  --name anki-quizzer \
  anki-quizzer
```

### Coolify (recommended for self-hosted)

1. Point Coolify at `https://github.com/M4G1C14N5/anki-quizzer`
2. Set env vars: `PORT=4318`, `ANKI_URL=http://<anki-host>:8764`, plus `LLM_*` if using LLM modes
3. Deploy — the Dockerfile handles the rest

---

## Environment Variables

See [`references/env-setup.md`](references/env-setup.md) for full setup (network topologies, LLM vars, troubleshooting).

Quick reference:

| Variable   | Required | Description                              |
|------------|----------|------------------------------------------|
| `PORT`     | yes      | HTTP port (default `4318`)               |
| `ANKI_URL` | yes      | AnkiConnect endpoint                     |
| `DATA_DIR`  | no       | History storage (default `./data`)       |
| `LLM_API_KEY` | for notes-to-quiz | OpenAI-compatible API key      |
| `LLM_BASE_URL` | optional            | Default `https://api.minimax.io/v1`     |
| `LLM_MODEL` | optional | Default `MiniMax-M3`                     |
| `LLM_TIMEOUT_MS` | optional         | Default `30000` (use `90000` for reasoning models) |
| `ANKI_TIMEOUT_MS` | optional        | Default `8000`; how long to wait for AnkiConnect before a clear 503 |
| `MC_API_URL` | for Socratic Tutor | Mission Control API base URL (server-side proxy only) |
| `MC_TUTOR_SECRET` | for Socratic Tutor | Bearer token for Mission Control `/api/tutor/*` |
| `MC_PUBLIC_URL` | optional | Dashboard link shown for approval/recovery |

---

## API Endpoints

| Method | Path                   | Description                                |
|--------|------------------------|--------------------------------------------|
| GET    | `/api/health`          | Fast liveness check                        |
| GET    | `/api/health/full`     | AnkiConnect reachability probe             |
| GET    | `/api/decks`           | List all decks from Anki                   |
| GET    | `/api/tags`            | List tags (all or scoped to `?deck=...`)   |
| GET    | `/api/tutor/config`    | Tutor channel availability + MC link       |
| GET    | `/api/tutor/preview`   | Matching card count + saved skills for deck/tag |
| POST   | `/api/tutor/sessions`  | Start a Socratic tutoring session via MC   |
| GET    | `/api/tutor/:taskId/messages` | Long-poll tutoring messages, map, and result |
| POST   | `/api/tutor/:taskId/messages` | Post a student answer or skill command |
| POST   | `/api/tutor/:taskId/apply` | Apply student-confirmed Anki ratings & new cards |
| POST   | `/api/tutor/:taskId/skip`  | Record skipped Anki updates without writing to Anki |
| GET    | `/api/cards?deck=&tag=`       | Cards from the local copy, with tags                       |
| GET    | `/api/cards/:id`              | One card and the cards linked to it by shared tags         |
| GET    | `/api/topics?deck=`           | Tags, the decks they connect, and how specific they are    |
| POST   | `/api/quiz`            | Start a quiz → returns N cards             |
| POST   | `/api/quizzes`                | New mixed quiz: `{deck?, tag?, count, types?, connected?}`  |
| GET    | `/api/quizzes/:id`            | The quiz and the answers given so far                      |
| POST   | `/api/quizzes/:id/questions/:position/answer` | `{choice}`, or for short answers `{text}` then `{correct}` |
| POST   | `/api/quizzes/:id/finish`     | Score, weakest topics, the ratings to confirm (not written) |
| GET    | `/api/questions/stats`        | What is in the question bank                               |
| POST   | `/api/questions/enrich`       | Optional: `{limit}` LLM questions that connect two decks   |
| POST   | `/api/finish`          | Save a finished quiz; returns the ratings to confirm |
| POST   | `/api/reviews/:id/confirm` | The Confirm button: writes the ratings to Anki |
| POST   | `/api/session-quiz`    | Generate MC quiz from session summary + memory — see [session-mode.md](references/session-mode.md) |
| GET    | `/api/last-results`    | Last quiz summary                          |
| GET    | `/api/history`         | Full quiz history (JSONL)                  |

### `POST /api/quiz`

```json
// Request
{ "deck": "Docker", "count": 10, "mode": "recall" }
// mode: "recall" (default) | "mc"
```

See [docs/DESIGN.md](docs/DESIGN.md) for how questions are made and chosen.

### `POST /api/finish`

```json
// Request — recall mode
{ "deck": "Docker", "count": 10, "results": [{ "id": "1494...", "rating": "good" }] }

// Request — multiple choice mode
{ "deck": "Docker", "count": 10, "results": [{ "id": "1494...", "correct": true }] }

// Response
{ "saved": true, "review": { "id": 7, "ratings": [{ "cardId": 1494, "rating": "good" }] }, "summary": { ... } }
```

---

## AnkiConnect Endpoints Used

| Action            | Purpose                              |
|-------------------|--------------------------------------|
| `version`         | Health probe                         |
| `deckNames`       | Populate deck picker                 |
| `findCards`       | Random card selection by deck query  |
| `cardsInfo`       | Fetch card fields, interval, ease    |
| `setDueDate`      | Reschedule cards by rating           |
| `setEaseFactors`  | Adjust ease (absolute, in 1000ths)   |

### Scheduling Policy

| Rating    | Interval effect           | Ease delta |
|-----------|---------------------------|------------|
| Again     | Due immediately (day 0)   | −50        |
| Hard      | Due immediately (day 0)   | −50        |
| Good      | +1 day                    | 0          |
| Easy      | +4 days                   | +100       |
| MC correct | Same as Good             | 0          |
| MC wrong   | Same as Again            | −50        |

---

## Files

```
anki-quizzer/
├── server.js              # Express API server
├── lib/
│   ├── anki.js            # AnkiConnect client
│   ├── db.js              # SQLite and migrations
│   ├── cards.js           # Card copy, sync, links between cards
│   ├── quizzes.js         # Choosing questions, answering, scoring
│   ├── questions/         # Card kinds, generator, bank, command check, LLM extras
│   ├── text.js            # Card HTML to text
│   ├── llm.js             # OpenAI-compatible LLM client (timeout, retry, strip thinking blocks)
│   └── prompts.js         # Prompt for notes-to-quiz
├── routes/quizzes.js      # Quiz and question bank routes
├── docs/                  # Design and decisions
├── public/
│   ├── index.html         # 3-screen SPA
│   ├── styles.css         # Dark theme
│   └── app.js             # Frontend logic
├── references/
│   ├── env-setup.md       # ANKI_URL topologies + LLM env vars
│   ├── session-mode.md    # POST /api/session-quiz deep dive
├── Dockerfile             # Production container
├── .env.template          # Env var template
└── README.md              # This file
```

---

## Known Issues

1. **Cross-network AnkiConnect** — if Anki and the quizzer are on different Docker networks, use the Anki container's host-published port (e.g. `http://192.168.1.x:8764`) instead of the container hostname. See [env-setup.md](references/env-setup.md).
2. **Sub-minute scheduling** — AnkiConnect only supports day-granularity for `setDueDate`. "Again" and "Hard" use `days: "0"` which marks cards due immediately.
3. **Cloudflare SSL** — if self-hosting behind Cloudflare, set SSL/TLS mode to "Full" or add an origin SSL certificate for the subdomain.
4. **Reasoning-model latency** — notes-to-quiz on a reasoning model (MiniMax-M3) takes ~30–45s. Default `LLM_TIMEOUT_MS=30000` is too tight; bump to `90000`.
5. **Reasoning-model JSON parsing** — reasoning models emit `<think>...</think>` blocks even with `response_format=json_object`. `lib/llm.js` strips them before parsing; if you swap providers and this regresses, check that strip first.
