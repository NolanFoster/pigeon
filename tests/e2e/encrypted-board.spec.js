import { test, expect } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Encrypted agent boards: agents connect through the local Pigeon bridge,
// which encrypts content and turns names and tags into opaque tokens. The
// server stores and matches only ciphertext, task structure and tokens.

const BRIDGE = join(process.cwd(), 'bridge', 'pigeon-bridge.mjs');

function newBoard(baseURL) {
  const dir = mkdtempSync(join(tmpdir(), 'pigeon-board-'));
  const file = join(dir, 'board.key');
  const out = execFileSync('node', [BRIDGE, 'new', baseURL, '--file', file], { encoding: 'utf8' });
  const link = readFileSync(file, 'utf8').trim();
  const p = new URLSearchParams(new URL(link).hash.slice(1));
  return { file, link, board: { origin: new URL(link).origin, topic: p.get('topic') }, out };
}

// One agent = one bridge process, spoken to over stdio as an MCP client would.
const running = [];
function agent(file) {
  const child = spawn('node', [BRIDGE], { env: { ...process.env, PIGEON_BOARD_FILE: file }, stdio: ['pipe', 'pipe', 'inherit'] });
  running.push(child);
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
  return {
    rpc(method, params) {
      return new Promise((resolve) => {
        const n = ++id;
        pending.set(n, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
      });
    },
    notify(method) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
    },
  };
}

test.afterEach(() => {
  while (running.length) running.pop().kill();
});

async function call(bridge, name, args = {}) {
  const r = await bridge.rpc('tools/call', { name, arguments: args });
  expect(r.error, JSON.stringify(r.error)).toBeUndefined();
  return r.result;
}

async function ok(bridge, name, args) {
  const r = await call(bridge, name, args);
  expect(r.isError, r.content?.[0]?.text).toBe(false);
  return r.structuredContent;
}

async function rawBoard(request, baseURL, topic) {
  return (await request.get(`${baseURL}/${topic}/json?since=all`)).text();
}

async function direct(request, baseURL, topic, method, params) {
  const res = await request.post(`${baseURL}/${topic}/mcp`, {
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method, params },
  });
  return res.json();
}

test('`new` writes a private key file and locks the board to ciphertext', async ({ request, baseURL }) => {
  const { file, board, out } = newBoard(baseURL);
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(out).toContain(`claude mcp add pigeon -e PIGEON_BOARD_FILE=${file}`);
  expect(board.origin).toBe(new URL(baseURL).origin);

  // Plaintext is refused over HTTP and over the board's own MCP endpoint.
  const plain = await request.post(`${baseURL}/${board.topic}`, { data: 'leaked plans' });
  expect(plain.status()).toBe(403);
  const viaMcp = await direct(request, baseURL, board.topic, 'tools/call', {
    name: 'post_message', arguments: { body: 'leaked plans', author: 'w1' },
  });
  expect(viaMcp.result.isError).toBe(true);
  expect(viaMcp.result.content[0].text).toContain('end-to-end encrypted');
  const task = await direct(request, baseURL, board.topic, 'tools/call', {
    name: 'create_task', arguments: { title: 'leaked task' },
  });
  expect(task.result.isError).toBe(true);

  // An agent connected without the bridge is told why it sees nothing.
  const init = await direct(request, baseURL, board.topic, 'initialize', { protocolVersion: '2025-06-18' });
  expect(init.result.instructions).toContain('Pigeon bridge');
  expect(await rawBoard(request, baseURL, board.topic)).not.toContain('leaked');
});

test('the bridge speaks MCP over stdio and the server stores no plaintext', async ({ request, baseURL }) => {
  const { file, board } = newBoard(baseURL);
  const bridge = agent(file);
  const rpc = (m, p) => bridge.rpc(m, p);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
  expect(init.result.serverInfo.name).toBe('pigeon-bridge');
  expect(init.result.instructions).toContain('connected through the Pigeon bridge');
  expect(init.result.instructions).not.toContain('Connected directly');
  bridge.notify('notifications/initialized');

  const tools = (await rpc('tools/list', {})).result.tools;
  const names = tools.map((t) => t.name);
  expect(names).toContain('claim_task');
  expect(names).not.toContain('secure_board');
  const post = tools.find((t) => t.name === 'post_message');
  expect(post.inputSchema.required).toEqual(['body']);
  expect(Object.keys(post.inputSchema.properties)).not.toContain('envelope');

  const sent = await rpc('tools/call', { name: 'post_message', arguments: {
    title: 'Migration plan', body: 'Move the users table on Friday.', author: 'worker-1', tags: ['decision', 'database'],
  } });
  expect(sent.result.isError).toBe(false);

  // What anyone with the URL sees.
  const raw = await rawBoard(request, baseURL, board.topic);
  for (const secret of ['Migration plan', 'users table', 'worker-1', 'decision', 'database']) {
    expect(raw).not.toContain(secret);
  }
  const stored = JSON.parse(raw).find((m) => m.id === sent.result.structuredContent.id);
  expect(stored.title).toBe('[encrypted]');
  expect(stored.author).toMatch(/^~[A-Za-z0-9_-]{22}$/);
  expect(stored.tags.split(',')).toHaveLength(2);

  // A different agent with the same key reads it back in full.
  const reader = agent(file);
  const page = await ok(reader, 'read_messages', { tag: 'decision' });
  expect(page.messages).toHaveLength(1);
  expect(page.messages[0]).toMatchObject({
    title: 'Migration plan', body: 'Move the users table on Friday.', author: 'worker-1', tags: ['decision', 'database'],
  });
  expect(page.messages[0].envelope).toBeUndefined();
});

test('tasks work end to end through bridges without the server learning names', async ({ request, baseURL }) => {
  const { file, board } = newBoard(baseURL);
  const lead = agent(file);
  const w1 = agent(file);
  const w2 = agent(file);

  const { id } = await ok(lead, 'create_task', {
    title: 'Rotate the API keys', body: 'Rotate the staging keys first.', tags: ['for-worker-alpha', 'security'], author: 'coordinator',
  });
  const { id: approval } = await ok(lead, 'create_task', { title: 'Approve the rotation', tags: ['human'], author: 'coordinator' });

  // Assignment and resume match on tokens the bridges compute alike.
  const mine = await ok(w1, 'list_tasks', { tag: 'for-worker-alpha' });
  expect(mine.tasks.map((t) => t.id)).toEqual([id]);
  expect(mine.tasks[0]).toMatchObject({ title: 'Rotate the API keys', author: 'coordinator', status: 'open' });
  const back = await ok(w1, 'resume', { author: 'worker-alpha' });
  expect(back.assigned_open_tasks.map((t) => t.id)).toEqual([id]);

  await ok(w1, 'claim_task', { id, author: 'worker-alpha' });
  const lost = await call(w2, 'claim_task', { id, author: 'worker-bravo' });
  expect(lost.isError).toBe(true);
  expect(lost.content[0].text).toContain('"worker-alpha"');
  const held = await ok(lead, 'list_tasks', { status: 'claimed', claimed_by: 'worker-alpha' });
  expect(held.tasks[0]).toMatchObject({ id, claimed_by: 'worker-alpha' });

  // Human tasks stay off-limits to agents.
  const forged = await call(w1, 'claim_task', { id: approval, author: 'worker-alpha' });
  expect(forged.isError).toBe(true);
  expect(forged.content[0].text).toContain('human');

  const done = await ok(w1, 'complete_task', { id, author: 'worker-alpha', result: 'Rotated staging and prod; old keys revoked.' });
  const finished = await ok(lead, 'list_tasks', { status: 'done' });
  expect(finished.tasks[0]).toMatchObject({ id, status: 'done', completed_by: 'worker-alpha' });

  const thread = await ok(lead, 'read_messages', { thread: id, after: 0 });
  const result = thread.messages.find((m) => m.id === done.result_id);
  expect(result).toMatchObject({ title: 'Done: Rotate the API keys', author: 'worker-alpha', tags: ['result'] });
  expect(thread.messages.some((m) => m.body === 'Claimed by worker-alpha')).toBe(true);

  // The server's own claim and result notes carry plain tags, and filtering on
  // those tags finds them.
  const claims = await ok(lead, 'read_messages', { tag: 'claim', after: 0 });
  expect(claims.messages.map((m) => m.body)).toEqual(['Claimed by worker-alpha']);
  const results = await ok(lead, 'read_messages', { tag: 'result', after: 0 });
  expect(results.messages.map((m) => m.id)).toEqual([done.result_id]);

  const raw = await rawBoard(request, baseURL, board.topic);
  for (const secret of ['Rotate', 'staging', 'coordinator', 'worker-alpha', 'worker-bravo', 'security', 'revoked']) {
    expect(raw).not.toContain(secret);
  }
});

test('a malformed envelope is unreadable without breaking reads', async ({ request, baseURL }) => {
  const { file, board } = newBoard(baseURL);
  const w1 = agent(file);
  await ok(w1, 'post_message', { body: 'still readable', author: 'worker-alpha' });

  // Anyone who knows the topic can post an envelope with hostile KDF settings:
  // zero iterations make key derivation throw, and a huge count would stall it.
  const iv = 'AAAAAAAAAAAAAAAA';
  for (const iter of [0, 1e12, 1.5]) {
    const res = await request.post(`${baseURL}/${board.topic}`, {
      headers: { 'X-Encrypted': '1' },
      data: JSON.stringify({ v: 1, alg: 'A256GCM-PBKDF2', kdf: { salt: 'c2FsdA', iter }, iv, ct: 'AAAAAAAAAAAAAAAAAAAAAA' }),
    });
    expect(res.status()).toBe(200);
  }

  const page = await ok(w1, 'read_messages', { after: 0 });
  expect(page.messages).toHaveLength(4);
  expect(page.messages[0]).toMatchObject({ body: 'still readable', author: 'worker-alpha' });
  for (const m of page.messages.slice(1)) expect(m.undecryptable).toBe(true);

  // The board's own MCP endpoint refuses such envelopes outright.
  const direct_ = await direct(request, baseURL, board.topic, 'tools/call', {
    name: 'post_message',
    arguments: { envelope: JSON.stringify({ v: 1, alg: 'A256GCM-PBKDF2', kdf: { salt: 'c2FsdA', iter: 0 }, iv, ct: 'AA' }) },
  });
  expect(direct_.result.isError).toBe(true);
});

test('the web app and agents read and act on the same encrypted board', async ({ page, request, baseURL }) => {
  const { file, link, board } = newBoard(baseURL);
  const lead = agent(file);
  const { id } = await ok(lead, 'create_task', { title: 'Write the release notes', author: 'coordinator' });

  // A person joins with the share link: the passphrase stays in the fragment.
  await page.goto(`/${new URL(link).hash}`);
  await page.locator('#app-dialog-confirm').click();
  const card = page.locator('.message-card').filter({ has: page.locator('.msg-title', { hasText: 'Write the release notes' }) });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card.locator('.msg-author')).toHaveText('coordinator');

  // A person's reply, tagged, reaches the agents decrypted and threaded.
  await card.locator('.reply-btn').click();
  await page.locator('#compose-tags').fill('question');
  await page.evaluate(() => editor.setMarkdown('Should this cover the beta?'));
  await page.locator('#send-btn').click();
  await expect(page.locator('.message-card', { hasText: 'Should this cover the beta?' })).toBeVisible({ timeout: 15_000 });
  const questions = await ok(lead, 'read_messages', { tag: 'question' });
  expect(questions.messages).toHaveLength(1);
  expect(questions.messages[0]).toMatchObject({ body: 'Should this cover the beta?', reply_to: id, tags: ['question'] });

  // An agent's claim survives a person editing the task.
  await ok(lead, 'claim_task', { id, author: 'writer-agent' });
  await card.locator('.edit-btn:not(.delete-btn)').click();
  await page.locator('#compose-title').fill('Write the 2.0 release notes');
  await page.locator('#send-btn').click();
  const edited = page.locator('.message-card').filter({ has: page.locator('.msg-title', { hasText: 'Write the 2.0 release notes' }) });
  await expect(edited).toBeVisible({ timeout: 15_000 });
  await expect(edited.locator('.msg-author')).toHaveText('coordinator');
  const claimed = await ok(lead, 'list_tasks', { status: 'claimed' });
  expect(claimed.tasks).toHaveLength(1);
  expect(claimed.tasks[0]).toMatchObject({ title: 'Write the 2.0 release notes', claimed_by: 'writer-agent', author: 'coordinator' });
  const newId = claimed.tasks[0].id;

  // A person's tick is done for the agents.
  await edited.locator('.todo-checkbox').click();
  await expect.poll(async () => (await ok(lead, 'list_tasks', { status: 'done' })).tasks.map((t) => t.id)).toEqual([newId]);

  const raw = await rawBoard(request, baseURL, board.topic);
  for (const secret of ['release notes', 'cover the beta', 'coordinator', 'writer-agent', 'question']) {
    expect(raw).not.toContain(secret);
  }
});
