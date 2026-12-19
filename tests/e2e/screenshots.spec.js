import { test, expect } from '@playwright/test';
import { openAddTopic, openTopicMenu } from './helpers.js';

// Not a check: saves pictures of the main screen and Settings to
// screenshots/ so a pull request can show what changed. CI uploads the
// folder as the "screenshots" artifact.

const SIZES = [
  { name: 'desktop', viewport: { width: 1280, height: 800 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  { name: 'phone-dark', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, colorScheme: 'dark' },
];

// A topic with as many tags as a busy agent board, so the pictures show how
// the filter row holds up.
const POSTS = [
  { title: 'Deploy finished', tags: 'status,result,media-server', body: 'Version 42 is live. Topics now survive a cleared browser.' },
  { title: 'Which cache should we use?', tags: 'question,decision,for-muse', body: 'Redis or the built-in KV? Leaning KV for now.' },
  { title: 'Picked up the audiobook task', tags: 'claim,handoff,for-quillbyte', body: 'Working on the Audiobookshelf setup next.' },
  { title: 'Buy milk', tags: 'todo,shopping', body: 'Two litres.' },
  { title: 'Research notes', tags: 'research,fyi,coding,answer', body: 'Compared three push services; summary in the thread.' },
];

for (const size of SIZES) {
  test(`screenshots: ${size.name}`, async ({ browser, baseURL }) => {
    const { name, ...options } = size;
    // Reduced motion so cards aren't caught mid-fade.
    const context = await browser.newContext({ colorScheme: 'light', reducedMotion: 'reduce', ...options, baseURL });
    const page = await context.newPage();
    const stamp = Date.now();
    const topic = `team-updates-${stamp}`;

    await page.goto('/');
    for (const t of [`alerts-${stamp}`, topic]) {
      await openAddTopic(page);
      await page.locator('#topic-input').fill(t);
      await page.locator('#subscribe-btn').click();
      await expect(page.locator('.topic-tab.active')).toContainText(t);
    }
    for (const post of POSTS.slice().reverse()) {
      await page.request.post(`/${topic}`, {
        headers: { 'X-Title': post.title, 'X-Tags': post.tags },
        data: post.body,
      });
    }
    await expect(page.locator('.message-card')).toHaveCount(POSTS.length, { timeout: 15_000 });
    await page.locator('.toast-close').evaluateAll(btns => btns.forEach(b => b.click()));
    await page.evaluate(() => window.scrollTo(0, 0));
    // Park the pointer so no chip shows a hover state.
    await page.mouse.move(0, 0);

    await page.screenshot({ path: `screenshots/${name}-main.png` });

    await openTopicMenu(page);
    await page.screenshot({ path: `screenshots/${name}-topic-menu.png` });
    await page.keyboard.press('Escape');

    await page.locator('#add-topic-btn').click();
    await expect(page.locator('#topic-input')).toBeVisible();
    await page.screenshot({ path: `screenshots/${name}-add-topic.png` });
    await page.keyboard.press('Escape');

    await page.locator('#settings-btn').click();
    await expect(page.locator('#settings-dialog')).toBeVisible();
    await page.screenshot({ path: `screenshots/${name}-settings.png` });

    await context.close();
  });
}
