import { test, expect } from '@playwright/test';
import { openAddTopic } from './helpers.js';
import { readFileSync } from 'node:fs';

// Topics live in localStorage and passphrases in IndexedDB, so clearing the
// browser's site data wiped them. A backup file restores both.

test('topics saved to a file come back after the browser is cleared', async ({ browser, baseURL }) => {
  const stamp = Date.now();
  const plain = `backup-plain-${stamp}`;
  const secret = `backup-e2ee-${stamp}`;
  const passphrase = 'correct horse battery staple';

  const first = await browser.newContext({ acceptDownloads: true });
  const page = await first.newPage();
  await page.goto(baseURL);

  // Save and restore live in Settings. Nothing to save yet; restore is always
  // offered.
  await expect(page.locator('#restore-topics-btn')).toBeHidden();
  await page.locator('#settings-btn').click();
  await expect(page.locator('#settings-dialog')).toBeVisible();
  await expect(page.locator('#backup-topics-btn')).toBeHidden();
  await expect(page.locator('#restore-topics-btn')).toBeVisible();
  await page.locator('#settings-close-btn').click();
  await expect(page.locator('#settings-dialog')).toBeHidden();
  await expect(page.locator('#settings-btn')).toBeFocused();

  await openAddTopic(page);
  await page.locator('#topic-input').fill(plain);
  await page.locator('#subscribe-btn').click();
  await expect(page.locator('.topic-tab.active')).toContainText(plain);

  await openAddTopic(page);
  await page.locator('#topic-input').fill(secret);
  await page.locator('#e2ee-checkbox').check();
  await page.locator('#e2ee-passphrase').fill(passphrase);
  await page.locator('#subscribe-btn').click();
  await expect(page.locator('.topic-tab.active .topic-lock')).toBeVisible();

  const metaBefore = await page.evaluate((t) => JSON.parse(localStorage.getItem('pigeon_topic_meta'))[t], secret);

  // The file carries the passphrase, so saving asks first.
  await page.locator('#settings-btn').click();
  await page.locator('#backup-topics-btn').click();
  await expect(page.locator('#app-dialog')).toBeVisible();
  await expect(page.locator('#app-dialog-body')).toContainText('passphrase');
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#app-dialog-confirm').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^pigeon-topics-\d{4}-\d{2}-\d{2}\.json$/);
  // Playwright deletes a download when its context closes, so keep the bytes
  // and upload those into the fresh browser below.
  const fileBytes = readFileSync(await download.path());
  const file = { name: download.suggestedFilename(), mimeType: 'application/json', buffer: fileBytes };
  const backup = JSON.parse(fileBytes.toString('utf8'));
  expect(backup.kind).toBe('pigeon-topics');
  expect(backup.topics.map(t => t.name)).toEqual([plain, secret]);
  expect(backup.topics[1]).toMatchObject({ e2ee: true, passphrase, salt: metaBefore.salt, iter: metaBefore.iter });
  await first.close();

  // A fresh context is a browser with its site data cleared.
  const second = await browser.newContext();
  const fresh = await second.newPage();
  await fresh.goto(baseURL);
  await expect(fresh.locator('#topics-section')).toBeHidden();

  await fresh.locator('#settings-btn').click();
  await fresh.locator('#restore-topics-input').setInputFiles(file);
  await expect(fresh.locator('.toast', { hasText: 'Restored 2 topics.' })).toBeVisible();
  // Settings close so the restored topics are in view.
  await expect(fresh.locator('#settings-dialog')).toBeHidden();
  const tabs = fresh.locator('.topic-tab');
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(0)).toContainText(plain);
  await expect(tabs.nth(1)).toContainText(secret);
  await fresh.locator('#settings-btn').click();
  await expect(fresh.locator('#backup-topics-btn')).toBeVisible();

  const restored = await fresh.evaluate(async (t) => {
    const meta = JSON.parse(localStorage.getItem('pigeon_topic_meta'))[t];
    // eslint-disable-next-line no-undef
    const rec = await PigeonKeystore.getTopicKey(t);
    return { meta, passphrase: rec && rec.passphrase };
  }, secret);
  expect(restored.meta).toMatchObject({ e2ee: true, salt: metaBefore.salt, iter: metaBefore.iter });
  expect(restored.passphrase).toBe(passphrase);

  // Restoring the same file again adds nothing, and the message shows above
  // Settings rather than behind it.
  await fresh.locator('#restore-topics-input').setInputFiles(file);
  const toast = fresh.locator('#settings-dialog .toast', { hasText: 'already here' });
  await expect(toast).toBeVisible();
  await toast.locator('.toast-close').click();
  await expect(toast).toHaveCount(0);
  await expect(tabs).toHaveCount(2);
  await second.close();
});

test('a file that is not a backup is refused', async ({ page }) => {
  await page.goto('/');
  await page.locator('#settings-btn').click();
  await page.locator('#restore-topics-input').setInputFiles({
    name: 'notes.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ hello: 'world' })),
  });
  await expect(page.locator('.toast-error', { hasText: "isn't a Pigeon topics backup" })).toBeVisible();
  await expect(page.locator('#topics-section')).toBeHidden();
});

test('settings hold the extra options and close from the backdrop', async ({ page }) => {
  await page.goto('/');
  // The main screen keeps only what you use every time.
  for (const id of ['#enable-push-btn', '#restore-topics-btn']) {
    await expect(page.locator(id)).toBeHidden();
  }
  await expect(page.locator('details.usage')).toBeHidden();

  await page.locator('#settings-btn').click();
  const dialog = page.locator('#settings-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#enable-push-btn')).toBeVisible();
  await expect(dialog.locator('#restore-topics-btn')).toBeVisible();
  await expect(dialog.locator('details.usage')).toBeVisible();

  // Escape closes it.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // So does a click outside the panel, on a wide screen.
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.locator('#settings-btn').click();
  await expect(dialog).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(dialog).toBeHidden();
});

test('app files revalidate on every load and the service worker changes with each build', async ({ request }) => {
  const app = await request.get('/app.js');
  expect(app.headers()['cache-control']).toBe('no-cache');
  const etag = app.headers()['etag'];
  expect(etag).toMatch(/^"[0-9a-f]{16}"$/);

  const notModified = await request.get('/app.js', { headers: { 'If-None-Match': etag } });
  expect(notModified.status()).toBe(304);

  const index = await request.get('/', { headers: { 'If-None-Match': etag } });
  expect(index.status()).toBe(304);

  const sw = await request.get('/sw.js');
  expect(sw.headers()['cache-control']).toBe('no-cache');
  const body = await sw.text();
  expect(body).not.toContain('__PIGEON_BUILD__');
  expect(body).toContain(`const BUILD_ID = '${etag.replaceAll('"', '')}'`);
});
