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

const shot = (page, info, name) => page.screenshot({ path: `test-results/screenshots/${info.project.name}-${name}.png`, fullPage: true });
const fits = async (page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

async function start(page, mode) {
  await page.goto(app.base);
  await page.locator('.deck-card', { hasText: 'Git' }).click();
  await page.locator(`input[name="quiz-mode"][value="${mode}"]`).check({ force: true });
  await page.locator('#start-btn').click();
}

test('multiple choice: nothing is saved to Anki until Confirm', async ({ page }, info) => {
  await start(page, 'mc');
  for (let i = 0; i < 4; i++) {
    const options = page.locator('#mc-options .mc-option');
    await expect(options.first()).toBeEnabled();
    expect(await options.count()).toBeGreaterThanOrEqual(3);
    if (i === 0) await shot(page, info, 'mc-question');
    await options.first().click();
    await expect(page.locator('#mc-feedback')).toBeVisible();
    await page.locator('#mc-next-btn').click();
  }
  await expect(page.locator('#anki-review-text')).toContainText('Nothing is saved to Anki yet');
  await expect(page.locator('#card-list .rating-select')).toHaveCount(4);
  await shot(page, info, 'review');
  await fits(page);
  expect(fake.writes()).toEqual([]);

  await page.locator('#card-list .rating-select').first().selectOption('');
  await expect(page.locator('#anki-confirm-btn')).toHaveText('Confirm: save 3 ratings to Anki');
  expect(fake.writes()).toEqual([]);
  await page.locator('#anki-confirm-btn').click();
  await expect(page.locator('#anki-review-text')).toHaveText('Saved 3 ratings to Anki.');
  await shot(page, info, 'confirmed');
  expect(fake.answered().length).toBe(3);
  await expect(page.locator('.rating-note', { hasText: 'Next review' })).toHaveCount(3);
});

test('ending flash cards early shows the review, and it can be declined', async ({ page }, info) => {
  await start(page, 'recall');
  await page.locator('#show-answer').click();
  await page.locator('.rate-btn[data-rating="hard"]').click();
  await page.locator('.fc-end-trigger:visible').first().click();
  await expect(page.locator('#card-list .rating-select')).toHaveValue('hard');
  await shot(page, info, 'ended-early');
  await page.locator('#anki-skip-btn').click();
  await expect(page.locator('#anki-review-text')).toContainText('Your cards are unchanged');
  expect(fake.writes()).toEqual([]);
});
