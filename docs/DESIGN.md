# Quizzer rebuild: design

Decisions: [ADR-0001 storage](adr/0001-sqlite-card-graph-and-question-bank.md),
[ADR-0002 Socrates is the AI](adr/0002-socrates-is-the-ai.md).

## The three parts

| Part | Job | AI involved |
|---|---|---|
| **Cards** | Practise cards as they are written, by deck or tag, and record progress in Anki | None |
| **Quiz** | Mixed questions about the cards, across decks where tags connect them | None needed; Socrates adds new and harder questions |
| **Tutor** | A live Socratic session on a deck or tag | Socrates, live |

They are three ways to study one subject, not three sections: see "The screen". "Recall vs multiple choice" is no longer a mode: recall is Cards,
multiple choice is one question type in Quiz. Notes are one more subject next to the decks.

## What was wrong

- AnkiConnect's `cardsInfo` does not return tags. The code read `c.tags` from it, so every card
  looked untagged and tag grouping never worked. Tags come from `notesInfo`.
- The HTML stripper removed anything in angle brackets, so `docker run <image>` was shown as
  `docker run `.
- Ratings were saved with `setDueDate`, which moves the due date but is not a review: Anki's own
  history did not record it (102 of 115 cards show 0 reviews). `answerCards` runs Anki's
  real scheduler, and is what we use now.
- Quizzes wrote to Anki when they ended, without asking. Now see "Writing to Anki".
- Questions were cached by the exact set of cards picked. The pick is random, so the cache almost
  never matched.

## The screen

One page, no panels. The decks are large words; the topics (tags) are listed under them. Choosing a topic lights up every
deck it connects, which is the tag graph made visible. Below that come the ways to study the choice (quiz, cards,
Socrates), then its cards, then what was studied lately. Anything left open is offered at the top. A session shows one
thing at a time and ends on the results, with the ratings to confirm.

The header stays in view and is one line high. How many and which kinds of questions are chosen right above the buttons
and remembered. A session with Socrates is a chat: newest message at the bottom, the answer field always in reach. Mission
Control keeps the conversation, so History can show it again.

The site has an app file and icons for a phone's home screen. The link to `manifest.webmanifest` sends the sign-in cookies,
because the site is behind Cloudflare Access.

Everything on this page comes from one request for the cards (`GET /api/cards`), so choosing is instant and works from
the last copy while Anki is down. The colour is a blackboard green from the logo; size and space do the work that boxes
did before.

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
- **questions**: type, skill, prompt, code, options, answer, explanation, `source` (`card` or `socrates`),
  `status`. It tests one card or comes from one entry in **notes**, never both. A unique `key` makes generation repeatable without duplicates.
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

## Questions from Socrates

Socrates is the only AI in this project. For material the generator can not cover well, Tom presses a button and
Socrates writes questions through a Mission Control task, over the same API as tutoring. Nothing else starts one.

- **From cards:** up to 10 cards of the chosen subject with their tags, due ones first, up to 3 of them linked cards from
  other decks, plus the prompts we already have so he writes something new. Cards that already have his questions are
  skipped until the card changes.
- **From notes:** pasted text and an optional goal. The notes are kept with their questions, and can be removed. A quiz
  on notes has no ratings, because there are no Anki cards behind it.
- **What comes back** is checked one by one (`lib/questions/socrates.js`): one right answer, distinct options, an
  explanation, and either known card ids or a passage that is really in the notes. "Write this command" is only accepted
  for basic commands. The rest is dropped. The check proves where a question comes from, not that it is true.
- **Marked and removable:** a question says it is by Socrates; after answering it shows its source cards or passage and a
  remove button. A removed question stays away, even if he writes it again.
- **Limits**, enforced by Mission Control: 2 jobs a day, 15 minutes each, not while a tutoring session runs.

`question_jobs` holds each job. The page asks for the open job when it loads and every few seconds while one runs; that
request fetches and stores the result, so closing the page loses nothing. The quizzer's only link to Mission Control is
this HTTP API. It never reads or writes Mission Control's database.

## What is up for review

Going through the cards and learning with Socrates use the same choice (`upForReview` in `lib/cards.js`): cards Anki has
due, then cards never reviewed, up to the chosen number. Cards planned for later are left out. Only when nothing is due or
new do they come up, as extra practice, and the page says so. A quiz covers the whole subject but puts due cards first.

## Choosing a quiz

Input: deck, tag or everything; number of questions; question types. Cards that are due, were answered wrong,
or were asked least go first. For a deck, up to 1 in 5 questions comes from linked cards in other decks, marked
as such; this can be turned off. For each card the least-asked stored question is used, one by Socrates first. The type mix aims for
half multiple choice, a fifth true/false and the rest short answer. A small deck gives a shorter quiz.

## Writing to Anki

Ending a quiz stores its ratings as a **review** and shows them. Tom can change or drop each one; only Confirm
(`POST /api/reviews/:id/confirm`) writes them, once. The normal Anki client refuses every action that is not
a known read. Only `lib/anki-writer.js` changes Anki, and only the confirm routes for reviews and tutoring results
use it. `test/no-unconfirmed-writes.test.js` fails if a quiz writes earlier.

A confirmed rating is an `answerCards` call, so it is a real Anki review and Anki's scheduler sets the next date. Two
things a throwaway Anki showed, and what we do about them (`test/real-anki.test.js`):

- Anki counts an early review as a normal one: "good" on a card due in 10 days moved it to 22. So a pass on a card that is
  not due yet starts as "Don't save". A miss is always proposed.
- Answering a suspended card unsuspends it. So suspended cards are skipped, and the screen says so.

## Tutor: feasibility

Feasible as it is. Mission Control's `/api/tutor/*` and the `socrates` agent already run the skill
(diagnostic, 0-5 skill map, strict levels), and results are confirmed before anything is written to Anki. Limits: 5 sessions a day, one at a time, up to a minute to start.

What a session gets (`lib/tutor-background.js`): the cards, due ones first; for each card up to two quiz questions whose
latest answer in the last 30 days was wrong, with the answer given; and up to 8 cards from other decks with the
strongest tag links, as background that can't be rated. If it gets too long, the background goes before any card does.

## Tests

- **Unit** (`node --test`): card kinds, generators, grading, tag weights, choosing.
- **Integration**: the real app and SQLite against a fake AnkiConnect over HTTP, which records every action so
  tests can assert that nothing was written.
- **End to end**: Playwright on desktop and phone sizes, with screenshots.
- All three run in GitHub Actions on every PR.

## Phases

1. This document, data layer, question bank, quiz API.
2. Every Anki write behind a confirmation; MiniMax removed; ratings recorded as real reviews; new UI for Cards and
   Quiz on one page; questions from Socrates, from cards and from notes.
3. Tutor background from the graph and the quizzes, history in SQLite, backups, removal of old code.
