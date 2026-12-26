import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { openAddTopic, openTopicMenu } from './helpers.js';

// #102: a device-local name. The topic id stays the address; the tab shows the
// name. The shade contract is covered by tests/sw_notification.test.js.

test('rename stores a device-local name and a version 2 backup round-trips it', async ({ browser, baseURL }) => {
  const stamp = Date.now();
  const topic = `rename-topic-${stamp}`;
  const name = 'Backups';

  const first = await browser.newContext({
    acceptDownloads: true,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await first.newPage();
  await page.goto(baseURL);

  await openAddTopic(page);
  await page.locator('#topic-input').fill(topic);
  await page.locator('#subscribe-btn').click();
  await expect(page.locator('.topic-tab.active .topic-tab-label')).toHaveText(topic);

  await openTopicMenu(page);
  await page.locator('#rename-topic-btn').click();
  await expect(page.locator('#rename-dialog')).toBeVisible();
  await expect(page.locator('#rename-input')).toHaveAttribute('placeholder', topic);

  // Empty, a newline, and over 50 characters are rejected. The dialog stays open.
  await page.locator('#rename-input').fill('   ');
  await page.locator('#rename-dialog button[value="save"]').click();
  await expect(page.locator('#rename-error')).toBeVisible();
  await expect(page.locator('#rename-dialog')).toBeVisible();

  // A single-line input strips newlines on fill, so check the validator directly.
  // app.js is a classic script, so the function is global.
  const newline = await page.evaluate(() => validateDisplayName('a\nb'));
  expect(newline.ok).toBe(false);
  expect(newline.reason).toContain('line break');

  await page.locator('#rename-input').fill('x'.repeat(51));
  await page.locator('#rename-dialog button[value="save"]').click();
  await expect(page.locator('#rename-error')).toContainText('50');

  await page.locator('#rename-input').fill(name);
  await page.locator('#rename-dialog button[value="save"]').click();
  await expect(page.locator('#rename-dialog')).toBeHidden();
  await expect(page.locator('.topic-tab.active .topic-tab-label')).toHaveText(name);
  await expect(page.locator('.topic-tab.active .topic-tab-select')).toHaveAttribute('aria-label', name);
  await expect(page.locator('.topic-tab.active')).not.toContainText(topic);

  const stored = await page.evaluate(async (id) => {
    const meta = JSON.parse(localStorage.getItem('pigeon_topic_meta'))[id];
    const displayName = await PigeonKeystore.getTopicDisplayName(id);
    return {
      metaDisplayName: meta && meta.displayName,
      idb: displayName,
      topics: JSON.parse(localStorage.getItem('pigeon_topics')),
    };
  }, topic);
  expect(stored.metaDisplayName).toBe(name);
  expect(stored.idb).toBe(name);
  expect(stored.topics).toContain(topic);

  await openTopicMenu(page);
  await page.locator('#copy-topic-id-btn').click();
  await expect(page.locator('.toast', { hasText: 'Topic id copied.' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(topic);

  await page.reload();
  await expect(page.locator('.topic-tab.active .topic-tab-label')).toHaveText(name);

  await page.locator('#settings-btn').click();
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#backup-topics-btn').click();
  const download = await downloadPromise;
  const raw = readFileSync(await download.path(), 'utf8');
  const parsed = JSON.parse(raw);
  expect(parsed.version).toBe(2);
  expect(parsed.topics).toEqual([{ name: topic, displayName: name }]);
  await first.close();

  const second = await browser.newContext();
  const fresh = await second.newPage();
  await fresh.goto(baseURL);
  await fresh.locator('#settings-btn').click();
  await fresh.locator('#restore-topics-input').setInputFiles({
    name: 'pigeon-topics.json',
    mimeType: 'application/json',
    buffer: Buffer.from(raw),
  });
  await expect(fresh.locator('.toast', { hasText: 'Restored 1 topic.' })).toBeVisible();
  await expect(fresh.locator('.topic-tab .topic-tab-label')).toHaveText(name);
  const restored = await fresh.evaluate(async (id) => {
    const meta = JSON.parse(localStorage.getItem('pigeon_topic_meta'))[id];
    return { displayName: meta && meta.displayName, idb: await PigeonKeystore.getTopicDisplayName(id) };
  }, topic);
  expect(restored.displayName).toBe(name);
  expect(restored.idb).toBe(name);

  await second.close();

  // A version 1 file with no displayName still restores, and does not invent a name.
  // A fresh context: clearing storage in a live page races the app rewriting
  // pigeon_topics from memory.
  const third = await browser.newContext();
  const v1Page = await third.newPage();
  const v1Name = `v1-topic-${stamp}`;
  await v1Page.goto(baseURL);
  await v1Page.locator('#settings-btn').click();
  await v1Page.locator('#restore-topics-input').setInputFiles({
    name: 'v1.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({
      kind: 'pigeon-topics',
      version: 1,
      exported_at: '2026-01-01T00:00:00.000Z',
      topics: [{ name: v1Name }],
    })),
  });
  await expect(v1Page.locator('.toast', { hasText: 'Restored 1 topic.' })).toBeVisible();
  await expect(v1Page.locator('.topic-tab .topic-tab-label')).toHaveText(v1Name);
  const v1Meta = await v1Page.evaluate((id) => {
    const meta = JSON.parse(localStorage.getItem('pigeon_topic_meta') || '{}')[id];
    return meta && meta.displayName;
  }, v1Name);
  expect(v1Meta).toBeFalsy();
  await third.close();
});
