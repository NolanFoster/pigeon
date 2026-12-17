import { test, expect } from '@playwright/test';

test('card heading grows within the message header', async ({ page, request, baseURL }) => {
  const topic = `card-heading-${Date.now()}`;
  const title = 'A heading that should take the available flexible space';

  await page.setViewportSize({ width: 960, height: 720 });
  await page.goto('/');
  await page.locator('#topic-input').fill(topic);
  await page.locator('#subscribe-btn').click();
  await expect(page.locator('.topic-tab.active')).toContainText(topic);

  const response = await request.post(`${baseURL}/${topic}`, {
    headers: { 'X-Title': title, 'X-Priority': '1' },
    data: 'Layout regression fixture',
  });
  expect(response.ok()).toBeTruthy();

  const card = page.locator('.message-card').first();
  await expect(card.locator('.msg-title')).toHaveText(title, { timeout: 15_000 });

  const layout = await card.evaluate((element) => {
    const left = element.querySelector('.msg-header-left');
    const heading = element.querySelector('.msg-title');
    const right = element.querySelector('.msg-header-right');
    return {
      leftGrow: getComputedStyle(left).flexGrow,
      headingGrow: getComputedStyle(heading).flexGrow,
      headingWidth: heading.getBoundingClientRect().width,
      rightLeft: right.getBoundingClientRect().left,
      headingRight: heading.getBoundingClientRect().right,
    };
  });

  expect(layout.leftGrow).toBe('1');
  expect(layout.headingGrow).toBe('1');
  expect(layout.headingWidth).toBeGreaterThan(200);
  expect(layout.headingRight).toBeLessThanOrEqual(layout.rightLeft);
});
