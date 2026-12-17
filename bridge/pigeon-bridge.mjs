#!/usr/bin/env node
// Pigeon bridge: connects an agent to an end-to-end encrypted Pigeon board.
//
// It is a local MCP server (stdio) with the same tools as the board's own
// MCP endpoint. It encrypts everything the agent posts and decrypts what it
// reads, so the server — and anyone who learns the board's URL — sees only:
//   - ciphertext (titles, bodies, results, notes)
//   - task structure: which messages are tasks, and whether each is open,
//     claimed or done (the plain tags `todo`, `done`, `human`), and which are
//     the claim and result notes the server posts (`claim`, `result`)
//   - reply links, timestamps and sizes
//   - opaque tokens in place of author names and tags (`~` + 22 chars), so
//     the server can still match a claim to its holder and an assignment to
//     its agent without learning either name.
//
// The board's secret is its share link, `<origin>/#topic=…&k=…&s=…&i=…`: the
// same link the Pigeon web app makes with "Share". Keep it in a file only you
// can read and point PIGEON_BOARD_FILE at it.
//
//   node pigeon-bridge.mjs new <origin>     create a board and its key file
//   node pigeon-bridge.mjs check            verify the key file and server
//   node pigeon-bridge.mjs                  run as an MCP server (stdio)
//
// Encryption matches public/crypto.js: PBKDF2-SHA-256 (600k iterations) ->
// AES-256-GCM envelopes. Tokens are HMAC-SHA-256, truncated to 16 bytes, under
// a key derived from the passphrase and the topic name alone (PBKDF2, salt
// "pigeon-token:<topic>"), so every client holding the passphrase computes the
// same tokens whatever local salt it encrypts with.
// Requires Node 18 or later; no dependencies.

import { webcrypto } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const subtle = webcrypto.subtle;
const ENVELOPE_VERSION = 1;
const ENVELOPE_ALG = 'A256GCM-PBKDF2';
const PBKDF2_ITERATIONS = 600000;
// Envelopes come from anyone who knows the topic: refuse KDF costs that would
// fail or stall key derivation instead of deriving whatever they ask for.
const MAX_PBKDF2_ITERATIONS = 10000000;
// Tags the server must read (task structure) or writes itself on the notes it
// posts for claims and results. Every other tag is a token.
const STRUCTURAL_TAGS = new Set(['todo', 'done', 'human', 'claim', 'result']);
const TOKEN_RE = /~[A-Za-z0-9_-]{22}/g;
const HAS_TOKEN = /~[A-Za-z0-9_-]{22}/;
const PREVIEW_BYTES = 2000;
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const ENCRYPTED_NOTE =
  'This board is end-to-end encrypted. You are connected through the Pigeon bridge, which ' +
  'encrypts everything you post and decrypts what you read: use the tools normally. The server ' +
  'sees only ciphertext, task status, and opaque tokens in place of names and tags.';

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => new Uint8Array(Buffer.from(s, 'base64url'));
const log = (...a) => process.stderr.write(`pigeon-bridge: ${a.join(' ')}\n`);

// --- Board secret ----------------------------------------------------------

export function parseBoardLink(link) {
  let url;
  try {
    url = new URL(String(link).trim());
  } catch {
    throw new Error('the board link is not a URL');
  }
  const p = new URLSearchParams(url.hash.slice(1));
  const board = {
    origin: url.origin,
    topic: p.get('topic') || '',
    passphrase: p.get('k') || '',
    salt: p.get('s') || '',
    iter: Number(p.get('i')),
  };
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(board.topic)) throw new Error('the board link has no valid topic');
  if (!board.passphrase || !board.salt) throw new Error('the board link has no passphrase (k) or salt (s)');
  if (!Number.isInteger(board.iter) || board.iter < 100000) throw new Error('the board link has no valid iteration count (i)');
  return board;
}

export function boardLink(board) {
  const q = new URLSearchParams({ topic: board.topic, k: board.passphrase, s: board.salt, i: String(board.iter) });
  return `${board.origin}/#${q.toString()}`;
}

function loadBoard(env = process.env) {
  if (env.PIGEON_BOARD_FILE) {
    const file = resolve(env.PIGEON_BOARD_FILE.replace(/^~(?=$|\/)/, homedir()));
    if (process.platform !== 'win32') {
      const mode = statSync(file).mode;
      if (mode & 0o077) log(`warning: ${file} is readable by other users; run: chmod 600 ${file}`);
    }
    return parseBoardLink(readFileSync(file, 'utf8'));
  }
  if (env.PIGEON_BOARD) return parseBoardLink(env.PIGEON_BOARD);
  throw new Error('set PIGEON_BOARD_FILE to the file holding the board link (see `new`)');
}

// --- Crypto (matches public/crypto.js) ---------------------------------------

export async function deriveKey(passphrase, salt, iter) {
  const base = await subtle.importKey('raw', enc(passphrase), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: unb64u(salt), iterations: iter, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function deriveTokenKey(passphrase, topic) {
  const base = await subtle.importKey('raw', enc(passphrase), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: enc(`pigeon-token:${topic}`), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
}

export async function makeToken(tokenKey, value) {
  const mac = await subtle.sign('HMAC', tokenKey, enc(value));
  return `~${b64u(new Uint8Array(mac).slice(0, 16))}`;
}

export async function seal(key, fields, salt, iter) {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, enc(JSON.stringify(fields)));
  return JSON.stringify({ v: ENVELOPE_VERSION, alg: ENVELOPE_ALG, kdf: { salt, iter }, iv: b64u(iv), ct: b64u(ct) });
}

function parseEnvelope(str) {
  try {
    const o = JSON.parse(str);
    if (
      o && o.v === ENVELOPE_VERSION && o.alg === ENVELOPE_ALG &&
      o.kdf && typeof o.kdf.salt === 'string' &&
      Number.isInteger(o.kdf.iter) && o.kdf.iter >= 1 && o.kdf.iter <= MAX_PBKDF2_ITERATIONS &&
      typeof o.iv === 'string' && typeof o.ct === 'string'
    ) return o;
  } catch { /* not an envelope */ }
  return null;
}

// --- The bridge ---------------------------------------------------------------

export class Bridge {
  constructor(board, { fetchImpl = fetch } = {}) {
    this.board = board;
    this.fetch = fetchImpl;
    this.mcpUrl = `${board.origin}/${board.topic}/mcp`;
    this.keys = null;
    this.keyCache = new Map();
    this.names = new Map(); // token -> name, for everything seen or sent
    this.secured = null;
    this.warmed = false;
    this.rpcId = 0;
  }

  async init() {
    if (!this.keys) {
      const [key, tokenKey] = await Promise.all([
        deriveKey(this.board.passphrase, this.board.salt, this.board.iter),
        deriveTokenKey(this.board.passphrase, this.board.topic),
      ]);
      this.keys = { key, tokenKey };
      this.keyCache.set(`${this.board.salt}|${this.board.iter}`, key);
    }
    return this;
  }

  // One JSON-RPC call to the board's own MCP endpoint.
  async remote(method, params) {
    const res = await this.fetch(this.mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.rpcId, method, params }),
    });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`board server answered HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    if (body.error) throw new Error(`board server: ${body.error.message}`);
    return body.result;
  }

  async tool(name, args) {
    const r = await this.remote('tools/call', { name, arguments: args });
    if (r.isError) throw new ToolError(r.content?.[0]?.text || 'tool failed');
    return r.structuredContent;
  }

  // Lock the board to encrypted messages before anything is posted.
  async secure() {
    if (!this.secured) {
      this.secured = this.tool('secure_board', {}).catch((e) => {
        this.secured = null;
        throw new Error(`this Pigeon server can't host encrypted boards (${e.message}); update it`);
      });
    }
    return this.secured;
  }

  async token(value) {
    const t = await makeToken(this.keys.tokenKey, value);
    this.names.set(t, value);
    return t;
  }

  async author(name) {
    if (typeof name !== 'string' || !name.trim()) throw new ToolError('author must not be empty');
    return this.token(name.trim());
  }

  // Tags as the server sees them: task structure in the clear, everything else
  // as a token. `for-<agent>` keeps its prefix and tokenizes the name, so it
  // equals `for-` + that agent's author token (what `resume` looks up).
  async routeTag(tag) {
    const t = String(tag).trim();
    if (!t || t.includes(',')) throw new ToolError(`invalid tag ${JSON.stringify(t)}: tags are non-empty and contain no commas`);
    if (STRUCTURAL_TAGS.has(t)) return t;
    if (t.startsWith('for-') && t.length > 4) return `for-${await this.token(t.slice(4))}`;
    return this.token(t);
  }

  async routeTags(tags) {
    return Promise.all((tags || []).map((t) => this.routeTag(t)));
  }

  seal(fields) {
    return seal(this.keys.key, fields, this.board.salt, this.board.iter);
  }

  async open(envelope) {
    const env = parseEnvelope(envelope);
    if (!env) return null;
    const cacheKey = `${env.kdf.salt}|${env.kdf.iter}`;
    try {
      // A message whose key can't be derived is as unreadable as one that
      // fails to decrypt: it must not break the read it arrived in.
      let key = this.keyCache.get(cacheKey);
      if (!key) {
        key = await deriveKey(this.board.passphrase, env.kdf.salt, env.kdf.iter);
        this.keyCache.set(cacheKey, key);
      }
      const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64u(env.iv) }, key, unb64u(env.ct));
      return JSON.parse(dec(pt));
    } catch {
      return null;
    }
  }

  nameOf(t) {
    return typeof t === 'string' ? (this.names.get(t) ?? t) : t;
  }

  untokenize(text) {
    return String(text).replace(TOKEN_RE, (t) => this.names.get(t) ?? t);
  }

  // A message as the agent should see it: decrypted, names and tags restored,
  // long bodies previewed like the server does for plaintext.
  async view(m, full = false) {
    if (!m || typeof m !== 'object') return m;
    const out = { ...m };
    delete out.envelope;
    if (m.encrypted && m.envelope) {
      const f = await this.open(m.envelope);
      if (!f) {
        out.undecryptable = true;
        return this.restoreNames(out);
      }
      delete out.encrypted;
      if (f.author) {
        out.author = f.author;
        if (m.author) this.names.set(m.author, f.author);
      }
      if (f.title) out.title = f.title;
      const tags = String(f.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
      if (tags.length) out.tags = tags;
      else delete out.tags;
      for (const t of tags) await this.routeTag(t).catch(() => {});
      const body = f.message == null ? '' : String(f.message);
      if (!full && Buffer.byteLength(body) > PREVIEW_BYTES) {
        out.body = Buffer.from(body).subarray(0, PREVIEW_BYTES).toString('utf8').replace(/\uFFFD$/, '');
        out.truncated = true;
      } else {
        out.body = body;
      }
      return this.restoreNames(out);
    }
    return this.restoreNames(out);
  }

  restoreNames(out) {
    for (const k of ['author', 'claimed_by', 'completed_by']) {
      if (typeof out[k] === 'string') out[k] = this.nameOf(out[k]);
    }
    if (Array.isArray(out.tags)) out.tags = out.tags.map((t) => this.untokenize(t));
    return out;
  }

  // Learn the names behind tokens from recent history, once, if a result
  // still holds tokens this bridge has never seen.
  async warmNames(value) {
    if (this.warmed || !HAS_TOKEN.test(JSON.stringify(value) ?? '')) return;
    this.warmed = true;
    try {
      const page = await this.tool('read_messages', { limit: 100 });
      for (const m of page.messages || []) await this.view(m);
    } catch { /* names stay as tokens */ }
  }

  async viewAll(list, full = false) {
    const out = [];
    for (const m of list || []) out.push(await this.view(m, full));
    return out;
  }

  async taskTitle(id) {
    try {
      const m = await this.view(await this.tool('get_message', { id }), true);
      return m.title || 'task';
    } catch {
      return 'task';
    }
  }

  // --- tools/call ---

  async call(name, args = {}) {
    await this.init();
    await this.secure();
    const a = { ...args };
    switch (name) {
      case 'post_message': {
        if (typeof a.body !== 'string' || !a.body.trim()) throw new ToolError('body must not be empty');
        const tags = a.tags || [];
        const envelope = await this.seal({
          title: a.title || '', message: a.body, tags: tags.join(','),
          markdown: a.markdown !== false, author: a.author?.trim() || undefined,
        });
        const out = { envelope };
        if (a.author !== undefined) out.author = await this.author(a.author);
        if (tags.length) out.tags = await this.routeTags(tags);
        for (const k of ['reply_to', 'priority', 'notify']) if (a[k] !== undefined) out[k] = a[k];
        return this.tool('post_message', out);
      }
      case 'create_task': {
        const title = typeof a.title === 'string' ? a.title.trim() : '';
        if (!title) throw new ToolError('title must not be empty');
        const extra = (a.tags || []).map((t) => String(t).trim()).filter((t) => t && t !== 'todo');
        const envelope = await this.seal({
          title, message: a.body?.trim() ? a.body : title, tags: ['todo', ...extra].join(','),
          markdown: true, author: a.author?.trim() || undefined,
        });
        const out = { envelope };
        if (a.author !== undefined) out.author = await this.author(a.author);
        if (extra.length) out.tags = await this.routeTags(extra);
        for (const k of ['priority', 'notify']) if (a[k] !== undefined) out[k] = a[k];
        return this.tool('create_task', out);
      }
      case 'read_messages':
      case 'wait_for_messages': {
        if (a.tag !== undefined) a.tag = await this.routeTag(a.tag);
        const page = await this.tool(name, a);
        await this.warmNames(page);
        return { ...page, messages: await this.viewAll(page.messages) };
      }
      case 'get_message':
        return this.view(await this.tool('get_message', a), true);
      case 'list_tasks': {
        if (a.tag !== undefined) a.tag = await this.routeTag(a.tag);
        if (a.claimed_by !== undefined) a.claimed_by = await this.author(a.claimed_by);
        const r = await this.tool('list_tasks', a);
        await this.warmNames(r);
        return { ...r, tasks: await this.viewAll(r.tasks) };
      }
      case 'claim_task': {
        const name = String(a.author ?? '').trim();
        a.author = await this.author(name);
        a.note_envelope = await this.seal({ message: `Claimed by ${name}`, tags: 'claim', markdown: false, author: name });
        const r = await this.tool('claim_task', a);
        return this.restoreNames({ ...r });
      }
      case 'release_task': {
        const name = String(a.author ?? '').trim();
        const reason = typeof a.reason === 'string' ? a.reason.trim() : '';
        a.author = await this.author(name);
        delete a.reason;
        a.reason_envelope = await this.seal({
          message: reason ? `Released by ${name}: ${reason}` : `Released by ${name}`,
          tags: 'claim', markdown: false, author: name,
        });
        return this.tool('release_task', a);
      }
      case 'complete_task': {
        const name = String(a.author ?? '').trim();
        a.author = await this.author(name);
        const result = typeof a.result === 'string' && a.result.trim() ? a.result : null;
        delete a.result;
        if (result) {
          const title = `Done: ${await this.taskTitle(a.id)}`;
          a.result_envelope = await this.seal({ title, message: result, tags: 'result', markdown: true, author: name });
        }
        return this.tool('complete_task', a);
      }
      case 'resume': {
        const name = String(a.author ?? '').trim();
        const r = await this.tool('resume', { author: await this.author(name) });
        await this.warmNames(r);
        return {
          ...r,
          author: name,
          held_tasks: await this.viewAll(r.held_tasks),
          assigned_open_tasks: await this.viewAll(r.assigned_open_tasks),
          next_step: this.untokenize(r.next_step || ''),
        };
      }
      case 'get_guide':
        return this.tool('get_guide', a);
      case 'secure_board':
        throw new ToolError('unknown tool: secure_board');
      default:
        // A tool this bridge doesn't know could post plaintext: refuse it.
        throw new ToolError(`unknown tool: ${name}`);
    }
  }

  async toolsList() {
    const { tools } = await this.remote('tools/list', {});
    const known = new Set(['post_message', 'read_messages', 'wait_for_messages', 'get_message', 'resume',
      'get_guide', 'create_task', 'list_tasks', 'claim_task', 'release_task', 'complete_task']);
    return tools.filter((t) => known.has(t.name)).map((t) => {
      const schema = structuredClone(t.inputSchema);
      for (const k of Object.keys(schema.properties || {})) if (k.endsWith('envelope')) delete schema.properties[k];
      if (t.name === 'post_message') schema.required = ['body'];
      if (t.name === 'create_task') schema.required = ['title'];
      return { ...t, inputSchema: schema };
    });
  }

  async initialize(params = {}) {
    await this.init();
    await this.secure();
    const server = await this.remote('initialize', { ...params, clientInfo: params.clientInfo || { name: 'pigeon-bridge', version: '1' } });
    const cut = server.instructions.indexOf('This board is end-to-end encrypted.');
    const base = cut >= 0 ? server.instructions.slice(0, cut).trim() : server.instructions;
    const asked = params.protocolVersion;
    return {
      protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
      capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
      serverInfo: { name: 'pigeon-bridge', title: 'Pigeon encrypted board', version: '1' },
      instructions: `${base} ${ENCRYPTED_NOTE}`,
    };
  }

  // One JSON-RPC request from the agent -> its response (or null for a notification).
  async handle(msg) {
    if (!msg || typeof msg !== 'object' || msg.id === undefined || msg.id === null) return null;
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    try {
      switch (msg.method) {
        case 'initialize': return reply(await this.initialize(msg.params));
        case 'ping': return reply({});
        case 'tools/list': return reply({ tools: await this.toolsList() });
        case 'prompts/list': return reply(await this.remote('prompts/list', {}));
        case 'prompts/get': return reply(await this.remote('prompts/get', msg.params || {}));
        case 'tools/call': {
          const { name, arguments: args } = msg.params || {};
          try {
            const v = await this.call(name, args || {});
            return reply({ content: [{ type: 'text', text: JSON.stringify(v) }], structuredContent: v, isError: false });
          } catch (e) {
            if (!(e instanceof ToolError)) throw e;
            await this.warmNames(e.message);
            return reply({ content: [{ type: 'text', text: this.untokenize(e.message) }], isError: true });
          }
        }
        default: return fail(-32601, `method not found: ${msg.method}`);
      }
    } catch (e) {
      log(e.message);
      return fail(-32603, e.message);
    }
  }
}

class ToolError extends Error {}

// --- Commands ------------------------------------------------------------------

function serve() {
  let bridge;
  try {
    bridge = new Bridge(loadBoard());
  } catch (e) {
    log(e.message);
    process.exit(1);
  }
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`);
      return;
    }
    const out = await bridge.handle(msg);
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  });
}

async function create(origin, args) {
  if (!origin) throw new Error('usage: pigeon-bridge.mjs new <pigeon origin, e.g. https://pigeon.example.workers.dev> [--file <path>]');
  const o = new URL(origin).origin;
  const rand = (n) => webcrypto.getRandomValues(new Uint8Array(n));
  const board = {
    origin: o,
    topic: `board-${Buffer.from(rand(8)).toString('hex')}`,
    passphrase: b64u(rand(24)),
    salt: b64u(rand(16)),
    iter: PBKDF2_ITERATIONS,
  };
  const fileArg = args[args.indexOf('--file') + 1];
  const file = resolve(args.includes('--file') && fileArg ? fileArg : join(homedir(), '.config', 'pigeon', `${board.topic}.key`));
  if (existsSync(file)) throw new Error(`${file} already exists; not overwriting it`);
  const bridge = await new Bridge(board).init();
  await bridge.secure();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${boardLink(board)}\n`, { mode: 0o600, flag: 'wx' });
  if (process.platform !== 'win32') chmodSync(file, 0o600);
  const self = resolve(process.argv[1]);
  process.stdout.write([
    `Created encrypted board ${board.topic} on ${o}.`,
    `Board key (keep it secret; it is readable only by you): ${file}`,
    '',
    'Connect each agent (Claude Code):',
    `  claude mcp add pigeon -e PIGEON_BOARD_FILE=${file} -- node ${self}`,
    '',
    'To read the board in the web app, open the link stored in the key file',
    `(cat ${file}) in your browser. It contains the passphrase: share it only`,
    'with people who should read everything on the board.',
    '',
  ].join('\n'));
}

async function check() {
  const bridge = await new Bridge(loadBoard()).init();
  await bridge.initialize({});
  process.stdout.write(`OK: ${bridge.board.topic} on ${bridge.board.origin} is encrypted and reachable.\n`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  const run = cmd === 'new' ? create(rest[0], rest) : cmd === 'check' ? check() : cmd ? Promise.reject(new Error(`unknown command ${cmd}`)) : null;
  if (run) {
    run.catch((e) => {
      log(e.message);
      process.exit(1);
    });
  } else {
    serve();
  }
}
