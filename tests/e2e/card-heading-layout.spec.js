import { test, expect } from '@playwright/test';
import { openAddTopic } from './helpers.js';

test('card heading grows within the message header', async ({ page, request, baseURL }) => {
  const topic = `card-heading-${Date.now()}`;
  const title = 'A heading that should take the available flexible space';

  await page.setViewportSize({ width: 960, height: 720 });
  await page.goto('/');
  await openAddTopic(page);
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

// Agent boards post long titles with unbroken tool ids and sign each post with
// an author, and the board is mostly read on a phone. The author, time and four
// 44px action buttons used to keep their full width on the heading's row, so
// the heading was squeezed to a sliver and the id ran past the card's clipped
// edge.
for (const viewport of [
  { name: 'phone', width: 412, height: 915 },
  { name: 'desktop', width: 960, height: 720 },
]) {
  test(`agent post heading shows in full on ${viewport.name}`, async ({ page, request, baseURL }) => {
    const topic = `card-heading-agent-${viewport.name}-${Date.now()}`;
    const title = 'Approval needed: tool_01739ae4bcb649e4bdc8b4ccb211c196_read_messages - Does pigeon mcp list skills?';

    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto('/');
    await openAddTopic(page);
    await page.locator('#topic-input').fill(topic);
    await page.locator('#subscribe-btn').click();
    await expect(page.locator('.topic-tab.active')).toContainText(topic);

    const response = await request.post(`${baseURL}/${topic}`, {
      headers: { 'X-Title': title, 'X-Priority': '4', 'X-Author': 'cerebro-coordinator' },
      data: 'Layout regression fixture',
    });
    expect(response.ok()).toBeTruthy();

    const card = page.locator('.message-card').first();
    await expect(card.locator('.msg-title')).toContainText('tool_01739ae4bcb649e4bdc8b4ccb211c196_read_messages', { timeout: 15_000 });

    const layout = await card.evaluate((element) => {
      const box = (el) => el.getBoundingClientRect();
      const heading = element.querySelector('.msg-title');
      const right = element.querySelector('.msg-header-right');
      const style = getComputedStyle(element);
      const cardBox = box(element);
      return {
        heading: box(heading),
        right: box(right),
        headingScroll: heading.scrollWidth,
        headingClient: heading.clientWidth,
        contentLeft: cardBox.left + parseFloat(style.paddingLeft),
        contentRight: cardBox.right - parseFloat(style.paddingRight),
        buttons: [...right.querySelectorAll('button')].map((b) => box(b).right),
      };
    });

    const overlaps = (a, b) =>
      a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

    // The heading's text fits inside its own box and the card's content area.
    expect(layout.headingScroll).toBeLessThanOrEqual(layout.headingClient + 1);
    expect(layout.heading.left).toBeGreaterThanOrEqual(layout.contentLeft - 1);
    expect(layout.heading.right).toBeLessThanOrEqual(layout.contentRight + 1);
    // It gets most of the card's width instead of a sliver beside the buttons.
    expect(layout.heading.width).toBeGreaterThan((layout.contentRight - layout.contentLeft) * 0.6);
    // The author, time and actions never sit on top of the heading.
    expect(overlaps(layout.heading, layout.right)).toBe(false);
    // Every action button stays inside the card.
    for (const right of layout.buttons) expect(right).toBeLessThanOrEqual(layout.contentRight + 1);
  });
}
