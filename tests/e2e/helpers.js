import { expect } from '@playwright/test';

// Once there are topics, the add-topic form folds behind the + at the start of
// the topic row. Opens it when it's folded; a no-op on first run.
export async function openAddTopic(page) {
  if (await page.locator('#topic-input').isVisible()) return;
  await page.locator('#add-topic-btn').click();
  await expect(page.locator('#topic-input')).toBeVisible();
}

// Share link, Connect agent and the Clear actions live in the ⋯ topic menu.
export async function openTopicMenu(page) {
  if (await page.locator('#topic-menu').isVisible()) return;
  await page.locator('#topic-menu-btn').click();
  await expect(page.locator('#topic-menu')).toBeVisible();
}
