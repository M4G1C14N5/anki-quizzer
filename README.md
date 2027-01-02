<div align="center">

<img src="docs/images/logo.png" alt="Quizzer" width="124" />

# Quizzer

**A self-hosted study app for your Anki flashcards.**
Pick a deck or a topic, then take a mixed quiz, go through the cards from memory, or learn live with Socrates.

[![Tests](https://github.com/M4G1C14N5/anki-quizzer/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/M4G1C14N5/anki-quizzer/actions/workflows/test.yml)

</div>

![The Study page: decks with the number of due cards, topics, how many questions and which kinds, and the buttons Quiz me, Go through the cards and Learn with Socrates](docs/images/study.webp)

Ratings go back to Anki as real reviews, and only after you confirm them. Deploy it anywhere with Docker.

> Inspired by Geoffrey Litt — [Understanding is the new bottleneck](https://www.geoffreylitt.com/2026/07/02/understanding-is-the-new-bottleneck).

---

## Features

- **Cards** — browse a deck or topic, see which cards in other decks each one is linked to, and study from memory: show the back, then rate again / hard / good / easy. Due cards come first
- **Quiz** — multiple choice, true or false, and short answers you check yourself, made from your cards and stored for reuse. A quiz can cover a deck, a topic, or everything, and mixes in linked cards from other decks
- **Questions by Socrates** — ask for new or harder questions about a deck or topic, or have your own notes turned into a quiz. They are marked, show what they were made from, and can be removed. Needs Mission Control; everything else works without AI
- **Tutor** — live Socratic tutoring through Mission Control's `socrates` agent, as a chat with a skill map, on your due cards first. Socrates also gets the quiz questions you got wrong and linked cards from other decks. History keeps the conversation
- **Real Anki reviews** — after you confirm, each rating is saved like an answer in Anki itself, and Anki picks the next date
- **Deck picker** — fetches live deck list from Anki
- **History** — every session, with its questions and your answers
- **Hotkeys** — Space to reveal and 1–4 to rate; A–D, T or F to answer, Enter for the next question
- **Simple deploy** — one Dockerfile, no build step for the frontend

## Screenshots

![A multiple choice question answered correctly, with what each wrong answer belongs to](docs/images/quiz.webp)

<sub>A quiz question. It comes from another deck that shares a topic, and the wrong answers say what they belong to.</sub>

![A chat with Socrates about firewall rules, with a skill map above it and the quick commands Hint, Easier, Harder, Tell me, Code and Finish](docs/images/socrates.webp)

<sub>A session with Socrates. The skill map on top fills in as you answer.</sub>

<sub>The screenshots use sample cards and a sample conversation.</sub>

---

## Quick Start

### Prerequisites

- Anki running with [AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on installed
- Node.js 24+ (local dev) **or** Docker (production)

### Local Development

```bash
git clone https://github.com/M4G1C14N5/anki-quizzer.git
cd anki-quizzer
cp .env.template .env
# Edit .env — set ANKI_URL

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
2. Set env vars: `PORT=4318`, `ANKI_URL=http://<anki-host>:8764`
3. Deploy — the Dockerfile handles the rest

---

## Environment Variables

See [`references/env-setup.md`](references/env-setup.md) for full setup (network topologies, troubleshooting).

Quick reference:

| Variable   | Required | Description                              |
|------------|----------|------------------------------------------|
| `PORT`     | yes      | HTTP port (default `4318`)               |
| `ANKI_URL` | yes      | AnkiConnect endpoint                     |
| `DATA_DIR`  | no       | History storage (default `./data`)       |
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
| GET    | `/api/tutor/config`    | Tutor channel availability + MC link       |
| POST   | `/api/tutor/sessions`  | Start a Socratic tutoring session via MC   |
| GET    | `/api/tutor/:taskId/messages` | Long-poll tutoring messages, map, and result |
| POST   | `/api/tutor/:taskId/messages` | Post a student answer or skill command |
| POST   | `/api/tutor/:taskId/apply` | Apply student-confirmed Anki ratings & new cards |
| POST   | `/api/tutor/:taskId/skip`  | Record skipped Anki updates without writing to Anki |
| GET    | `/api/cards?deck=&tag=`       | Cards from the local copy, with tags                       |
| GET    | `/api/cards/:id`              | One card and the cards linked to it by shared tags         |
| POST   | `/api/quiz`            | Cards to go through from memory            |
| POST   | `/api/quizzes`                | New mixed quiz: `{deck?, tag?, count, types?, connected?}`  |
| GET    | `/api/quizzes/:id`            | The quiz and the answers given so far                      |
| POST   | `/api/quizzes/:id/questions/:position/answer` | `{choice}`, or for short answers `{text}` then `{correct}` |
| POST   | `/api/quizzes/:id/finish`     | Score, weakest topics, the ratings to confirm (not written) |
| POST   | `/api/questions/jobs`         | Ask Socrates for questions: `{deck?, tag?, count}` or `{notes, goal?, count}` |
| GET    | `/api/questions/jobs/latest`  | How the last job went; stores its questions when they are done |
| GET    | `/api/questions?card=` or `?note=` | Questions by Socrates about a card or from notes |
| POST   | `/api/questions/:id/remove`   | Remove a question by Socrates, `{undo: true}` puts it back |
| GET    | `/api/notes`                  | Saved notes; `DELETE /api/notes/:id` removes one with its questions |
| GET    | `/api/questions/stats`        | What is in the question bank                               |
| POST   | `/api/finish`          | Save a finished quiz; returns the ratings to confirm |
| POST   | `/api/reviews/:id/confirm` | The Confirm button: writes the ratings to Anki |
| GET    | `/api/last-results`    | Last quiz summary                          |
| GET    | `/api/history`         | Quizzes, rounds and sessions, oldest first |
| GET    | `/api/backup`          | The whole database, as one file            |

### `POST /api/quiz`

```json
// Request
{ "deck": "Docker", "count": 10 }
```

See [docs/DESIGN.md](docs/DESIGN.md) for how questions are made and chosen.

### `POST /api/finish`

```json
// Request
{ "deck": "Docker", "count": 10, "results": [{ "id": "1494...", "rating": "good" }] }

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
| `notesInfo`       | Tags                                 |
| `answerCards`     | Save a confirmed rating as a review  |
| `addNote`         | Add a confirmed card from the tutor  |

### Scheduling

Anki's own scheduler decides. A quiz only proposes again, hard, good or easy, and nothing is saved until you confirm.
A pass on a card that is not due yet is left out unless you choose it, because Anki would push the card far ahead.

## Files

```
anki-quizzer/
├── server.js              # Express API server
├── lib/
│   ├── anki.js            # AnkiConnect client
│   ├── db.js              # SQLite and migrations
│   ├── cards.js           # Card copy, sync, links between cards
│   ├── quizzes.js         # Choosing questions, answering, scoring
│   ├── questions/         # Card kinds, generator, bank, command check
│   ├── text.js            # Card HTML to text
├── routes/quizzes.js      # Quiz and question bank routes
├── routes/socrates.js     # Questions by Socrates, and notes
├── docs/                  # Design and decisions
├── public/
│   ├── index.html         # One page: pick a subject, study it, see its cards
│   ├── styles.css
│   ├── app.js             # Subjects, cards from memory, results, history
│   ├── cards.js           # Browsing cards and their links
│   ├── quiz.js, tutor.js  # The quiz and the Socrates session
│   ├── socrates.js        # Asking Socrates for questions, notes
│   └── fonts/             # Bricolage Grotesque (OFL)
├── references/
│   ├── env-setup.md       # ANKI_URL topologies
├── Dockerfile             # Production container
├── .env.template          # Env var template
└── README.md              # This file
```

---

## Known Issues

1. **Cross-network AnkiConnect** — if Anki and the quizzer are on different Docker networks, use the Anki container's host-published port (e.g. `http://192.168.1.x:8764`) instead of the container hostname. See [env-setup.md](references/env-setup.md).
2. **Cloudflare SSL** — if self-hosting behind Cloudflare, set SSL/TLS mode to "Full" or add an origin SSL certificate for the subdomain.

## Backup

Everything that can't be rebuilt from Anki (questions, answers, history, skills) is in one SQLite file, `DATA_DIR/quizzer.db`.

- The app saves one copy a day in `DATA_DIR/backups` and keeps 7. Those are on the same disk.
- `scripts/pull-backup.sh` saves a copy on another machine: run it there once a day. It checks the file before keeping it
  and keeps 30.

```bash
QUIZZER_URL=http://localhost:4318 BACKUP_DIR=~/backups/quizzer scripts/pull-backup.sh
```

To restore: stop the app, put the copy in `DATA_DIR` as `quizzer.db`, remove `quizzer.db-wal` and `quizzer.db-shm`, start it.
