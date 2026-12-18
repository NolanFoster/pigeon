import { test, expect } from '@playwright/test';

// Not a check: saves pictures of the main screen and Settings to
// screenshots/ so a pull request can show what changed. CI uploads the
// folder as the "screenshots" artifact.

const SIZES = [
  { name: 'desktop', viewport: { width: 1280, height: 800 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
];

for (const size of SIZES) {
  test(`screenshots: ${size.name}`, async ({ browser, baseURL }) => {
    const { name, ...options } = size;
    const context = await browser.newContext({ ...options, baseURL, colorScheme: 'light' });
    const page = await context.newPage();
    const stamp = Date.now();
    const topic = `team-updates-${stamp}`;

    await page.goto('/');
    for (const t of [`alerts-${stamp}`, topic]) {
      await page.locator('#topic-input').fill(t);
      await page.locator('#subscribe-btn').click();
      await expect(page.locator('.topic-tab.active')).toContainText(t);
    }
    await page.request.post(`/${topic}`, {
      headers: { 'X-Title': 'Deploy finished' },
      data: 'Version 42 is live. Topics now survive a cleared browser.',
    });
    await expect(page.locator('.message-card')).toHaveCount(1, { timeout: 15_000 });
    await page.locator('.toast-close').evaluateAll(btns => btns.forEach(b => b.click()));

    await page.screenshot({ path: `screenshots/${name}-main.png` });

    await page.locator('#settings-btn').click();
    await expect(page.locator('#settings-dialog')).toBeVisible();
    await page.screenshot({ path: `screenshots/${name}-settings.png` });

    await context.close();
  });
}
