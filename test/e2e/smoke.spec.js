const { test, expect } = require('@playwright/test');
const { startFakeAnki } = require('../helpers/fake-anki');
const { startFakeMc } = require('../helpers/fake-mc');
const { startApp } = require('../helpers/app');

let fake; let mc; let app; let errors;
test.beforeEach(async ({ page }) => {
  [fake, mc] = await Promise.all([startFakeAnki(), startFakeMc()]);
  for (const c of fake.cards) c.due = true;
  app = await startApp({ ANKI_URL: fake.url, ...mc.env });
  errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
});
test.afterEach(async () => {
  await app?.stop();
  await Promise.all([fake?.close(), mc?.close()]);
  expect(errors).toEqual([]);
});

const shot = async (page, info, name) => {
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await page.screenshot({ path: `test-results/screenshots/${info.project.name}-${name}.png`, fullPage: true });
  // Nothing may stick out of the screen sideways.
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
};

const deck = (page, name) => page.locator('.subject', { hasText: name });
const topic = (page, name) => page.locator('#topic-list .topic', { hasText: name });
const go = (page, name) => page.locator('.nav-link', { hasText: name }).click();
async function setOptions(page, { count, types }) {
  if (types) for (const t of ['mc', 'tf', 'short']) await page.locator(`#types input[value="${t}"]`).setChecked(types.includes(t));
  if (count) await page.locator(`#count input[value="${count}"]`).check();
}

// Answers what is on screen. Returns the question type.
async function answerOne(page, correct) {
  await expect(page.locator('#mixed-type')).not.toBeEmpty();
  const type = await page.locator('#mixed-type').textContent();
  if (type === 'Short answer') {
    await page.locator('#mixed-field').fill('my answer');
    await page.getByRole('button', { name: 'Check answer' }).click();
    await page.locator('#mixed-correct').setChecked(correct);
  } else {
    await page.locator('#mixed-answer .choice').first().click();
    await expect(page.locator('#mixed-feedback .verdict')).toBeVisible();
  }
  return type;
}

test('mixed quiz: all three types, then nothing is saved to Anki until it is confirmed', async ({ page }, info) => {
  await page.goto(app.base);
  await deck(page, 'Linux').click();
  await setOptions(page, { count: 15 }); // the deck has 7 cards
  await shot(page, info, 'study-options');
  await page.locator('#quiz-start-btn').click();

  const seen = {};
  for (let i = 1; i <= 7; i++) {
    await expect(page.locator('#mixed-count')).toHaveText(`Question ${i} of 7`);
    const type = await page.locator('#mixed-type').textContent();
    const name = type.toLowerCase().replaceAll(' ', '-');
    if (!seen[type]) await shot(page, info, `question-${name}`);
    await answerOne(page, true);
    if (!seen[type]) await shot(page, info, `answered-${name}`);
    seen[type] = true;
    await page.locator('#mixed-next').click();
  }
  expect(Object.keys(seen).sort()).toEqual(['Multiple choice', 'Short answer', 'True or false']);

  await expect(page.locator('#anki-review-text')).toContainText('Nothing is saved to Anki yet');
  await expect(page.locator('#card-list .rating-select')).toHaveCount(7);
  await shot(page, info, 'results');
  expect(fake.writes()).toEqual([]);

  await page.locator('#card-list .rating-select').first().selectOption('');
  await expect(page.locator('#anki-confirm-btn')).toHaveText('Save 6 ratings to Anki');
  expect(fake.writes()).toEqual([]);
  await page.locator('#anki-confirm-btn').click();
  await expect(page.locator('#anki-review-text')).toHaveText('Saved 6 ratings to Anki.');
  expect(fake.answered().length).toBe(6);
  await expect(page.locator('.rating-note', { hasText: 'Next review' })).toHaveCount(6);
  await shot(page, info, 'results-saved');

  await go(page, 'History');
  await page.locator('#history-list .row').first().click();
  await expect(page.locator('#history-card-list li')).toHaveCount(7);
  await shot(page, info, 'history-entry');
  await page.locator('#history-retake-btn').click();
  await expect(page.locator('#mixed-count')).toHaveText('Question 1 of 7');
});

test('only the chosen types, and an open quiz can be continued', async ({ page }) => {
  await page.goto(app.base);
  await setOptions(page, { count: 5, types: [] });
  await expect(page.locator('#quiz-start-btn')).toBeDisabled();
  await page.locator('input[value="short"]').check();
  await page.locator('#quiz-start-btn').click();
  expect(await answerOne(page, false)).toBe('Short answer');
  await page.locator('#mixed-next').click();
  await expect(page.locator('#mixed-count')).toHaveText('Question 2 of 5');

  await page.reload();
  await expect(page.locator('#open-work')).toContainText('1 of 5 answered');
  await page.locator('#open-work').getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('#mixed-count')).toHaveText('Question 2 of 5');
  await page.locator('#mixed-end').click();
  await expect(page.locator('#card-list .rating-select')).toHaveValue('again');
  expect(fake.writes()).toEqual([]);
});

test('a topic lights up the decks it connects, and its cards can be studied', async ({ page }, info) => {
  await page.goto(app.base);
  await expect(page.locator('#scope-line')).toHaveText('25 cards, 25 due.');
  await shot(page, info, 'study');
  await deck(page, 'UFW').click();
  await expect(page.locator('#scope-line')).toHaveText('4 cards in UFW, 4 due.');
  const card = page.locator('#cards-list .row', { hasText: 'What is UFW?' });
  await card.locator('summary').click();
  await expect(card.locator('.links li').first()).toContainText('Docker');
  await shot(page, info, 'study-card-open');

  await card.locator('.topic', { hasText: 'firewall-concepts' }).click();
  await expect(page.locator('#scope-line')).toHaveText('3 cards about firewall-concepts, 3 due.');
  await expect(topic(page, 'firewall-concepts')).toHaveClass(/active/);
  await expect(page.locator('.subject.linked')).toHaveText([/Docker/, /UFW/]);
  await shot(page, info, 'study-topic');
  await deck(page, 'Docker').click();
  await expect(page.locator('#scope-line')).toHaveText('1 card about firewall-concepts in Docker, 1 due. This topic is also in UFW.');
  await deck(page, 'Everything').click();

  await page.locator('#cards-search').fill('iptables');
  await expect(page.locator('#cards-list .row')).toHaveCount(2);
  await page.locator('#start-btn').click();
  await expect(page.locator('#fc-count')).toHaveText('Card 1 of 3');
  expect(fake.writes()).toEqual([]);
});

test('stopping cards early shows the review, and it can be declined', async ({ page }, info) => {
  await page.goto(app.base);
  await deck(page, 'Git').click();
  await page.locator('#start-btn').click();
  await page.locator('#card-front').click();
  await expect(page.locator('#card-back')).toBeVisible();
  await shot(page, info, 'card');
  await page.locator('.rate-btn[data-rating="hard"]').click();
  await page.locator('#end-quiz').click();
  await expect(page.locator('#card-list .rating-select')).toHaveValue('hard');
  await page.locator('#anki-skip-btn').click();
  await expect(page.locator('#anki-review-text')).toContainText('Your cards are unchanged');
  expect(fake.writes()).toEqual([]);
});

test('keyboard: cards and choices work without a mouse', async ({ page }) => {
  await page.goto(app.base);
  await deck(page, 'Git').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.subject:focus')).toContainText('Git'); // focus survives the redraw
  await page.locator('#start-btn').click();
  await expect(page.locator('#fc-count')).toHaveText('Card 1 of 4');
  await page.keyboard.press('Space');
  await page.keyboard.press('3');
  await expect(page.locator('#fc-count')).toHaveText('Card 2 of 4');
  await page.keyboard.press('Escape');
  await expect(page.locator('#score-big')).toHaveText('100%');
});

test('learning with Socrates: conversation, skills, and saving only after confirming', async ({ page }, info) => {
  await page.goto(app.base);
  await expect(page.locator('#start-tutor-btn')).toBeEnabled();
  await page.locator('#start-tutor-btn').click();
  await expect(page.locator('#start-error')).toHaveText('Socrates needs one subject. Pick a deck or a topic above.');
  await deck(page, 'UFW').click();
  await expect(page.locator('#start-error')).toBeHidden();
  await page.locator('#start-tutor-btn').click();
  await expect(page.locator('#tutor-startup-heading')).toHaveText('Socrates is reading your cards');
  expect(mc.jobs[0].body.deck).toBe('UFW');

  mc.say('What does `ufw deny 80` do to traffic that is **already** connected?');
  const said = page.locator('#tutor-log .said');
  await expect(said).toContainText(['already']);
  await page.locator('#tutor-answer-input').fill('It keeps <b>going</b>');
  await page.locator('#tutor-send-btn').click();
  await expect(said.nth(1)).toContainText('It keeps <b>going</b>'); // shown as typed
  await expect(said.nth(1)).toHaveClass(/mine/);
  await expect(page.locator('#tutor-thinking')).toBeVisible();
  mc.map([{ name: 'Default policies', level: 2 }, { name: 'Rule order', level: 4 }]);
  mc.say('Right. Now which rule wins when two rules match?\n\n```\nufw allow 80\nufw deny 80\n```');
  await expect(said.nth(2)).toContainText('which rule wins');
  await expect(page.locator('#tutor-thinking')).toBeHidden();
  await expect(page.locator('#skill-map-list li')).toHaveCount(2);
  for (let i = 1; i <= 6; i++) {
    await page.getByRole('button', { name: 'Hint' }).click();
    mc.say(`Hint ${i}: ufw reads its rules from top to bottom.`);
    await expect(said).toHaveCount(3 + 2 * i);
  }
  // The newest message, the answer field and the header are in view; older messages are above.
  await expect(said.last()).toBeInViewport();
  await expect(page.locator('#tutor-answer-input')).toBeInViewport();
  await expect(page.locator('.top')).toBeInViewport();
  await expect(said.first()).not.toBeInViewport();
  await page.screenshot({ path: `test-results/screenshots/${info.project.name}-socrates-chat.png` });
  // Reading something again is not interrupted by a new message.
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  mc.say('Take your time.');
  await expect(said).toHaveCount(16);
  await expect(said.first()).toBeInViewport();
  await page.locator('#tutor-skills-summary').click();
  await expect(page.locator('#skill-map-list li').first()).toBeVisible();

  await page.reload();
  await page.locator('#open-work').getByRole('button', { name: 'Continue' }).click();
  await expect(said).toHaveCount(16);
  await expect(said.last()).toBeInViewport();

  const { id } = fake.cards.find((c) => c.deck === 'UFW');
  mc.finish({
    outcome: 'ended_early', summary: 'You know the rules, the order is still shaky.', skills: [{ name: 'Rule order', before: 2, level: 4 }],
    cards: [{ cardId: id, ease: 3, reason: 'Recalled without a hint' }], newCards: [{ front: 'Which ufw rule wins?', back: 'The first match', tags: ['firewall-rules'] }],
  });
  await expect(page.locator('#tutor-outcome-badge')).toHaveText('Stopped for now');
  await expect(page.locator('#tutor-confirm-apply-btn')).toHaveText('Save 1 rating and 1 new card to Anki');
  await shot(page, info, 'socrates-finished');
  expect(fake.writes()).toEqual([]);
  await page.locator('.newcard-include').uncheck();
  await page.locator('#tutor-confirm-apply-btn').click();
  await expect(page.locator('#tutor-apply-status')).toHaveText('Saved 1 rating to Anki.');
  expect(fake.answered()).toEqual([{ cardId: id, ease: 3 }]);

  await go(page, 'History');
  await page.locator('#history-list button').first().click();
  await expect(page.locator('#history-talk-log .said')).toHaveCount(16);
  await shot(page, info, 'history-conversation');
});

test('the home screen icon and app file are there', async ({ page, request }) => {
  await page.goto(app.base);
  const href = (sel) => page.locator(sel).getAttribute('href');
  const manifest = await (await request.get(app.base + await href('link[rel=manifest]'))).json();
  const pngIcons = [
    await href('link[rel=apple-touch-icon]'),
    await href('link[rel=icon][sizes="32x32"]'),
    await href('link[rel=icon][sizes="16x16"]'),
    ...manifest.icons.map((i) => i.src),
  ];
  for (const src of pngIcons) {
    const r = await request.get(app.base + src);
    expect(r.status(), src).toBe(200);
    expect(r.headers()['content-type'], src).toBe('image/png');
  }
  const ico = await request.get(app.base + await href('link[rel=icon][sizes="any"]'));
  expect(ico.status(), '/favicon.ico').toBe(200);
  await expect(page.locator('.brand-logo')).toBeVisible();
  const loaded = await page.locator('.brand-logo').evaluate((img) => img.complete && img.naturalWidth === 192);
  expect(loaded).toBe(true);
});

test('the header stays in view and is small', async ({ page }) => {
  await page.goto(app.base);
  await expect(page.locator('#cards-list .row').first()).toBeVisible();
  await page.evaluate(() => window.scrollTo({ top: 600, behavior: 'instant' }));
  const box = await page.locator('.top').boundingBox();
  expect(box.y).toBe(0);
  expect(box.height).toBeLessThanOrEqual(48);
});

test('cards and Socrates take what is due, then new cards, and the page says so first', async ({ page }, info) => {
  const ufw = fake.cards.filter((c) => c.deck === 'UFW');
  for (const c of ufw) c.due = false;
  ufw[2].due = true;
  Object.assign(ufw[3], { reps: 0, interval: 0 });
  await page.goto(app.base);
  await deck(page, 'UFW').click();
  await expect(page.locator('#scope-line')).toHaveText('4 cards in UFW, 1 due, 1 new.');
  await expect(page.locator('#plan-line')).toHaveText('Going through the cards or learning with Socrates covers 1 due card and 1 new card.');
  await shot(page, info, 'study-due');
  await page.locator('#start-btn').click();
  await expect(page.locator('#fc-count')).toHaveText('Card 1 of 2');
  await expect(page.locator('#card-front')).toHaveText(ufw[2].front);
  await page.locator('#end-quiz').click();
  await page.locator('#start-tutor-btn').click();
  await expect(page.locator('#tutor-startup-heading')).toBeVisible();
  expect(mc.jobs[0].body.cards.map((c) => c.id)).toEqual([ufw[2].id, ufw[3].id]);
});

test('the choice of questions is kept for next time', async ({ page }) => {
  await page.goto(app.base);
  await setOptions(page, { count: 5, types: ['tf'] });
  await page.reload();
  await expect(page.locator('#count input[value="5"]')).toBeChecked();
  await expect(page.locator('#types input[value="mc"]')).not.toBeChecked();
  await deck(page, 'Linux').click();
  await page.locator('#quiz-start-btn').click();
  await expect(page.locator('#mixed-count')).toHaveText('Question 1 of 5');
  await expect(page.locator('#mixed-type')).toHaveText('True or false');
  await go(page, 'Study');
  await page.locator('#types input[value="tf"]').uncheck();
  await expect(page.locator('#types-none')).toBeVisible();
  await expect(page.locator('#quiz-start-btn')).toBeDisabled();
});

test('everything but saving works from the last copy while Anki is down', async ({ page }) => {
  await page.goto(app.base);
  await expect(page.locator('#scope-line')).toHaveText('25 cards, 25 due.');
  await app.stop({ keepData: true });
  fake.down = true;
  app = await startApp({ ANKI_URL: fake.url, ...mc.env }, { dataDir: app.dataDir });
  await page.goto(app.base);
  await expect(page.locator('#cards-stale')).toBeVisible();
  await deck(page, 'Linux').click();
  await page.locator('#quiz-start-btn').click();
  await expect(page.locator('#mixed-count')).toHaveText('Question 1 of 7');
});

const byId = (id, extra) => ({ type: 'tf', prompt: 'UFW replaces iptables.', answer: 'false', explanation: 'It wraps iptables.', cardIds: [id], ...extra });

test('Socrates writes questions about a subject: marked, with their source, removable', async ({ page }, info) => {
  await page.goto(app.base);
  await expect(page.locator('#scope-line')).toHaveText('25 cards, 25 due.');
  await expect(page.locator('#ask-line')).toBeHidden(); // needs a subject
  await deck(page, 'UFW').click();
  await shot(page, info, 'study-ask-socrates');
  await page.locator('#ask-btn').click();
  await expect(page.locator('#open-work')).toContainText('Socrates is writing questions');
  await expect(page.locator('#ask-line')).toBeHidden();
  expect(mc.jobs.length).toBe(1);

  const { id } = fake.cards.find((c) => c.front === 'What is UFW?');
  mc.finish({ questions: [byId(id)] });
  await page.reload();
  await expect(page.locator('#open-work')).toContainText('Socrates wrote 1 question.');
  await page.locator('#open-work').getByRole('button', { name: 'OK' }).click();
  await expect(page.locator('#open-work')).toBeEmpty();

  await deck(page, 'UFW').click();
  await setOptions(page, { types: ['tf'] });
  await page.locator('#options summary').click();
  await page.locator('#quiz-connected').uncheck();
  await page.locator('#quiz-start-btn').click();
  await expect(page.locator('#mixed-type')).not.toBeEmpty();
  while ((await page.locator('#mixed-by').textContent()) !== 'By Socrates') {
    await page.locator('#mixed-answer .choice').first().click();
    await page.locator('#mixed-next').click();
  }
  await page.locator('#mixed-answer .choice', { hasText: 'False' }).click();
  await expect(page.locator('.origin')).toContainText('Written by Socrates from this card:');
  await expect(page.locator('.origin')).toContainText('UFW: What is UFW?');
  await shot(page, info, 'answered-by-socrates');
  await page.getByRole('button', { name: 'Remove this question' }).click();
  await expect(page.getByRole('button', { name: 'Removed. Undo' })).toBeVisible();
  await page.locator('#mixed-end').click();

  await page.locator('#restart-btn').click();
  const card = page.locator('#cards-list .row', { hasText: 'What is UFW?' });
  await card.locator('summary').click();
  await expect(card.locator('.links li').first()).toBeVisible();
  await expect(card.locator('.question')).toHaveCount(0);
});

test('my notes: Socrates makes the questions, and they become a quiz', async ({ page }, info) => {
  await page.goto(app.base);
  await deck(page, 'My notes').click();
  await page.locator('#notes-text').fill('Joins\nA LEFT JOIN keeps every row of the left table, matched or not.');
  await page.locator('#notes-goal').fill('Tell joins apart');
  await shot(page, info, 'notes-new');
  await page.locator('#notes-send').click();
  await expect(page.locator('#open-work')).toContainText('from your notes "Joins"');
  await expect(page.locator('#scope-line')).toHaveText('No questions from these notes yet.');

  mc.finish({ questions: [byId(0, { cardIds: undefined, prompt: 'A LEFT JOIN drops rows of the left table.', source: 'keeps every row of the left table' })] });
  await page.reload();
  await page.locator('#open-work').getByRole('button', { name: 'Look at them' }).click();
  await expect(page.locator('#scope-line')).toHaveText('1 question from these notes.');
  await expect(page.locator('#note-questions-list .question')).toHaveCount(1);
  await shot(page, info, 'notes-ready');
  await page.locator('#quiz-start-btn').click();
  await page.locator('#mixed-answer .choice', { hasText: 'False' }).click();
  await expect(page.locator('.origin blockquote')).toHaveText('keeps every row of the left table');
  await shot(page, info, 'answered-from-notes');
  await page.locator('#mixed-next').click();
  await expect(page.locator('#score-big')).toHaveText('100%');
  await expect(page.locator('#anki-review')).toBeHidden(); // no cards, so nothing to save

  await page.locator('#restart-btn').click();
  await expect(page.locator('#recent-list')).toContainText('Quiz from notes: Joins');
  await page.locator('#note-remove').click();
  await page.locator('#note-remove').click();
  await expect(page.locator('#notes-form')).toBeVisible();
  expect(fake.writes()).toEqual([]);
});

test('without Mission Control the rest works, and Socrates is not offered', async ({ page }) => {
  await app.stop();
  app = await startApp({ ANKI_URL: fake.url });
  await page.goto(app.base);
  await deck(page, 'UFW').click();
  await expect(page.locator('#start-tutor-btn')).toBeDisabled();
  await expect(page.locator('#ask-line')).toBeHidden();
  await expect(deck(page, 'My notes')).toHaveCount(0);
  await page.locator('#quiz-start-btn').click();
  await expect(page.locator('#mixed-count')).toContainText('Question 1 of');
});
