---
name: anki-quizzer
description: "Quiz yourself on Anki decks in recall or multiple-choice mode; results auto-reschedule cards via AnkiConnect."
---

# Anki Quizzer

Self-hosted flashcard quiz app with two modes: **recall** (standard flashcard) and **multiple choice** (question + 4 options). Answers feed back into Anki's spaced-repetition scheduler automatically.

## When to use

- A human wants to quiz themselves on an Anki deck and have results propagate back to Anki
- A study session needs a web UI instead of Anki's built-in review
- Multiple choice is desired for faster, more gamified knowledge checks

## How it works

1. Serve the app (Docker or Node.js)
2. Open the web UI → pick a deck → pick question count → choose Recall or MC mode
3. Answer cards in the browser
4. At the end you review the ratings; only pressing Confirm sends them to Anki

## Deployment

### Docker (any host)

```bash
git clone https://github.com/M4G1C14N5/anki-quizzer.git
cd anki-quizzer
cp .env.template .env
# Edit .env: set ANKI_URL to your Anki + AnkiConnect endpoint

docker build -t anki-quizzer .
docker run -d -p 4318:4318 --env-file .env --name anki-quizzer anki-quizzer
```

### Coolify (recommended for self-hosted AI rigs)

```bash
# Add to Coolify as a new application
# Git repo: https://github.com/M4G1C14N5/anki-quizzer
# Branch: main
# Build pack: Dockerfile
# Port: 4318
# Env vars:
#   ANKI_URL=http://<anki-host>:8764
#   PORT=4318
```

### Local development

```bash
npm install
cp .env.template .env
node server.js
# → http://localhost:4318
```

## AnkiConnect requirement

Anki must be running with the [AnkiConnect add-on](https://ankiweb.net/shared/info/2055492159) (addon ID `2055492159`).

- Anki machine: the host running Anki
- ANKI_URL format:
  - Same Docker network: `http://anki-desktop:8765`
  - Cross-network: `http://<anki-host-ip>:8764` (8764 is the host-published port)
  - Local dev: `http://localhost:8764`

## API

All endpoints are on the quizzer server (default `localhost:4318`).

| Method | Path                  | Purpose                          |
|--------|-----------------------|----------------------------------|
| GET    | `/api/health`         | Liveness                         |
| GET    | `/api/health/full`    | AnkiConnect reachability         |
| GET    | `/api/decks`          | `{decks: ["Deck1", "Deck2"]}`   |
| POST   | `/api/quiz`           | Start quiz → returns cards       |
| POST   | `/api/finish`         | Save a finished quiz, return ratings to confirm |
| POST   | `/api/reviews/:id/confirm` | Write the confirmed ratings to Anki |
| GET    | `/api/history`         | Full quiz history (JSONL)        |

## Questions

### Question bank

Multiple choice, true/false and short-answer questions are made from the cards by code, stored in
SQLite and reused. `POST /api/quizzes` builds a mixed quiz from them. See [docs/DESIGN.md](docs/DESIGN.md).
The AI in this project is Socrates, through Mission Control. Quizzes work without it.

### Quiz request

```json
POST /api/quiz
{ "deck": "Docker", "count": 10, "mode": "recall" }
```

`mode` is `"recall"` (default) or `"mc"` (multiple choice).

### Finish request

```json
POST /api/finish
{ "deck": "Docker", "count": 10, "results": [{ "id": "1494...", "rating": "good" }] }
```

For MC mode, replace `rating` with `"correct": true|false`. The server maps correct→good, incorrect→again for scheduling.

## Scheduling (AnkiConnect)

| Rating    | Effect                          |
|-----------|---------------------------------|
| Again     | Due immediately, ease −50       |
| Hard      | Due immediately, ease −50       |
| Good      | +1 day, no ease change          |
| Easy      | +4 days, ease +100              |
| MC correct | Same as Good                   |
| MC wrong  | Same as Again                   |

Uses `setDueDate` + `setEaseFactors` (absolute, in 1000ths).

## Customization

- **Hotkeys**: Space = reveal, 1/2/3/4 = rate (recall mode)
- **Question count**: 1–50 per quiz
- **Deck**: any deck in Anki, or "All decks"
- **Port**: change `PORT` env var
- **History path**: `DATA_DIR` env var (default `./data` in container)

## Troubleshooting

- **Anki unreachable**: verify ANKI_URL is correct and AnkiConnect add-on is enabled in Anki's add-ons menu
- **No cards found**: check the deck name matches exactly (case-sensitive)
- **Scheduling has no effect**: Anki must be open during quiz finish for AnkiConnect to write to the database
