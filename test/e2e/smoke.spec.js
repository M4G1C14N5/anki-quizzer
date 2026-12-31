const { test, expect } = require('@playwright/test');
const { startFakeAnki } = require('../helpers/fake-anki');
const { startApp } = require('../helpers/app');

let fake; let app;
test.beforeAll(async () => { fake = await startFakeAnki(); app = await startApp({ ANKI_URL: fake.url }); });
test.afterAll(async () => { await app?.stop(); await fake?.close(); });

const shot = (page, info, name) => page.screenshot({ path: `test-results/screenshots/${info.project.name}-${name}.png` });

test('multiple choice from the question bank', async ({ page }, info) => {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(app.base);
  await page.locator('.deck-card', { hasText: 'Git' }).click();
  await shot(page, info, 'home');
  await page.locator('input[name="quiz-mode"][value="mc"]').check({ force: true });
  await page.locator('#start-btn').click();

  const options = page.locator('#mc-options .mc-option');
  await expect(options.first()).toBeVisible();
  expect(await options.count()).toBeGreaterThanOrEqual(3);
  await expect(page.locator('#card-front pre code').or(page.locator('#card-front')).first()).toContainText(/git|command/i);
  await shot(page, info, 'question');
  await options.first().click();
  await expect(page.locator('#mc-feedback')).toBeVisible();
  await shot(page, info, 'answered');

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  expect(errors).toEqual([]);
  expect(fake.writes()).toEqual([]);
});
