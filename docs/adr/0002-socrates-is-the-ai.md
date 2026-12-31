# ADR-0002: Socrates is the project's AI, through Mission Control

**Status:** Accepted (the approval rule for question tasks is still open)
**Date:** 2026-12-31
**Deciders:** Tom

## Context

The app called MiniMax directly (`lib/llm.js`) to make multiple-choice options and quizzes from pasted notes. That
account ran out of credits, and it was a second AI with its own key, prompts and failure modes. Meanwhile tutoring already
runs on Socrates, a Mission Control agent.

## Decision

- Questions made from the cards by code stay the base. They work without any AI.
- **Socrates** makes new or harder questions, as Mission Control tasks over the same API as tutoring. The results are
  stored in the question bank with the ids of the cards they came from.
- The MiniMax path is removed, and with it Notes-to-Quiz, which had no other way to work.
- The quizzer only talks to Mission Control's HTTP API. It never touches its databases.

## Options considered

| | Socrates via Mission Control (chosen) | Direct LLM API | No AI at all |
|---|---|---|---|
| Quality of harder questions | High | Depends on the model | Not possible by code |
| Extra cost and keys | None | Key and credits | None |
| Speed | Minutes per batch | Seconds | - |
| Control | Approval rule, daily limit, visible as tasks | None built in | - |

## Consequences

- One AI to look after, and its work shows up in Mission Control like any other task.
- Making questions takes minutes and is limited per day. That is fine because they are stored: a quiz never waits for it.
- Standing approval covers tutoring only. Question tasks need their own rule before they are built.
- If Mission Control is down, there are no new Socrates questions and no tutoring. Cards and quizzes still work.
