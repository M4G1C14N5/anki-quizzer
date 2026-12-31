# ADR-0002: Socrates is the project's AI, through Mission Control

**Status:** Accepted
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
- The MiniMax path is removed. Notes-to-Quiz stays, with Socrates writing the questions.
- Question tasks have a standing approval of their own: only started by a button, 2 a day (cards and notes together),
  15 minutes each, run by Claude in a locked-down session. Mission Control enforces this.
- His questions are marked, show the cards or the passage they rest on, and can be removed.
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
- If Mission Control is down, there are no new Socrates questions and no tutoring. Cards and quizzes still work.
