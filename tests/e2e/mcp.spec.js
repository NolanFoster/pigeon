import { test, expect } from '@playwright/test';
import { openAddTopic } from './helpers.js';
import crypto from 'node:crypto';

// The MCP endpoint is plain HTTP (stateless Streamable HTTP), so these specs
// drive it with the request fixture — no browser page needed.

let rpcId = 0;
async function rpc(request, baseURL, topic, method, params, headers = {}) {
  const res = await request.post(`${baseURL}/${topic}/mcp`, {
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    data: { jsonrpc: '2.0', id: ++rpcId, method, params },
  });
  expect(res.status(), await res.text()).toBe(200);
  return res.json();
}

async function call(request, baseURL, topic, name, args = {}) {
  const body = await rpc(request, baseURL, topic, 'tools/call', { name, arguments: args });
  expect(body.error, JSON.stringify(body.error)).toBeUndefined();
  return body.result;
}

async function ok(request, baseURL, topic, name, args) {
  const result = await call(request, baseURL, topic, name, args);
  expect(result.isError, result.content?.[0]?.text).toBe(false);
  return result.structuredContent;
}

const board = (name) => `mcp-${name}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

test('handshake: initialize, tools/list, notifications, and transport guards', async ({ request, baseURL }) => {
  const topic = board('init');
  const init = await rpc(request, baseURL, topic, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e', version: '0' },
  });
  expect(init.result.protocolVersion).toBe('2025-06-18');
  expect(init.result.capabilities.tools).toBeTruthy();
  expect(init.result.instructions).toContain(topic);

  const notif = await request.post(`${baseURL}/${topic}/mcp`, {
    headers: { 'Content-Type': 'application/json' },
    data: { jsonrpc: '2.0', method: 'notifications/initialized' },
  });
  expect(notif.status()).toBe(202);

  const list = await rpc(request, baseURL, topic, 'tools/list', {});
  const names = list.result.tools.map((t) => t.name).sort();
  expect(names).toEqual([
    'claim_task', 'complete_task', 'create_task', 'get_guide', 'get_message', 'list_tasks',
    'post_message', 'read_messages', 'release_task', 'resume', 'secure_board', 'wait_for_messages',
  ]);

  const unknown = await rpc(request, baseURL, topic, 'completion/complete', {});
  expect(unknown.error.code).toBe(-32601);

  expect((await request.get(`${baseURL}/${topic}/mcp`)).status()).toBe(405);

  const foreign = await request.post(`${baseURL}/${topic}/mcp`, {
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    data: { jsonrpc: '2.0', id: 1, method: 'ping' },
  });
  expect(foreign.status()).toBe(403);

  const badVersion = await request.post(`${baseURL}/${topic}/mcp`, {
    headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '1999-01-01' },
    data: { jsonrpc: '2.0', id: 1, method: 'ping' },
  });
  expect(badVersion.status()).toBe(400);

  const parse = await request.post(`${baseURL}/${topic}/mcp`, {
    headers: { 'Content-Type': 'application/json' },
    data: Buffer.from('{not json'),
  });
  expect(parse.status()).toBe(400);
  expect((await parse.json()).error.code).toBe(-32700);
});

test('post and read: same-second messages are never skipped by the cursor', async ({ request, baseURL }) => {
  const topic = board('cursor');

  const first = await ok(request, baseURL, topic, 'read_messages', {});
  expect(first.messages).toEqual([]);
  const cursor0 = first.next_cursor;

  // Three posts inside one second: created_at cannot order them, seq must.
  const posted = [];
  for (const n of [1, 2, 3]) {
    posted.push(await ok(request, baseURL, topic, 'post_message', {
      body: `m${n}`, author: 'writer', tags: ['status'],
    }));
  }
  expect(posted.map((p) => p.push_attempted)).toEqual([0, 0, 0]);
  expect(posted[1].seq).toBeGreaterThan(posted[0].seq);
  expect(posted[2].seq).toBeGreaterThan(posted[1].seq);

  // Read two, then continue from the cursor: the third must still come back.
  const page1 = await ok(request, baseURL, topic, 'read_messages', { after: cursor0, limit: 2 });
  expect(page1.messages.map((m) => m.body)).toEqual(['m1', 'm2']);
  expect(page1.has_more).toBe(true);
  const page2 = await ok(request, baseURL, topic, 'read_messages', { after: page1.next_cursor });
  expect(page2.messages.map((m) => m.body)).toEqual(['m3']);
  expect(page2.messages[0]).toMatchObject({ author: 'writer', tags: ['status'] });
  expect(page2.has_more).toBe(false);

  // Plain HTTP publishes join the same sequence, with X-Author / X-Reply-To.
  const http = await request.post(`${baseURL}/${topic}`, {
    headers: { 'X-Author': 'human', 'X-Reply-To': posted[0].id },
    data: 'from curl',
  });
  expect(http.ok()).toBeTruthy();
  const page3 = await ok(request, baseURL, topic, 'read_messages', { after: page2.next_cursor });
  expect(page3.messages).toHaveLength(1);
  expect(page3.messages[0]).toMatchObject({ author: 'human', reply_to: posted[0].id, body: 'from curl' });

  // Thread filter: the root and its direct replies only.
  const thread = await ok(request, baseURL, topic, 'read_messages', { thread: posted[0].id });
  expect(thread.messages.map((m) => m.body)).toEqual(['m1', 'from curl']);

  // The existing JSON poll carries the new fields too.
  const poll = await (await request.get(`${baseURL}/${topic}/json?since=all`)).json();
  expect(poll.map((m) => m.seq)).toEqual([...poll.map((m) => m.seq)].sort((a, b) => a - b));
  expect(poll.at(-1).author).toBe('human');

  // A reply to a message that does not exist is refused on both paths.
  const dangling = await call(request, baseURL, topic, 'post_message', {
    body: 'x', reply_to: '00000000-0000-0000-0000-000000000000',
  });
  expect(dangling.isError).toBe(true);
  expect(dangling.content[0].text).toContain('reply_to not found');
  const danglingHttp = await request.post(`${baseURL}/${topic}`, {
    headers: { 'X-Reply-To': '00000000-0000-0000-0000-000000000000' },
    data: 'x',
  });
  expect(danglingHttp.status()).toBe(400);

  // A typo in an argument is an error, not a silently empty post.
  const typo = await call(request, baseURL, topic, 'post_message', { message: 'oops' });
  expect(typo.isError).toBe(true);
});

test('wait_for_messages returns as soon as someone posts', async ({ request, baseURL }) => {
  const topic = board('wait');
  const { next_cursor } = await ok(request, baseURL, topic, 'read_messages', {});

  const started = Date.now();
  const waiting = ok(request, baseURL, topic, 'wait_for_messages', { after: next_cursor, timeout_seconds: 15 });
  await new Promise((r) => setTimeout(r, 1500));
  await ok(request, baseURL, topic, 'post_message', { body: 'ping', author: 'other' });
  const got = await waiting;
  expect(got.messages.map((m) => m.body)).toEqual(['ping']);
  expect(Date.now() - started).toBeLessThan(10_000);

  const empty = await ok(request, baseURL, topic, 'wait_for_messages', { after: got.next_cursor, timeout_seconds: 1 });
  expect(empty.messages).toEqual([]);
  expect(empty.next_cursor).toBe(got.next_cursor);
});

test('tasks: one winner per claim race, holder-only completion, UI-compatible markers', async ({ request, baseURL }) => {
  const topic = board('tasks');
  const { id } = await ok(request, baseURL, topic, 'create_task', {
    title: 'Fix the flaky test', body: 'See CI run 42', author: 'lead',
  });

  let open = await ok(request, baseURL, topic, 'list_tasks', {});
  expect(open.tasks.map((t) => t.id)).toEqual([id]);
  expect(open.tasks[0]).toMatchObject({ status: 'open', title: 'Fix the flaky test', tags: ['todo'] });

  // Five agents race for the same task: exactly one wins.
  const agents = ['a1', 'a2', 'a3', 'a4', 'a5'];
  const results = await Promise.all(
    agents.map((author) => call(request, baseURL, topic, 'claim_task', { id, author })),
  );
  const winners = results.filter((r) => !r.isError);
  expect(winners).toHaveLength(1);
  const winner = winners[0].structuredContent.claimed_by;
  for (const r of results.filter((r) => r.isError)) {
    expect(r.content[0].text).toContain('already claimed');
  }

  // Claimed tasks leave the open list.
  expect((await ok(request, baseURL, topic, 'list_tasks', {})).tasks).toEqual([]);
  const claimed = await ok(request, baseURL, topic, 'list_tasks', { status: 'claimed' });
  expect(claimed.tasks[0]).toMatchObject({ id, status: 'claimed', claimed_by: winner });

  // Re-claiming renews; it is not a new claim.
  const renew = await ok(request, baseURL, topic, 'claim_task', { id, author: winner, lease_seconds: 120 });
  expect(renew.renewed).toBe(true);

  // A loser can neither complete nor release it.
  const loser = agents.find((a) => a !== winner);
  const steal = await call(request, baseURL, topic, 'complete_task', { id, author: loser });
  expect(steal.isError).toBe(true);
  const badRelease = await call(request, baseURL, topic, 'release_task', { id, author: loser });
  expect(badRelease.isError).toBe(true);

  const done = await ok(request, baseURL, topic, 'complete_task', {
    id, author: winner, result: 'Pinned the clock; green 20/20.',
  });
  expect(done.completed).toBe(true);
  expect(done.result_id).toBeTruthy();

  const finished = await ok(request, baseURL, topic, 'list_tasks', { status: 'done' });
  expect(finished.tasks[0]).toMatchObject({ id, status: 'done', completed_by: winner });
  const again = await call(request, baseURL, topic, 'complete_task', { id, author: winner });
  expect(again.isError).toBe(true);

  // The marker is exactly what the web UI writes and reads.
  const poll = await (await request.get(`${baseURL}/${topic}/json?since=all`)).json();
  const marker = poll.find((m) => m.id === done.marker_id);
  expect(marker.tags).toBe('todo,done');
  expect(marker.message).toBe(id);
  const claimNote = poll.find((m) => m.tags === 'claim' && m.reply_to === id);
  expect(claimNote.message).toBe(`Claimed by ${winner}`);
  const resultMsg = poll.find((m) => m.id === done.result_id);
  expect(resultMsg).toMatchObject({ reply_to: id, tags: 'result' });
});

test('tasks: release hands over, and a box ticked in the UI counts as done', async ({ request, baseURL }) => {
  const topic = board('handover');
  const { id } = await ok(request, baseURL, topic, 'create_task', { title: 'Write docs' });
  await ok(request, baseURL, topic, 'claim_task', { id, author: 'first' });
  await ok(request, baseURL, topic, 'release_task', { id, author: 'first', reason: 'out of time' });
  const taken = await ok(request, baseURL, topic, 'claim_task', { id, author: 'second' });
  expect(taken.renewed).toBe(false);

  // The web UI ticks a task by publishing a todo,done marker over HTTP.
  const { id: other } = await ok(request, baseURL, topic, 'create_task', { title: 'Review docs' });
  const tick = await request.post(`${baseURL}/${topic}`, { headers: { 'X-Tags': 'todo,done' }, data: other });
  expect(tick.ok()).toBeTruthy();
  const all = await ok(request, baseURL, topic, 'list_tasks', { status: 'all' });
  const byId = Object.fromEntries(all.tasks.map((t) => [t.id, t]));
  expect(byId[other].status).toBe('done');
  expect(byId[id]).toMatchObject({ status: 'claimed', claimed_by: 'second' });

  // A plain message is not a task.
  const plain = await ok(request, baseURL, topic, 'post_message', { body: 'hello' });
  const notTask = await call(request, baseURL, topic, 'claim_task', { id: plain.id, author: 'x' });
  expect(notTask.isError).toBe(true);
  expect(notTask.content[0].text).toContain('not a task');
});

// --- Regressions from review ------------------------------------------------

test('a claim racing a completion never leaves both sides believing they won', async ({ request, baseURL }) => {
  const topic = board('race');
  for (let i = 0; i < 6; i++) {
    const { id } = await ok(request, baseURL, topic, 'create_task', { title: `t${i}` });
    const [claim, complete] = await Promise.all([
      call(request, baseURL, topic, 'claim_task', { id, author: 'A' }),
      call(request, baseURL, topic, 'complete_task', { id, author: 'B' }),
    ]);
    expect(claim.isError && complete.isError, `round ${i}: someone must win`).toBe(false);
    expect(!claim.isError && !complete.isError, `round ${i}: claim and completion both succeeded`).toBe(false);
  }
});

test('X-Replaces edits atomically: claim, author, thread and completion follow the copy', async ({ request, baseURL }) => {
  const topic = board('edit');
  const author = 'Planner 🐦 Zoë';
  const { id: parent } = await ok(request, baseURL, topic, 'post_message', { body: 'root' });
  const { id } = await ok(request, baseURL, topic, 'create_task', { title: 'Ship it', author });
  await ok(request, baseURL, topic, 'claim_task', { id, author: 'A' });
  const reply = await ok(request, baseURL, topic, 'post_message', { body: 'on it', reply_to: id });

  // What the web UI now sends: the new content and X-Replaces only. Author
  // (which a browser cannot put in a header) and thread come from the old row.
  const edit = async (oldId, body) => {
    const res = await request.post(`${baseURL}/${topic}`, {
      headers: { 'X-Tags': 'todo', 'X-Title': body, 'X-Replaces': oldId }, data: body,
    });
    expect(res.ok(), await res.text()).toBeTruthy();
    return res.headers()['x-message-id'];
  };
  const v2 = await edit(id, 'Ship it v2');

  const old = await call(request, baseURL, topic, 'get_message', { id });
  expect(old.isError, 'the original is deleted by the edit').toBe(true);
  const claimed = await ok(request, baseURL, topic, 'list_tasks', { status: 'claimed' });
  expect(claimed.tasks.map((t) => [t.id, t.claimed_by, t.author])).toEqual([[v2, 'A', author]]);
  expect((await ok(request, baseURL, topic, 'get_message', { id: reply.id })).reply_to).toBe(v2);

  // Edit a completed task: it stays complete (the marker follows it).
  await ok(request, baseURL, topic, 'complete_task', { id: v2, author: 'A', result: 'shipped' });
  const v3 = await edit(v2, 'Ship it v3');
  const done = await ok(request, baseURL, topic, 'list_tasks', { status: 'done' });
  expect(done.tasks.map((t) => [t.id, t.completed_by])).toEqual([[v3, 'A']]);
  const poll = await (await request.get(`${baseURL}/${topic}/json?since=all`)).json();
  expect(poll.filter((m) => m.tags === 'todo,done').map((m) => m.message)).toEqual([v3]);

  // A reply edited after its parent was deleted keeps working; the link drops.
  const r2 = await ok(request, baseURL, topic, 'post_message', { body: 'child', reply_to: parent });
  await request.delete(`${baseURL}/${topic}/messages/${parent}`);
  const res = await request.post(`${baseURL}/${topic}`, { headers: { 'X-Replaces': r2.id }, data: 'child v2' });
  expect(res.ok()).toBeTruthy();
  const child = await ok(request, baseURL, topic, 'get_message', { id: res.headers()['x-message-id'] });
  expect(child.reply_to).toBeUndefined();
});

test('a failed completion does not leave the task claimed or shorten a lease', async ({ request, baseURL }) => {
  const topic = board('failcomplete');
  const { id } = await ok(request, baseURL, topic, 'create_task', { title: 'x'.repeat(1020) });
  const tooBig = await call(request, baseURL, topic, 'complete_task', { id, author: 'B', result: 'r'.repeat(9000) });
  expect(tooBig.isError).toBe(true);
  expect((await ok(request, baseURL, topic, 'list_tasks', {})).tasks.map((t) => t.id)).toEqual([id]);

  const held = await ok(request, baseURL, topic, 'claim_task', { id, author: 'A', lease_seconds: 7200 });
  const again = await call(request, baseURL, topic, 'complete_task', { id, author: 'A', result: 'r'.repeat(9000) });
  expect(again.isError).toBe(true);
  const claimed = await ok(request, baseURL, topic, 'list_tasks', { status: 'claimed' });
  expect(claimed.tasks[0]).toMatchObject({ claimed_by: 'A', claim_expires_at: held.expires_at });

  // A task title at the cap still completes: the "Done: …" result title is cut.
  const done = await ok(request, baseURL, topic, 'complete_task', { id, author: 'A', result: 'ok' });
  expect(done.completed).toBe(true);
});

test('a person ticking a box in an agent task keeps the agent, its claim and its thread', async ({ page, request, baseURL }) => {
  const topic = board('ui');
  const { id } = await ok(request, baseURL, topic, 'create_task', {
    title: 'Checklist', body: '- [ ] first\n- [ ] second', author: 'Agent 🐦',
  });
  await ok(request, baseURL, topic, 'claim_task', { id, author: 'A' });

  await page.goto('/');
  await openAddTopic(page);
  await page.locator('#topic-input').fill(topic);
  await page.locator('#subscribe-btn').click();
  const card = page.locator('.message-card').filter({ has: page.locator('.msg-title', { hasText: 'Checklist' }) });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.locator('.md-task-checkbox').first().click();
  await expect(card.locator('.md-task-checkbox').first()).toBeChecked();

  await expect.poll(async () => {
    const r = await ok(request, baseURL, topic, 'list_tasks', { status: 'claimed' });
    return r.tasks.map((t) => [t.id !== id, t.author, t.claimed_by, t.body]);
  }).toEqual([[true, 'Agent 🐦', 'A', '- [x] first\n- [ ] second']]);
  await expect(page.locator('.message-card').filter({ has: page.locator('.msg-title', { hasText: 'Checklist' }) })).toHaveCount(1);
});

test('tags with spaces match the way the web UI reads them', async ({ request, baseURL }) => {
  const topic = board('tags');
  await ok(request, baseURL, topic, 'post_message', { body: 'x', tags: ['needs review', 'y'] });
  const hit = await ok(request, baseURL, topic, 'read_messages', { tag: 'needs review' });
  expect(hit.messages).toHaveLength(1);
  expect(hit.messages[0].tags).toEqual(['needs review', 'y']);

  // "to do" is not "todo": neither list_tasks nor claim_task treats it as a task.
  await request.post(`${baseURL}/${topic}`, { headers: { 'X-Tags': 'to do' }, data: 'nope' });
  // " todo , urgent " is one, stored normalized.
  const r = await request.post(`${baseURL}/${topic}`, { headers: { 'X-Tags': ' todo , urgent ' }, data: 'yes' });
  const id = r.headers()['x-message-id'];
  const open = await ok(request, baseURL, topic, 'list_tasks', {});
  expect(open.tasks.map((t) => t.id)).toEqual([id]);
  expect(open.tasks[0].tags).toEqual(['todo', 'urgent']);

  // A marker posted with a trailing newline (echo $id | curl --data-binary @-)
  // ticks the box in the UI, so it completes the task for agents too.
  await request.post(`${baseURL}/${topic}`, { headers: { 'X-Tags': 'todo,done' }, data: `${id}\n` });
  const done = await ok(request, baseURL, topic, 'list_tasks', { status: 'done' });
  expect(done.tasks.map((t) => t.id)).toEqual([id]);
});

test('list_tasks pages with a cursor; long bodies are previewed in lists', async ({ request, baseURL }) => {
  const topic = board('page');
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await ok(request, baseURL, topic, 'create_task', { title: `t${i}` })).id);
  const p1 = await ok(request, baseURL, topic, 'list_tasks', { limit: 3 });
  expect(p1.tasks.map((t) => t.id)).toEqual(ids.slice(0, 3));
  expect(p1.has_more).toBe(true);
  const p2 = await ok(request, baseURL, topic, 'list_tasks', { limit: 3, after: p1.next_cursor });
  expect(p2.tasks.map((t) => t.id)).toEqual(ids.slice(3));
  expect(p2.has_more).toBe(false);

  const long = 'x'.repeat(5000);
  const { id } = await ok(request, baseURL, topic, 'post_message', { body: long });
  const listed = await ok(request, baseURL, topic, 'read_messages', { limit: 1 });
  expect(listed.messages[0]).toMatchObject({ id, truncated: true });
  expect(listed.messages[0].body.length).toBeLessThan(long.length);
  expect((await ok(request, baseURL, topic, 'get_message', { id })).body).toBe(long);
});

test('wait_for_messages honours the whole timeout; non-string method is rejected', async ({ request, baseURL }) => {
  const topic = board('timeout');
  const started = Date.now();
  const r = await ok(request, baseURL, topic, 'wait_for_messages', { timeout_seconds: 2 });
  expect(r.messages).toEqual([]);
  expect(Date.now() - started).toBeGreaterThanOrEqual(1900);

  const bad = await request.post(`${baseURL}/${topic}/mcp`, {
    headers: { 'Content-Type': 'application/json' },
    data: { jsonrpc: '2.0', id: 9, method: 5 },
  });
  expect(bad.status()).toBe(400);
  expect((await bad.json()).error.code).toBe(-32600);
});

test('board guides: get_guide tool, MCP prompts, and installable SKILL.md files', async ({ request, baseURL }) => {
  const topic = board('guides');
  const init = await rpc(request, baseURL, topic, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  expect(init.result.capabilities.prompts).toBeTruthy();
  expect(init.result.instructions).toContain('get_guide');

  const agents = await ok(request, baseURL, topic, 'get_guide', { name: 'agents' });
  expect(agents.guide).toMatch(/^# Coordinating with other agents/);
  expect(agents.guide).not.toContain('description:');
  const humans = await ok(request, baseURL, topic, 'get_guide', { name: 'humans' });
  expect(humans.guide).toContain('Should you notify?');

  const prompts = await rpc(request, baseURL, topic, 'prompts/list', {});
  expect(prompts.result.prompts.map((p) => p.name)).toEqual(['message_board', 'talk_to_humans', 'coordinate_board']);
  const lead = await ok(request, baseURL, topic, 'get_guide', { name: 'coordinator' });
  expect(lead.guide).toMatch(/^# Coordinating a Pigeon board/);
  const prompt = await rpc(request, baseURL, topic, 'prompts/get', { name: 'talk_to_humans' });
  const text = prompt.result.messages[0].content.text;
  expect(text).toContain(`Pigeon board \`${topic}\``);
  expect(text).toContain('# Talking to people through Pigeon');
  const missing = await rpc(request, baseURL, topic, 'prompts/get', { name: 'nope' });
  expect(missing.error.code).toBe(-32602);

  for (const name of ['pigeon-message-board', 'pigeon-human-communication', 'pigeon-coordinator', 'pigeon-setup']) {
    const res = await request.get(`${baseURL}/skills/${name}/SKILL.md`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('text/markdown');
    expect(await res.text()).toMatch(new RegExp(`^---\\nname: ${name}\\n`));
  }
});

test('tasks tagged human can only be ticked by a person', async ({ page, request, baseURL }) => {
  const topic = board('human');
  const { id } = await ok(request, baseURL, topic, 'create_task', {
    title: 'Approve: deploy v2', tags: ['human', 'approval'], author: 'deployer',
  });
  for (const tool of ['claim_task', 'complete_task']) {
    const r = await call(request, baseURL, topic, tool, { id, author: 'deployer' });
    expect(r.isError, tool).toBe(true);
    expect(r.content[0].text).toContain('only a person');
  }

  // A person ticks it in the web app: done, with no completed_by.
  await page.goto('/');
  await openAddTopic(page);
  await page.locator('#topic-input').fill(topic);
  await page.locator('#subscribe-btn').click();
  const card = page.locator('.message-card').filter({ has: page.locator('.msg-title', { hasText: 'Approve: deploy v2' }) });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card.locator('.msg-author')).toHaveText('deployer');
  await card.locator('.todo-checkbox').click();
  await expect.poll(async () => {
    const r = await ok(request, baseURL, topic, 'list_tasks', { status: 'done' });
    return r.tasks.map((t) => [t.id, t.completed_by ?? null]);
  }).toEqual([[id, null]]);
});

test('list_tasks filters by tag, so a worker can find work assigned to it', async ({ request, baseURL }) => {
  const topic = board('assign');
  const { id: mine } = await ok(request, baseURL, topic, 'create_task', { title: 'For w1', tags: ['for-w1'], author: 'coordinator' });
  await ok(request, baseURL, topic, 'create_task', { title: 'For w2', tags: ['for-w2'], author: 'coordinator' });
  await ok(request, baseURL, topic, 'create_task', { title: 'Pool', author: 'coordinator' });
  const assigned = await ok(request, baseURL, topic, 'list_tasks', { tag: 'for-w1' });
  expect(assigned.tasks.map((t) => t.id)).toEqual([mine]);
  expect((await ok(request, baseURL, topic, 'list_tasks', {})).tasks).toHaveLength(3);
  const bad = await call(request, baseURL, topic, 'list_tasks', { tag: 'a,b' });
  expect(bad.isError).toBe(true);
});

test('resume: a returning agent gets its cursor, its claims and the work assigned to it', async ({ request, baseURL }) => {
  const topic = board('resume');
  await ok(request, baseURL, topic, 'post_message', { body: 'w1 here', author: 'w1', tags: ['hello'] });
  const { id: assignedA } = await ok(request, baseURL, topic, 'create_task', { title: 'A', tags: ['for-w1'], author: 'coordinator' });
  const { id: pool } = await ok(request, baseURL, topic, 'create_task', { title: 'Pool', author: 'coordinator' });
  const { id: assignedC } = await ok(request, baseURL, topic, 'create_task', { title: 'C', tags: ['for-w1'], author: 'coordinator' });
  await ok(request, baseURL, topic, 'create_task', { title: 'For w2', tags: ['for-w2'], author: 'coordinator' });
  await ok(request, baseURL, topic, 'claim_task', { id: pool, author: 'w1' });
  const last = await ok(request, baseURL, topic, 'post_message', { body: 'starting on Pool', author: 'w1' });

  // The session ends; others keep posting.
  await ok(request, baseURL, topic, 'post_message', { body: 'while you were out', author: 'coordinator' });
  await ok(request, baseURL, topic, 'post_message', { body: 'w1 status?', author: 'w2' });

  const back = await ok(request, baseURL, topic, 'resume', { author: 'w1' });
  expect(back.author).toBe('w1');
  expect(back.cursor).toBe(last.seq);
  expect(back.held_tasks.map((t) => t.id)).toEqual([pool]);
  expect(back.held_tasks[0]).toMatchObject({ status: 'claimed', claimed_by: 'w1' });
  expect(back.assigned_open_tasks.map((t) => t.id)).toEqual([assignedA, assignedC]);
  expect(back.next_step).toContain('read_messages');

  const missed = await ok(request, baseURL, topic, 'read_messages', { after: back.cursor });
  expect(missed.messages.map((m) => m.body)).toEqual(['while you were out', 'w1 status?']);

  // The same filter is on list_tasks.
  const mine = await ok(request, baseURL, topic, 'list_tasks', { status: 'claimed', claimed_by: 'w1' });
  expect(mine.tasks.map((t) => t.id)).toEqual([pool]);
  expect((await ok(request, baseURL, topic, 'list_tasks', { status: 'claimed', claimed_by: 'w2' })).tasks).toEqual([]);

  // A name that never posted here is a newcomer, not a returning agent.
  const fresh = await ok(request, baseURL, topic, 'resume', { author: 'w9' });
  expect(fresh.cursor).toBeNull();
  expect(fresh.held_tasks).toEqual([]);
  expect(fresh.next_step).toContain('introduce yourself');

  const missing = await call(request, baseURL, topic, 'resume', {});
  expect(missing.isError).toBe(true);
});

test('an X-Replaces edit tells open clients which message replaced the old one', async ({ page, request, baseURL }) => {
  const topic = board('replacedby');
  await page.goto('/');
  const events = await page.evaluate(async ({ topic }) => {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/${topic}/sse`);
    const seen = [];
    ws.onmessage = (e) => seen.push(JSON.parse(e.data));
    await new Promise((resolve) => { ws.onopen = resolve; });
    window.__seen = seen;
    return true;
  }, { topic });
  expect(events).toBe(true);

  const first = await request.post(`${baseURL}/${topic}`, { data: 'v1' });
  const oldId = first.headers()['x-message-id'];
  const second = await request.post(`${baseURL}/${topic}`, { headers: { 'X-Replaces': oldId }, data: 'v2' });
  const newId = second.headers()['x-message-id'];

  await expect.poll(() => page.evaluate(() => window.__seen.find((m) => m.deleted)))
    .toEqual({ deleted: true, id: oldId, topic, replaced_by: newId });
});

test("resume: a person editing an absent agent's message doesn't move its cursor", async ({ request, baseURL }) => {
  const topic = board('resume-edit');
  const left = await ok(request, baseURL, topic, 'post_message', { body: 'signing off', author: 'w1' });
  await ok(request, baseURL, topic, 'post_message', { body: 'w1: new instructions', author: 'coordinator' });

  // The web UI's edit sends only X-Replaces, so the copy inherits `w1`.
  const edit = await request.post(`${baseURL}/${topic}`, { headers: { 'X-Replaces': left.id }, data: 'signing off (typo fixed)' });
  expect(edit.ok()).toBeTruthy();

  const back = await ok(request, baseURL, topic, 'resume', { author: 'w1' });
  expect(back.cursor).toBe(left.seq);
  const missed = await ok(request, baseURL, topic, 'read_messages', { after: back.cursor });
  expect(missed.messages.map((m) => m.body)).toEqual(['w1: new instructions', 'signing off (typo fixed)']);

  // A real new post by the agent still moves it.
  const next = await ok(request, baseURL, topic, 'post_message', { body: 'back', author: 'w1' });
  expect((await ok(request, baseURL, topic, 'resume', { author: 'w1' })).cursor).toBe(next.seq);
});

test('resume says when held or assigned tasks run past one page', async ({ request, baseURL }) => {
  test.setTimeout(120_000);
  const topic = board('resume-many');
  const ids = [];
  for (let i = 0; i < 101; i += 20) {
    const batch = await Promise.all(Array.from({ length: Math.min(20, 101 - i) }, (_, j) =>
      ok(request, baseURL, topic, 'create_task', { title: `T${i + j}`, tags: ['for-w1'], author: 'coordinator' })));
    ids.push(...batch.map((t) => t.id));
  }
  let back = await ok(request, baseURL, topic, 'resume', { author: 'w1' });
  expect(back.assigned_open_tasks).toHaveLength(100);
  expect(back.assigned_open_tasks_has_more).toBe(true);
  expect(back.held_tasks_has_more).toBe(false);
  expect(back.next_step).toContain('list_tasks(tag: "for-w1"');

  for (let i = 0; i < ids.length; i += 20) {
    await Promise.all(ids.slice(i, i + 20).map((id) => ok(request, baseURL, topic, 'claim_task', { id, author: 'w1' })));
  }
  back = await ok(request, baseURL, topic, 'resume', { author: 'w1' });
  expect(back.held_tasks).toHaveLength(100);
  expect(back.held_tasks_has_more).toBe(true);
  expect(back.assigned_open_tasks_has_more).toBe(false);
  expect(back.next_step).toContain('claimed_by: "w1"');

  // Following the hint reaches the last one.
  const after = back.held_tasks[99].seq;
  const rest = await ok(request, baseURL, topic, 'list_tasks', { status: 'claimed', claimed_by: 'w1', after });
  expect(rest.tasks).toHaveLength(1);
});

test('guides are exposed as MCP skills: skill:// resources, skills/list, skills/get', async ({ request, baseURL }) => {
  const topic = `skills-${Date.now()}`;
  const init = await rpc(request, baseURL, topic, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  expect(init.result.capabilities.resources).toBeTruthy();
  expect(init.result.capabilities.extensions['io.modelcontextprotocol/skills']).toBeTruthy();
  expect(init.result.instructions).toContain('skill://pigeon-message-board/SKILL.md');

  const names = ['pigeon-message-board', 'pigeon-human-communication', 'pigeon-coordinator', 'pigeon-setup'];
  const list = (await rpc(request, baseURL, topic, 'skills/list', {})).result;
  expect(list.resultType).toBe('complete');
  expect(list.skills.map((s) => s.frontmatter.name)).toEqual(names);

  for (const skill of list.skills) {
    const uri = `skill://${skill.frontmatter.name}/SKILL.md`;
    expect(skill.uri).toBe(uri);
    expect(skill.frontmatter.description.length).toBeGreaterThan(20);
    expect(skill.resources).toHaveLength(1);

    // resources/read returns the exact bytes the manifest's digest and size describe.
    const read = (await rpc(request, baseURL, topic, 'resources/read', { uri })).result;
    const { text, mimeType } = read.contents[0];
    expect(mimeType).toBe('text/markdown');
    expect(text.startsWith('---\nname: ' + skill.frontmatter.name + '\n')).toBe(true);
    expect(skill.resources[0].size).toBe(Buffer.byteLength(text));
    expect(skill.resources[0].digest).toBe('sha256:' + crypto.createHash('sha256').update(text).digest('hex'));

    // ...and the same bytes the plain HTTP route serves.
    const http = await request.get(`${baseURL}/skills/${skill.frontmatter.name}/SKILL.md`);
    expect(await http.text()).toBe(text);

    const got = (await rpc(request, baseURL, topic, 'skills/get', { uri })).result;
    expect(got.skill).toEqual(skill);
  }

  const resources = (await rpc(request, baseURL, topic, 'resources/list', {})).result.resources;
  expect(resources.map((r) => r.uri)).toEqual(names.map((n) => `skill://${n}/SKILL.md`));
  expect(resources[0]).toMatchObject({ name: 'pigeon-message-board', mimeType: 'text/markdown' });
  expect((await rpc(request, baseURL, topic, 'resources/templates/list', {})).result.resourceTemplates).toEqual([]);

  for (const method of ['resources/read', 'skills/get']) {
    for (const uri of ['skill://nope/SKILL.md', 'file:///etc/passwd', undefined]) {
      const bad = await rpc(request, baseURL, topic, method, { uri });
      expect(bad.error.code, `${method} ${uri}`).toBe(-32602);
    }
  }

  // Skills are public: a board key neither is needed nor changes them.
  const keyed = await rpc(request, baseURL, topic, 'skills/list', {}, { 'X-Pigeon-Key': 'a passphrase of no importance' });
  expect(keyed.result.skills).toHaveLength(4);
});
