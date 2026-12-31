const { test, expect } = require('@playwright/test');
const { startFakeAnki } = require('../helpers/fake-anki');
const { startApp } = require('../helpers/app');

let fake; let app; let errors;
test.beforeEach(async ({ page }) => {
  fake = await startFakeAnki();
  for (const c of fake.cards) c.due = true;
  app = await startApp({ ANKI_URL: fake.url });
  errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
});
test.afterEach(async () => {
  await app?.stop();
  await fake?.close();
  expect(errors).toEqual([]);
});

const shot = async (page, info, name) => {
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await page.screenshot({ path: `test-results/screenshots/${info.project.name}-${name}.png`, fullPage: true });
};
const fits = async (page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

const pickDeck = (page, name) => page.locator('.deck-card', { hasText: name }).click();
async function go(page, section) {
  if (await page.locator('#mobile-menu-btn').isVisible()) {
    await page.locator('#mobile-menu-btn').click();
    await page.locator(`.mobile-nav-item[data-nav="${section}"]`).click();
  } else await page.locator(`.nav-pill[data-nav="${section}"]`).click();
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
    await page.locator('#mixed-answer .mc-option').first().click();
    await expect(page.locator('#mixed-feedback .mc-feedback')).toBeVisible();
  }
  return type;
}

test('mixed quiz: all three types, then nothing is saved to Anki until Confirm', async ({ page }, info) => {
  await page.goto(app.base);
  await go(page, 'quiz');
  await pickDeck(page, 'Linux');
  await expect(page.locator('#quiz-topic option')).not.toHaveCount(1);
  await page.locator('#quiz-count').fill('7');
  await shot(page, info, 'quiz-setup');
  await fits(page);
  await page.locator('#quiz-start-btn').click();

  const seen = {};
  for (let i = 1; i <= 7; i++) {
    await expect(page.locator('#mixed-count')).toHaveText(`Question ${i} of 7`);
    const type = await page.locator('#mixed-type').textContent();
    if (!seen[type]) await shot(page, info, `question-${type.toLowerCase().replaceAll(' ', '-')}`);
    await answerOne(page, true);
    if (!seen[type]) await shot(page, info, `answered-${type.toLowerCase().replaceAll(' ', '-')}`);
    seen[type] = true;
    await fits(page);
    await page.locator('#mixed-next').click();
  }
  expect(Object.keys(seen).sort()).toEqual(['Multiple choice', 'Short answer', 'True or false']);

  await expect(page.locator('#anki-review-text')).toContainText('Nothing is saved to Anki yet');
  await expect(page.locator('#card-list .rating-select')).toHaveCount(7);
  await shot(page, info, 'quiz-review');
  await fits(page);
  expect(fake.writes()).toEqual([]);

  await page.locator('#card-list .rating-select').first().selectOption('');
  await expect(page.locator('#anki-confirm-btn')).toHaveText('Confirm: save 6 ratings to Anki');
  expect(fake.writes()).toEqual([]);
  await page.locator('#anki-confirm-btn').click();
  await expect(page.locator('#anki-review-text')).toHaveText('Saved 6 ratings to Anki.');
  expect(fake.answered().length).toBe(6);
  await expect(page.locator('.rating-note', { hasText: 'Next review' })).toHaveCount(6);
  await shot(page, info, 'quiz-confirmed');

  await go(page, 'history');
  await page.locator('.history-row').first().click();
  await expect(page.locator('#history-card-list li')).toHaveCount(7);
  await shot(page, info, 'history');
});

test('only the chosen types, and an open quiz can be resumed', async ({ page }) => {
  await page.goto(app.base);
  await go(page, 'quiz');
  for (const type of ['mc', 'tf']) await page.locator(`input[value="${type}"]`).uncheck();
  await page.locator('#quiz-count').fill('3');
  await page.locator('#quiz-start-btn').click();
  expect(await answerOne(page, false)).toBe('Short answer');
  await page.locator('#mixed-next').click();
  await expect(page.locator('#mixed-count')).toHaveText('Question 2 of 3');

  await page.reload();
  await go(page, 'quiz');
  await expect(page.locator('#quiz-resume-text')).toContainText('1 of 3 answered');
  await page.locator('#quiz-resume-btn').click();
  await expect(page.locator('#mixed-count')).toHaveText('Question 2 of 3');
  await page.locator('#mixed-end').click();
  await expect(page.locator('#card-list .rating-select')).toHaveValue('again');
  expect(fake.writes()).toEqual([]);
});

test('browse cards, follow a topic to other decks, and study it', async ({ page }, info) => {
  await page.goto(app.base);
  await pickDeck(page, 'UFW');
  await expect(page.locator('#cards-summary')).toHaveText('4 cards, 4 due');
  const card = page.locator('.browse-card', { hasText: 'What is UFW?' });
  await card.locator('summary').click();
  await expect(card.locator('.card-links li').first()).toContainText('Docker');
  await shot(page, info, 'cards-browse');
  await fits(page);

  await card.locator('.topic-chip', { hasText: 'firewall-concepts' }).click();
  await expect(page.locator('#cards-summary')).toHaveText('3 cards, 3 due');
  await expect(page.locator('#cards-topic')).toHaveValue('firewall-concepts');
  await expect(page.locator('.browse-card', { hasText: 'port mapping' })).toBeVisible();
  await page.locator('#cards-search').fill('iptables');
  await expect(page.locator('.browse-card')).toHaveCount(2);

  await page.locator('#start-btn').click();
  await expect(page.locator('#q-total')).toHaveText('3');
  expect(fake.writes()).toEqual([]);
});

test('ending cards early shows the review, and it can be declined', async ({ page }, info) => {
  await page.goto(app.base);
  await pickDeck(page, 'Git');
  await shot(page, info, 'cards-setup');
  await page.locator('#start-btn').click();
  await page.locator('#show-answer').click();
  await shot(page, info, 'cards-answer');
  await page.locator('.rate-btn[data-rating="hard"]').click();
  await page.locator('.fc-end-trigger:visible').first().click();
  await expect(page.locator('#card-list .rating-select')).toHaveValue('hard');
  await page.locator('#anki-skip-btn').click();
  await expect(page.locator('#anki-review-text')).toContainText('Your cards are unchanged');
  expect(fake.writes()).toEqual([]);
});

test('the tutor has its own page', async ({ page }, info) => {
  await page.goto(app.base);
  await go(page, 'tutor');
  await expect(page.locator('#tutor-options')).toBeVisible();
  await expect(page.locator('#quiz-options')).toBeHidden();
  await shot(page, info, 'tutor-setup');
  await fits(page);
});
