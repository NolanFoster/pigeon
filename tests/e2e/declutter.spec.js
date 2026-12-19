import { test, expect } from '@playwright/test';
import { openAddTopic, openTopicMenu } from './helpers.js';

// The main screen puts messages first: on a phone with several topics and a
// topic full of tags, the first message must start near the top instead of
// below a form, an action row and a wrapping block of tag chips.

const TAGS = ['answer', 'claim', 'coding', 'decision', 'for-quillbyte', 'for-gemini', 'for-muse',
  'fyi', 'handoff', 'hello', 'media-server', 'question', 'research', 'result', 'shopping', 'status', 'todo'];

async function subscribe(page, topic) {
  await openAddTopic(page);
  await page.locator('#topic-input').fill(topic);
  await page.locator('#subscribe-btn').click();
  await expect(page.locator('.topic-tab.active')).toContainText(topic);
}

test('phone: messages start near the top with many topics and tags', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const stamp = Date.now();
  const topic = `declutter-${stamp}`;

  await page.goto('/');
  // First run: the add-topic form is the whole screen, and there's no + yet.
  await expect(page.locator('#topic-input')).toBeVisible();
  await expect(page.locator('#add-topic-btn')).toBeHidden();

  await subscribe(page, `alerts-${stamp}`);
  await subscribe(page, topic);
  // With topics, the form folds away behind +.
  await expect(page.locator('#topic-input')).toBeHidden();
  await expect(page.locator('#add-topic-btn')).toHaveAttribute('aria-expanded', 'false');

  for (let i = 0; i < TAGS.length; i += 3) {
    await page.request.post(`/${topic}`, {
      headers: { 'X-Title': `Update ${i}`, 'X-Tags': TAGS.slice(i, i + 3).join(',') },
      data: 'Body',
    });
  }
  await expect(page.locator('.message-card')).toHaveCount(6, { timeout: 15_000 });

  // Every tag is a chip, on one line.
  const chips = page.locator('.tags-row .tags-chips-container > .tag-chip');
  await expect(chips).toHaveCount(TAGS.length);
  const rowBox = await page.locator('.tags-chips-container').boundingBox();
  expect(rowBox.height).toBeLessThan(60);

  // Picking a tag from the far end of the strip brings it, and Clear, into view.
  const strip = page.locator('.tags-chips-container');
  await strip.evaluate(el => { el.scrollLeft = el.scrollWidth; });
  await chips.last().click();
  await expect(page.locator('.clear-filter-btn')).toBeInViewport();
  expect(await page.locator('.tags-chips-container').evaluate(el => el.scrollLeft)).toBe(0);
  await page.locator('.clear-filter-btn').click();
  await expect(page.locator('.message-card')).toHaveCount(6);

  // Topic chips stay on one line too.
  const tabsBox = await page.locator('.topics-bar').boundingBox();
  expect(tabsBox.height).toBeLessThan(60);

  // The first message starts in the top third of the screen.
  const first = await page.locator('.message-card').first().boundingBox();
  expect(first.y).toBeLessThan(844 / 3);

  // Per-topic actions are one tap away in the ⋯ menu.
  await expect(page.locator('#clear-messages-btn')).toBeHidden();
  await openTopicMenu(page);
  await expect(page.locator('#clear-messages-btn')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#topic-menu')).toBeHidden();
  await expect(page.locator('#topic-menu-btn')).toBeFocused();

  // The compose button shows a message bubble, not a second +.
  await expect(page.locator('#compose-fab svg path')).toHaveCount(1);
  await expect(page.locator('#compose-fab svg line')).toHaveCount(2);

  // + opens the form under the topic row; Escape folds it again.
  await page.locator('#add-topic-btn').click();
  await expect(page.locator('#topic-input')).toBeFocused();
  await expect(page.locator('#add-topic-btn')).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(page.locator('#topic-input')).toBeHidden();

  await context.close();
});

test('a selected tag moves to the front of the filter row', async ({ page }) => {
  const topic = `declutter-order-${Date.now()}`;
  await page.goto('/');
  await subscribe(page, topic);
  await page.request.post(`/${topic}`, { headers: { 'X-Tags': 'alpha,zulu' }, data: 'one' });
  await expect(page.locator('.message-card')).toHaveCount(1, { timeout: 15_000 });

  await page.locator('.tags-row .tag-chip', { hasText: 'zulu' }).click();
  // Clear first, then the selected tag, then the rest.
  const items = page.locator('.tags-chips-container > button');
  await expect(items.nth(0)).toHaveClass(/clear-filter-btn/);
  await expect(items.nth(1)).toContainText('zulu');
  await expect(items.nth(2)).toContainText('alpha');
  await expect(items.nth(1)).toBeFocused();
});

test('clicking outside the topic menu closes it', async ({ page }) => {
  const topic = `declutter-menu-${Date.now()}`;
  await page.goto('/');
  await subscribe(page, topic);
  await openTopicMenu(page);
  await page.locator('h1').click();
  await expect(page.locator('#topic-menu')).toBeHidden();
});
