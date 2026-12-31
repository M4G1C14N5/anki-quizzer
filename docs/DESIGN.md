# Quizzer rebuild: design

Storage choice and alternatives: [ADR-0001](adr/0001-sqlite-card-graph-and-question-bank.md).

## The three parts

| Part | Job | AI involved |
|---|---|---|
| **Cards** | Practise cards as they are written, by deck or tag, and record progress in Anki | None |
| **Quiz** | Mixed questions about the cards, across decks where tags connect them | Optional; adds questions to the bank |
| **Tutor** | A live Socratic session on a deck or tag | Yes, the `socrates` agent in Mission Control |

The navigation will be these three plus History. "Recall vs multiple choice" and "Notes-to-Quiz"
stop being top-level modes: recall is Cards, multiple choice is one question type in Quiz.

## What was wrong

- AnkiConnect's `cardsInfo` does not return tags. The code read `c.tags` from it, so every card
  looked untagged and tag grouping never worked. Tags come from `notesInfo`.
- The HTML stripper removed anything in angle brackets, so `docker run <image>` was shown as
  `docker run `.
- Ratings are saved with `setDueDate`, which moves the due date but is not a review: Anki's own
  history does not record it (102 of 115 cards show 0 reviews). `answerCards` runs Anki's
  real scheduler. Phase 2 switches to it.
- Quizzes wrote to Anki when they ended, without asking. Now see "Writing to Anki".
- Questions were cached by the exact set of cards picked. The pick is random, so the cache almost
  never matched.

## Data model

```
cards ──< card_tags >── tag_stats        copy of Anki, rebuilt by sync
  │
  └──< question_cards >── questions      question bank
                              │
quizzes ──< quiz_questions >──┘          what was asked, and the answers
```

- **cards**: Anki card id, deck, front and back as text, due state, `content_hash`, `deleted_at`.
- **card_tags**, **tag_stats**: which card has which tag; per tag the number of cards and decks and its
  weight, `ln(cards / cards with this tag)`.
- **Links** are computed: two cards are linked with the sum of the weights of the tags they share.
- **questions**: type, skill, prompt, code, options, answer, explanation, `source` (`card` or `llm`),
  `status`. A unique `key` makes generation repeatable without duplicates.
- **question_cards**: every card a question takes text from, with that card's `content_hash` at the time.
  If a card changes or is deleted, its questions are retired and new ones are made. Retired questions
  stay in the table so old quizzes can still be shown.
- **quizzes**, **quiz_questions**: the scope, the questions in order, and each answer.

## Sync

Reads all notes and cards, in batches, one request at a time (AnkiConnect drops connections in a
burst). Runs when a request finds the copy older than a minute. If Anki is down, the last copy is
used. If Anki returns no cards at all but we have some, the sync is refused: an empty collection is far
more likely to be a profile that has not loaded than a real mass delete.

## Questions

Made by code from the cards, so the answer is always card text.

| Card kind | How it is recognised | Multiple choice | True/false | Short answer |
|---|---|---|---|---|
| Command | front is a command, or asks what one does, or the back is one | what does it do; which command does this | command + description | write it, **basic commands only** |
| Code | back contains program lines | what does this program do | - | explain what it does |
| Concept | everything else | pick the answer | definitions only | answer in your own words |

- **Basic command**: at most 4 words without `sudo`, at most 1 flag, no bundled flags longer than
  2 letters, no pipes. `git commit -m` is asked as "write it"; `tar -czvf` only as "what does it do".
- **Code is read, never written.** A back counts as a program if it starts with one or has 5 or more program lines.
- **True/false** always comes in pairs, one true and one false. A false statement never pairs two concepts where
  one card names the other: the definition of supervised learning is also true of regression.
- **Wrong options** come from the most closely linked cards of the same kind, other decks included. Text too
  similar to the right answer is skipped, because it could also be right.
- **Short answers are marked by Tom.** For commands the app suggests right or wrong; he can overrule it.

LLM questions are an extra: a separate step asks for questions about cards that are linked across decks,
checks the reply, and stores them in the same bank. The right answer still has to be a card's text.
A quiz never waits for it.

## Choosing a quiz

Input: deck, tag or everything; number of questions; question types. Cards that are due, were answered wrong,
or were asked least go first. For a deck, up to 1 in 5 questions comes from linked cards in other decks, marked
as such; this can be turned off. For each card the least-asked stored question is used. The type mix aims for
half multiple choice, a fifth true/false and the rest short answer. A small deck gives a shorter quiz.

## Writing to Anki

Ending a quiz stores its ratings as a **review** and shows them. Tom can change or drop each one; only Confirm
(`POST /api/reviews/:id/confirm`) writes them, once. The normal Anki client refuses every action that is not
a known read. Only `lib/anki-writer.js` changes Anki, and only the confirm routes for reviews and tutoring results
use it. `test/no-unconfirmed-writes.test.js` fails if a quiz writes earlier.

## Tutor: feasibility

Feasible as it is. Mission Control's `/api/tutor/*` and the `socrates` agent already run the skill
(diagnostic, 0-5 skill map, strict levels), and results are confirmed before anything is written to Anki. The
contract stays unchanged. Limits: 5 sessions a day, one at a time, up to a minute to start. Phase 3 improves what
we send: the cards of a topic together with linked cards from other decks, and those answered wrong in quizzes.

## Tests

- **Unit** (`node --test`): card kinds, generators, grading, tag weights, choosing.
- **Integration**: the real app and SQLite against a fake AnkiConnect over HTTP, which records every action so
  tests can assert that nothing was written.
- **End to end**: Playwright on desktop and phone sizes, with screenshots.
- All three run in GitHub Actions on every PR.

## Phases

1. This document, data layer, question bank, quiz API. The current multiple-choice mode uses the bank.
2. New UI for Cards and Quiz; `answerCards`; every Anki write behind a confirmation.
3. Tutor context from the graph, history in SQLite, backup of `/data`, removal of old code.
