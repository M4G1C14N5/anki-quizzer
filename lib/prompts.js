// LLM prompt for /api/session-quiz: 1-3 concepts with 5 questions each from pasted notes.

const SESSION_PROMPT = `You are helping a learner solidify their understanding of work they just did in a coding session. Below is the project's summary and recent session memory. From this material, identify 1-3 concepts, decisions, or pieces of new knowledge that are genuinely worth retaining — skip trivial or purely administrative details.

<summary>
{{summary_md}}
</summary>

<memory>
{{memory_md}}
</memory>

For EACH concept, produce:

1. "background": 2-4 sentences explaining what existed before, or what problem prompted this. Assume the reader worked on this but may be fuzzy on details a few days later.
2. "intuition": 2-3 sentences giving the core idea in plain terms, with a concrete example if possible. No jargon without explanation.
3. "quiz": exactly 5 multiple-choice questions testing whether the reader actually understood the concept — not trivia, not gotchas. Medium difficulty: answerable only if you understood the substance. Each question has exactly 4 options, exactly one correct.

Return ONLY valid JSON, no markdown fences, no preamble, in this exact shape:

{
 "concepts": [
 {
 "title": "short concept title",
 "background": "...",
 "intuition": "...",
 "quiz": [
 {
 "question": "...",
 "options": [
 { "text": "...", "correct": false, "explanation": "why this is wrong" },
 { "text": "...", "correct": true, "explanation": "why this is right" },
 { "text": "...", "correct": false, "explanation": "why this is wrong" },
 { "text": "...", "correct": false, "explanation": "why this is wrong" }
 ]
 }
 ]
 }
 ]
}

Write in clear, engaging prose — think clarity of explanation, not a dry spec. Shuffle option order yourself so the correct answer isn't always in the same position.`;

function fillSessionPrompt(summaryMd, memoryMd) {
  return SESSION_PROMPT
    .replace('{{summary_md}}', summaryMd || '')
    .replace('{{memory_md}}', memoryMd || '');
}

module.exports = { fillSessionPrompt };
