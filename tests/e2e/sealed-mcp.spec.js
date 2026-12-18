import { test, expect } from '@playwright/test';
import { openTopicMenu } from './helpers.js';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Sealed MCP: the board's own /:topic/mcp endpoint, used with the board key in
// a header. It encrypts for agents that can't run the local bridge, and must
// stay interchangeable with the bridge and the web app.

const BRIDGE = join(process.cwd(), 'bridge', 'pigeon-bridge.mjs');
const b64u = (buf) => Buffer.from(buf).toString('base64url');

function boardLink(baseURL) {
  const topic = `board-${randomBytes(8).toString('hex')}`;
  const q = new URLSearchParams({ topic, k: b64u(randomBytes(24)), s: b64u(randomBytes(16)), i: '600000' });
  return { topic, link: `${new URL(baseURL).origin}/#${q}` };
}

// A client of the board's MCP endpoint, as a hosted agent app would be.
function remote(request, baseURL, topic, key) {
  let id = 0;
  const url = `${baseURL}/${topic}/mcp`;
  const call = async (method, params, { headers = {}, query = '' } = {}) => {
    const res = await request.post(`${url}${query}`, {
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        ...headers,
      },
      data: { jsonrpc: '2.0', id: ++id, method, params },
    });
    return { status: res.status(), body: await res.json() };
  };
  return {
    call,
    async tool(name, args = {}) {
      const { body } = await call('tools/call', { name, arguments: args });
      expect(body.error, JSON.stringify(body.error)).toBeUndefined();
      return body.result;
    },
    async ok(name, args) {
      const r = await this.tool(name, args);
      expect(r.isError, r.content?.[0]?.text).toBe(false);
      return r.structuredContent;
    },
  };
}

async function rawBoard(request, baseURL, topic) {
  return (await request.get(`${baseURL}/${topic}/json?since=all`)).text();
}

test('a key in the Authorization header encrypts for a plain HTTP agent', async ({ request, baseURL }) => {
  const { topic, link } = boardLink(baseURL);
  const agent = remote(request, baseURL, topic, link);

  const init = await agent.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
  expect(init.status).toBe(200);
  expect(init.body.result.instructions).toContain('end-to-end encrypted');
  expect(init.body.result.instructions).toContain('use the tools normally');
  expect(init.body.result.instructions).not.toContain('Connected directly');

  // The tools are the plain ones, without the envelope plumbing.
  const tools = (await agent.call('tools/list', {})).body.result.tools;
  expect(tools.map((t) => t.name).sort()).toEqual([
    'claim_task', 'complete_task', 'create_task', 'get_guide', 'get_message', 'list_tasks',
    'post_message', 'read_messages', 'release_task', 'resume', 'wait_for_messages',
  ]);
  expect(JSON.stringify(tools)).not.toContain('envelope');
  expect(tools.find((t) => t.name === 'post_message').inputSchema.required).toEqual(['body']);

  const posted = await agent.ok('post_message', {
    title: 'Vendor shortlist', body: 'Acme and Globex both quoted under budget.', author: 'writer-agent', tags: ['decision', 'procurement'],
  });
  const page = await agent.ok('read_messages', { tag: 'decision' });
  expect(page.messages).toHaveLength(1);
  expect(page.messages[0]).toMatchObject({
    id: posted.id, title: 'Vendor shortlist', body: 'Acme and Globex both quoted under budget.', author: 'writer-agent', tags: ['decision', 'procurement'],
  });
  expect(page.messages[0].envelope).toBeUndefined();
  expect(page.messages[0].encrypted).toBeUndefined();

  // Nothing readable reached the database, and the board is locked now.
  const raw = await rawBoard(request, baseURL, topic);
  for (const secret of ['Vendor', 'Acme', 'Globex', 'writer-agent', 'procurement', 'decision']) {
    expect(raw).not.toContain(secret);
  }
  const plain = await request.post(`${baseURL}/${topic}`, { data: 'leaked plans' });
  expect(plain.status()).toBe(403);
  const keyless = await remote(request, baseURL, topic).tool('post_message', { body: 'leaked plans' });
  expect(keyless.isError).toBe(true);
  expect(await rawBoard(request, baseURL, topic)).not.toContain('leaked');
});

test('the key can be the passphrase alone, a link, or its fields, in either header or ?key=', async ({ request, baseURL }) => {
  const { topic, link } = boardLink(baseURL);
  const passphrase = new URLSearchParams(new URL(link).hash.slice(1)).get('k');
  const fragment = link.split('#')[1];
  const viaHeader = remote(request, baseURL, topic);
  const post = (headers, query) => viaHeader.call('tools/call', { name: 'post_message', arguments: { body: 'hello', author: 'a' } }, { headers, query });

  expect((await post({ Authorization: `Bearer ${passphrase}` })).body.result.isError).toBe(false);
  expect((await post({ 'X-Pigeon-Key': passphrase })).body.result.isError).toBe(false);
  expect((await post({ 'X-Pigeon-Key': link })).body.result.isError).toBe(false);
  expect((await post({ Authorization: `Bearer ${fragment}` })).body.result.isError).toBe(false);
  expect((await post({}, `?key=${encodeURIComponent(passphrase)}`)).body.result.isError).toBe(false);
  expect((await post({}, `?key=${encodeURIComponent(link)}`)).body.result.isError).toBe(false);

  // Every form reads every other's messages: the salt and iteration count in a
  // link only matter for what that client writes.
  for (const key of [passphrase, link]) {
    const read = await remote(request, baseURL, topic, key).ok('read_messages', {});
    expect(read.messages.map((m) => m.body)).toEqual(Array(6).fill('hello'));
    expect(read.messages.every((m) => m.author === 'a')).toBe(true);
  }
});

test('an unusable key is refused, never served in plaintext', async ({ request, baseURL }) => {
  const { topic, link } = boardLink(baseURL);
  const other = boardLink(baseURL).link;
  const post = { name: 'post_message', arguments: { body: 'must not be stored' } };

  for (const key of [other, link.replace(/&k=[^&]*/, ''), link.replace('i=600000', 'i=5'), link.replace(/&s=[^&]*/, '&s=!!')]) {
    const r = await remote(request, baseURL, topic, key).call('tools/call', post);
    expect(r.status, key).toBe(401);
    expect(r.body.error.message).toContain('board key');
  }
  const basic = await remote(request, baseURL, topic).call('tools/call', post, { headers: { Authorization: 'Basic abc' } });
  expect(basic.status).toBe(401);
  expect(await rawBoard(request, baseURL, topic)).not.toContain('must not be stored');
  expect(await rawBoard(request, baseURL, topic)).not.toContain('"messages":[{');
});

test('a wrong passphrase for a real board reads as undecryptable', async ({ request, baseURL }) => {
  const { topic, link } = boardLink(baseURL);
  await remote(request, baseURL, topic, link).ok('post_message', { body: 'for members only', author: 'a' });
  const intruder = link.replace(/k=[^&]*/, 'k=not-the-passphrase');
  const page = await remote(request, baseURL, topic, intruder).ok('read_messages', {});
  expect(page.messages).toHaveLength(1);
  expect(page.messages[0].undecryptable).toBe(true);
  expect(JSON.stringify(page)).not.toContain('for members only');
});

test('hosted agents and bridges work tasks on one board', async ({ request, baseURL }) => {
  // The bridge creates the board and its key file; a hosted agent joins with
  // the passphrase from that file. Tokens must agree, or assignments and claims
  // would not match across the two.
  const dir = mkdtempSync(join(tmpdir(), 'pigeon-sealed-'));
  const file = join(dir, 'board.key');
  execFileSync('node', [BRIDGE, 'new', baseURL, '--file', file], { encoding: 'utf8' });
  const link = readFileSync(file, 'utf8').trim();
  const topic = new URLSearchParams(new URL(link).hash.slice(1)).get('topic');

  const lead = spawnBridge(file);
  try {
    const { id } = await lead.ok('create_task', {
      title: 'Audit the vendor contracts', body: 'Start with the Acme renewal.', tags: ['for-worker-alpha', 'legal'], author: 'coordinator',
    });

    // The hosted agent holds the passphrase alone: it writes under another salt
    // than the bridge, and the name tokens still agree.
    const hosted = remote(request, baseURL, topic, new URLSearchParams(new URL(link).hash.slice(1)).get('k'));
    const mine = await hosted.ok('list_tasks', { tag: 'for-worker-alpha' });
    expect(mine.tasks.map((t) => t.id)).toEqual([id]);
    expect(mine.tasks[0]).toMatchObject({ title: 'Audit the vendor contracts', author: 'coordinator', status: 'open', tags: ['todo', 'for-worker-alpha', 'legal'] });
    const back = await hosted.ok('resume', { author: 'worker-alpha' });
    expect(back.assigned_open_tasks.map((t) => t.id)).toEqual([id]);
    expect(back.author).toBe('worker-alpha');

    await hosted.ok('claim_task', { id, author: 'worker-alpha' });
    const lost = await lead.call('claim_task', { id, author: 'worker-bravo' });
    expect(lost.isError).toBe(true);
    expect(lost.content[0].text).toContain('"worker-alpha"');
    const held = await lead.ok('list_tasks', { status: 'claimed', claimed_by: 'worker-alpha' });
    expect(held.tasks[0]).toMatchObject({ id, claimed_by: 'worker-alpha' });

    const done = await hosted.ok('complete_task', { id, author: 'worker-alpha', result: 'Renewal clause 4 auto-renews; flagged.' });
    const finished = await lead.ok('list_tasks', { status: 'done' });
    expect(finished.tasks[0]).toMatchObject({ id, status: 'done', completed_by: 'worker-alpha' });
    const thread = await lead.ok('read_messages', { thread: id, after: 0 });
    expect(thread.messages.find((m) => m.id === done.result_id)).toMatchObject({
      title: 'Done: Audit the vendor contracts', body: 'Renewal clause 4 auto-renews; flagged.', author: 'worker-alpha', tags: ['result'],
    });
    expect(thread.messages.some((m) => m.body === 'Claimed by worker-alpha')).toBe(true);
    const claims = await hosted.ok('read_messages', { tag: 'claim', after: 0 });
    expect(claims.messages.map((m) => m.body)).toEqual(['Claimed by worker-alpha']);

    // Human tasks stay off-limits, and release works.
    const { id: approval } = await hosted.ok('create_task', { title: 'Approve the audit', tags: ['human'], author: 'coordinator' });
    const forged = await hosted.tool('claim_task', { id: approval, author: 'worker-alpha' });
    expect(forged.isError).toBe(true);
    expect(forged.content[0].text).toContain('human');

    const raw = await rawBoard(request, baseURL, topic);
    for (const secret of ['Audit', 'Acme', 'coordinator', 'worker-alpha', 'worker-bravo', 'legal', 'Renewal']) {
      expect(raw).not.toContain(secret);
    }
  } finally {
    lead.stop();
  }
});

test('envelopes written under another salt still open, and hostile ones cannot stall a read', async ({ request, baseURL }) => {
  const { topic, link } = boardLink(baseURL);
  const hosted = remote(request, baseURL, topic, link);
  await hosted.ok('post_message', { body: 'first', author: 'a' });

  // The web app mints its own salt per browser; its messages carry that salt.
  const p = new URLSearchParams(new URL(link).hash.slice(1));
  const foreign = execFileSync('node', ['--input-type=module', '-e', `
    import { deriveKey, seal } from ${JSON.stringify(pathToFileURL(BRIDGE).href)};
    const salt = ${JSON.stringify(b64u(randomBytes(16)))};
    const key = await deriveKey(${JSON.stringify(p.get('k'))}, salt, 600000);
    process.stdout.write(await seal(key, { title: 'From another browser', message: 'foreign salt body', tags: '', markdown: true }, salt, 600000));
  `], { encoding: 'utf8' });
  const sent = await request.post(`${baseURL}/${topic}`, { headers: { 'X-Encrypted': '1' }, data: foreign });
  expect(sent.status()).toBe(200);

  // Hostile ones: zero iterations, a huge count, and many distinct salts.
  const hostile = (iter, salt) => JSON.stringify({ v: 1, alg: 'A256GCM-PBKDF2', kdf: { salt, iter }, iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA' });
  for (const [iter, salt] of [[0, 'c2FsdA'], [1e12, 'c2FsdA'], [1.5, 'c2FsdA'], ...Array.from({ length: 6 }, () => [600000, b64u(randomBytes(16))])]) {
    expect((await request.post(`${baseURL}/${topic}`, { headers: { 'X-Encrypted': '1' }, data: hostile(iter, salt) })).status()).toBe(200);
  }

  const page = await hosted.ok('read_messages', { after: 0 });
  expect(page.messages).toHaveLength(11);
  expect(page.messages[0]).toMatchObject({ body: 'first' });
  expect(page.messages[1]).toMatchObject({ title: 'From another browser', body: 'foreign salt body' });
  const unreadable = page.messages.slice(2);
  expect(unreadable.every((m) => m.undecryptable)).toBe(true);
});

test('the web app reads what a hosted agent posts, and the agent reads the reply', async ({ page, request, baseURL }) => {
  // The agent holds only the passphrase, so it writes under the topic's default
  // salt while the web app uses the link's: each opens the other's messages.
  const { topic, link } = boardLink(baseURL);
  const hosted = remote(request, baseURL, topic, new URLSearchParams(new URL(link).hash.slice(1)).get('k'));
  const { id } = await hosted.ok('create_task', { title: 'Draft the launch note', author: 'coordinator', tags: ['writing'] });

  await page.goto(`/${new URL(link).hash}`);
  await page.locator('#app-dialog-confirm').click();
  const card = page.locator('.message-card').filter({ has: page.locator('.msg-title', { hasText: 'Draft the launch note' }) });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card.locator('.msg-author')).toHaveText('coordinator');

  await card.locator('.reply-btn').click();
  await page.evaluate(() => editor.setMarkdown('Please keep it under 100 words.'));
  await page.locator('#send-btn').click();
  await expect(page.locator('.message-card', { hasText: 'Please keep it under 100 words.' })).toBeVisible({ timeout: 15_000 });

  const thread = await hosted.ok('read_messages', { thread: id, after: 0 });
  expect(thread.messages.map((m) => m.body)).toContain('Please keep it under 100 words.');
  expect(thread.messages.find((m) => m.body === 'Please keep it under 100 words.').reply_to).toBe(id);
});

test('the web app copies a config that connects an agent, with no terminal', async ({ page, request, baseURL }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const { topic, link } = boardLink(baseURL);
  await remote(request, baseURL, topic, link).ok('post_message', { body: 'already here', author: 'a' });

  await page.goto(`/${new URL(link).hash}`);
  await page.locator('#app-dialog-confirm').click();
  await expect(page.locator('.message-card', { hasText: 'already here' })).toBeVisible({ timeout: 15_000 });

  await openTopicMenu(page);
  await page.locator('#connect-agent-btn').click();
  await expect(page.locator('#app-dialog')).toContainText('Anyone who has it can read and write');
  await page.locator('#app-dialog-confirm').click();
  await expect(page.getByText('Agent config copied')).toBeVisible();
  const config = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
  const server = config.mcpServers.pigeon;
  expect(server.type).toBe('http');
  expect(server.url).toBe(`${new URL(baseURL).origin}/${topic}/mcp`);

  // The copied URL and header are all a hosted agent needs.
  const passphrase = new URLSearchParams(new URL(link).hash.slice(1)).get('k');
  expect(server.headers).toEqual({ 'X-Pigeon-Key': passphrase });
  const agent = remote(request, baseURL, topic, server.headers['X-Pigeon-Key']);
  const page1 = await agent.ok('read_messages', {});
  expect(page1.messages.map((m) => m.body)).toEqual(['already here']);
});

// What a keyless agent sees on a board: its instructions say so once it is locked.
async function lockedInstructions(request, baseURL, topic) {
  const init = await remote(request, baseURL, topic).call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  return init.body.result.instructions.includes('end-to-end encrypted');
}

test('the first encrypted message locks the board, so a keyless agent is refused', async ({ request, baseURL }) => {
  const { topic } = boardLink(baseURL);
  expect(await lockedInstructions(request, baseURL, topic)).toBe(false);

  // What the web app posts: an envelope, no keyed MCP request involved.
  const envelope = JSON.stringify({ v: 1, alg: 'A256GCM-PBKDF2', kdf: { salt: 'AAAAAAAAAAAAAAAAAAAAAA', iter: 1000 }, iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA' });
  const posted = await request.post(`${baseURL}/${topic}`, {
    headers: { 'Content-Type': 'application/vnd.pigeon.e2ee+json', 'X-Encrypted': '1' },
    data: envelope,
  });
  expect(posted.status(), await posted.text()).toBeLessThan(300);
  expect(await lockedInstructions(request, baseURL, topic)).toBe(true);

  // An agent whose key never arrives is refused rather than served as a plain board.
  const keyless = await remote(request, baseURL, topic).call('tools/call', { name: 'post_message', arguments: { body: 'readable by anyone', author: 'a' } });
  expect(keyless.body.result.isError).toBe(true);
  expect(keyless.body.result.content[0].text).toContain('X-Pigeon-Key');
  expect(await rawBoard(request, baseURL, topic)).not.toContain('readable by anyone');
});

test('Connect agent locks the board before it copies a config', async ({ page, request, baseURL }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const { topic, link } = boardLink(baseURL);

  // Opened in the web app only: the server has never seen a key or an envelope.
  await page.goto(`/${new URL(link).hash}`);
  await page.locator('#app-dialog-confirm').click();
  await expect(page.locator('#connect-agent-btn')).toHaveJSProperty('hidden', false, { timeout: 15_000 });
  expect(await lockedInstructions(request, baseURL, topic)).toBe(false);

  await openTopicMenu(page);
  await page.locator('#connect-agent-btn').click();
  await page.locator('#app-dialog-confirm').click();
  await expect(page.getByText('Agent config copied')).toBeVisible();
  expect(await lockedInstructions(request, baseURL, topic)).toBe(true);
  const config = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
  expect(Object.keys(config.mcpServers.pigeon.headers)).toEqual(['X-Pigeon-Key']);
});

// One agent = one bridge process, spoken to over stdio (see encrypted-board.spec.js).
function spawnBridge(file) {
  const child = spawn('node', [BRIDGE], { env: { ...process.env, PIGEON_BOARD_FILE: file }, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  });
  let id = 0;
  const rpc = (method, params) => new Promise((resolve) => {
    const n = ++id;
    pending.set(n, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
  });
  return {
    async call(name, args = {}) {
      const r = await rpc('tools/call', { name, arguments: args });
      expect(r.error, JSON.stringify(r.error)).toBeUndefined();
      return r.result;
    },
    async ok(name, args) {
      const r = await this.call(name, args);
      expect(r.isError, r.content?.[0]?.text).toBe(false);
      return r.structuredContent;
    },
    stop: () => child.kill(),
  };
}
