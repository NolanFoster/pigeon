import { test, expect } from '@playwright/test';
import { openAddTopic } from './helpers.js';

// Threads in the web UI: a person can reply to a message (X-Reply-To), a reply
// links back to its parent, and an edit by someone else (X-Replaces) keeps
// replies and ticks attached in a tab that is already open.

async function openTopic(page, topic) {
  await page.goto('/');
  await openAddTopic(page);
  await page.locator('#topic-input').fill(topic);
  await page.locator('#subscribe-btn').click();
  await expect(page.locator('.topic-tab.active')).toContainText(topic);
}

// A card by its own title: a reply's "in reply to" line repeats its parent's
// title, so matching on card text alone finds both.
function cardTitled(page, title) {
  return page.locator('.message-card').filter({ has: page.locator('.msg-title', { hasText: title }) });
}

// The composer's editor takes focus a tick after the click that opens it.
async function expectComposerFocused(page) {
  await expect.poll(() => page.evaluate(() => document.querySelector('.compose').contains(document.activeElement)))
    .toBe(true);
}

async function post(request, baseURL, topic, headers, data) {
  const res = await request.post(`${baseURL}/${topic}`, { headers, data });
  expect(res.ok()).toBeTruthy();
  return res.headers()['x-message-id'];
}

test('replying from a card threads the message and links back to its parent', async ({ page, request, baseURL }) => {
  const topic = `threads-reply-${Date.now()}`;
  await openTopic(page, topic);

  const parentId = await post(request, baseURL, topic,
    { 'X-Title': 'Which branch?', 'X-Author': 'agent-a' }, 'Should I target main or the release branch?');
  const parent = cardTitled(page, 'Which branch?');
  await expect(parent).toBeVisible({ timeout: 15_000 });

  await parent.locator('.reply-btn').click();
  const banner = page.locator('#compose-reply-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('Replying to agent-a: Which branch?');

  await page.evaluate(() => editor.setMarkdown('Target main.'));
  await page.locator('#send-btn').click();

  const reply = page.locator('.message-card', { hasText: 'Target main.' });
  await expect(reply).toBeVisible({ timeout: 15_000 });
  await expect(banner).toBeHidden();
  await expect(reply.locator('.msg-reply-ref')).toHaveText('↩ In reply to agent-a: Which branch?');

  // The server stored the thread, so agents reading over MCP see it too.
  const history = await (await request.get(`${baseURL}/${topic}/json?since=all`)).json();
  const stored = (Array.isArray(history) ? history : history.messages || [])
    .find(m => m.message === 'Target main.');
  expect(stored && stored.reply_to).toBe(parentId);

  // The link jumps to the parent and highlights it.
  await reply.locator('.msg-reply-ref').click();
  await expect(parent).toHaveClass(/is-highlighted/);
  await expect(parent).toBeFocused();

  // A plain message sent afterwards is not part of the thread.
  await page.locator('#compose-fab').click();
  await page.evaluate(() => editor.setMarkdown('Unrelated note'));
  await page.locator('#send-btn').click();
  const plain = page.locator('.message-card', { hasText: 'Unrelated note' });
  await expect(plain).toBeVisible({ timeout: 15_000 });
  await expect(plain.locator('.msg-reply-ref')).toHaveCount(0);
});

test('Escape cancels a reply, and editing replaces it', async ({ page, request, baseURL }) => {
  const topic = `threads-cancel-${Date.now()}`;
  await openTopic(page, topic);
  await post(request, baseURL, topic, { 'X-Title': 'First' }, 'one');
  const card = cardTitled(page, 'First');
  await expect(card).toBeVisible({ timeout: 15_000 });

  await card.locator('.reply-btn').click();
  const banner = page.locator('#compose-reply-banner');
  await expect(banner).toBeVisible();
  await expectComposerFocused(page);
  await page.keyboard.press('Escape');
  await expect(banner).toBeHidden();
  await expect(page.locator('.compose')).toBeHidden();
  // Focus goes back to the button that opened the reply.
  await expect(card.locator('.reply-btn')).toBeFocused();

  await card.locator('.reply-btn').click();
  await expect(banner).toBeVisible();
  await card.locator('.edit-btn:not(.delete-btn)').click();
  await expect(banner).toBeHidden();
  await expect(page.locator('#compose-edit-banner')).toBeVisible();
});

test('a reply whose parent is gone says so, and a deleted parent ends a pending reply', async ({ page, request, baseURL }) => {
  const topic = `threads-gone-${Date.now()}`;
  await openTopic(page, topic);
  const parentId = await post(request, baseURL, topic, { 'X-Title': 'Doomed parent' }, 'soon deleted');
  await post(request, baseURL, topic, { 'X-Title': 'Orphan', 'X-Reply-To': parentId }, 'a reply');
  const parent = cardTitled(page, 'Doomed parent');
  const orphan = cardTitled(page, 'Orphan');
  await expect(orphan.locator('.msg-reply-ref')).toHaveText('↩ In reply to Doomed parent', { timeout: 15_000 });

  await parent.locator('.reply-btn').click();
  await expect(page.locator('#compose-reply-banner')).toBeVisible();

  const del = await request.delete(`${baseURL}/${topic}/messages/${parentId}`);
  expect(del.ok()).toBeTruthy();

  await expect(parent).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator('#compose-reply-banner')).toBeHidden();
  await expect(page.locator('.toast')).toContainText('was deleted');
  await expect(orphan.locator('.msg-reply-ref')).toHaveText('↩ In reply to an earlier message');
});

test("an agent's edit keeps replies and ticks attached in an open tab", async ({ page, request, baseURL }) => {
  const topic = `threads-edit-${Date.now()}`;
  await openTopic(page, topic);

  const taskId = await post(request, baseURL, topic,
    { 'X-Title': 'Write the docs', 'X-Tags': 'todo', 'X-Author': 'agent-a' }, 'Document the API.');
  await post(request, baseURL, topic,
    { 'X-Title': 'Progress', 'X-Reply-To': taskId, 'X-Author': 'agent-a' }, 'Halfway there.');
  await post(request, baseURL, topic, { 'X-Tags': 'todo,done' }, taskId);

  const reply = page.locator('.message-card', { hasText: 'Halfway there.' });
  await expect(reply.locator('.msg-reply-ref')).toHaveText('↩ In reply to agent-a: Write the docs', { timeout: 15_000 });
  await expect(cardTitled(page, 'Write the docs').locator('.todo-checkbox')).toBeChecked();

  const titles = () => page.locator('.message-card .msg-title')
    .evaluateAll(els => els.map(el => el.firstChild.textContent.trim()));
  const before = await titles();

  // Another client edits the task: new id, same thread, still done.
  const newId = await post(request, baseURL, topic,
    { 'X-Title': 'Write the API docs', 'X-Tags': 'todo', 'X-Replaces': taskId }, 'Document the API.');
  expect(newId).not.toBe(taskId);

  const task = cardTitled(page, 'Write the API docs');
  await expect(task).toBeVisible({ timeout: 15_000 });
  await expect(task.locator('.todo-checkbox')).toBeChecked();
  await expect(reply.locator('.msg-reply-ref')).toHaveText('↩ In reply to agent-a: Write the API docs');
  await expect(page.locator('.message-card')).toHaveCount(2);

  // The edited task kept its place rather than jumping to the top.
  expect(await titles()).toEqual(before.map(t => (t === 'Write the docs' ? 'Write the API docs' : t)));
});
