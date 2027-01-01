# ADR-0001: SQLite for the card graph and the question bank

**Status:** Accepted
**Date:** 2026-12-31
**Deciders:** Tom (gave free rein on the rebuild), Claude

## Context

Quizzer needs to know how cards relate across decks, and it needs to keep its questions
so it does not make new ones for every quiz. Today it stores nothing about cards and builds each
quiz from scratch.

What the data looks like (measured 2026-12-31): 115 cards, 6 decks, 42 tags in use, every card
tagged, all of the `Basic` note type. One user, one Node process, one container with a persistent
`/data` volume. A full read of all cards from AnkiConnect takes under a second.

Constraints:

- Anki stays the source of truth for cards, tags and scheduling. Whatever we store about them is
  a copy that can be rebuilt.
- Quizzes from the cards must work without any AI, and should keep working when Anki is briefly down.
  (AI is welcome on top of that: see [ADR-0002](0002-socrates-is-the-ai.md).)
- The question bank and quiz answers exist only here, so they must be durable.

## Decision

Store everything in one SQLite file, `/data/quizzer.db`, through the `node:sqlite` module built into
Node 24. Keep tags as a plain card-to-tag table and **compute** the links between cards from it.
No vector store and no graph database.

## Options considered

### A: SQLite in the app volume (chosen)

| Dimension | Assessment |
|---|---|
| Complexity | Low: one file, no server, no npm dependency |
| Cost | None |
| Scalability | Fine to tens of thousands of cards for one user |
| Failure modes | Only its own volume |

**Pros:** real SQL joins and transactions; tests run on an in-memory or temp database; no secrets.
**Cons:** one writer process; the volume needs its own backup; needs Node 24 (we ran Node 20).

### B: Postgres on camued-server

| Dimension | Assessment |
|---|---|
| Complexity | Medium: role, password, network path, migrations, a database for tests |
| Cost | None extra, but it shares a server with Mission Control |
| Scalability | Far beyond the need |
| Failure modes | Quizzer stops when that database or its network does |

**Pros:** existing backups, concurrent writers, pgvector if we ever want it.
**Cons:** couples a small personal app to Mission Control for features it would not use.

### C: Graph database (Neo4j or similar)

**Pros:** natural for many-step path queries.
**Cons:** a second server to run. Our question is "which cards share tags with this one", which is a
single self-join.

### D: Vector store and embeddings

**Pros:** finds related cards that share no tag.
**Cons:** needs an embedding model, which quizzes would then depend on. It also replaces links
Tom made on purpose with guesses. Every card is already tagged.

## Trade-off analysis

The deciding point is that the graph is small and explicit. Tags already say what is related; the only
real problem is that they are not equally informative. `cli-basics` is on most cards and links nearly
everything, while `docker-networking` is on 3 cards. We handle that with a weight per tag,
`ln(cards / cards with this tag)`, not with a different kind of database.

## Consequences

- Finding connections and reusing questions become plain, testable queries.
- The container moves to Node 24. `node:sqlite` is not yet marked fully stable there, so only
  `lib/db.js` may import it; swapping in `better-sqlite3` would touch that one file.
- `/data` now holds data that can not be rebuilt, so it needs a backup (phase 3).
- Revisit if there is more than one user or process (Postgres), or if untagged cards become common
  (embeddings as an *extra* link source next to tags).

## Action items

1. [ ] `lib/db.js` with migrations, card sync, tag weights
2. [ ] Question bank, generators, quiz API
3. [x] Backup of `/data` (see Backup in the README)
