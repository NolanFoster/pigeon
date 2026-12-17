import { test, expect } from '@playwright/test';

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
    'claim_task', 'complete_task', 'create_task', 'get_message', 'list_tasks',
    'post_message', 'read_messages', 'release_task', 'wait_for_messages',
  ]);

  const unknown = await rpc(request, baseURL, topic, 'resources/list', {});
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

test('editing a task in the web UI keeps its claim, author and thread', async ({ request, baseURL }) => {
  const topic = board('edit');
  const { id } = await ok(request, baseURL, topic, 'create_task', { title: 'Ship it', author: 'planner' });
  await ok(request, baseURL, topic, 'claim_task', { id, author: 'A' });
  const reply = await ok(request, baseURL, topic, 'post_message', { body: 'on it', reply_to: id });

  // Compose-box edit: DELETE the old id first, then publish the copy.
  await request.delete(`${baseURL}/${topic}/messages/${id}`);
  const res = await request.post(`${baseURL}/${topic}`, {
    headers: { 'X-Tags': 'todo', 'X-Title': 'Ship it v2', 'X-Author': 'planner', 'X-Replaces': id },
    data: 'Ship it v2',
  });
  expect(res.ok()).toBeTruthy();
  const newId = res.headers()['x-message-id'];

  const claimed = await ok(request, baseURL, topic, 'list_tasks', { status: 'claimed' });
  expect(claimed.tasks.map((t) => [t.id, t.claimed_by, t.author])).toEqual([[newId, 'A', 'planner']]);
  expect((await ok(request, baseURL, topic, 'list_tasks', {})).tasks).toEqual([]);
  const moved = await ok(request, baseURL, topic, 'get_message', { id: reply.id });
  expect(moved.reply_to).toBe(newId);
  await ok(request, baseURL, topic, 'complete_task', { id: newId, author: 'A' });

  // Markdown-checkbox edit: publish the copy first, then DELETE. Editing a
  // reply whose parent is gone drops the link rather than failing the edit.
  const { id: t2 } = await ok(request, baseURL, topic, 'create_task', { title: 'Two' });
  await ok(request, baseURL, topic, 'claim_task', { id: t2, author: 'B' });
  const res2 = await request.post(`${baseURL}/${topic}`, {
    headers: { 'X-Tags': 'todo', 'X-Replaces': t2, 'X-Reply-To': id },
    data: '- [x] Two',
  });
  expect(res2.ok()).toBeTruthy();
  await request.delete(`${baseURL}/${topic}/messages/${t2}`);
  const t2New = res2.headers()['x-message-id'];
  const all = await ok(request, baseURL, topic, 'list_tasks', { status: 'claimed' });
  expect(all.tasks.map((t) => [t.id, t.claimed_by])).toEqual([[t2New, 'B']]);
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
