'use strict';

// Unit tests for the service-worker notification logic in public/sw.js.
//
// sw.js is a classic worker script (importScripts + `self`), so it can't be
// `require`d. We load it into a fresh vm context with stubbed worker globals and
// exercise the pure helpers (normalizePriority, tagFor, buildCopyAction,
// audibleDecision) and showNotificationFor/copyShadeBody through a captured
// registration.showNotification.
//
// Objects returned by the vm realm have a different Object.prototype, so we
// assert on primitive fields rather than deep-equal whole objects.
//
// Run with: node --test tests/sw_notification.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SW_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');

function loadSW(overrides = {}) {
  const calls = {
    shown: [], openWindows: [], setAudible: [],
    fetches: [], queuedEngagement: [], deletedEngagement: [],
  };
  const listeners = {};

  const sandbox = {
    importScripts: () => {},
    console: { warn() {}, log() {}, error() {} },
    TextEncoder,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    Intl,
    Date: { now: () => overrides.now ?? 1_000_000_000 },
    addEventListener: (type, handler) => { listeners[type] = handler; },
    skipWaiting: () => {},
    registration: {
      showNotification: async (title, options) => {
        calls.shown.push({ title, options });
      },
      pushManager: {
        getSubscription: async () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc' }),
      },
    },
    clients: {
      openWindow: async (url) => {
        calls.openWindows.push(url);
      },
      claim: async () => {},
    },
    location: { origin: 'https://pigeon.test' },
    caches: {
      open: async () => ({ addAll: async () => {}, put: async () => {} }),
      keys: async () => [],
      delete: async () => {},
      match: async () => null,
    },
    fetch: async (url, init) => {
      calls.fetches.push({ url, init });
      return { ok: true };
    },
    Notification: { maxActions: 2 },
    navigator: {},
    PigeonCrypto: {},
    PigeonKeystore: {
      getLastAudibleAt: async () => null,
      setLastAudibleAt: async (ms) => { calls.setAudible.push(ms); },
      getEngagementPending: async () => [],
      putEngagementPending: async (topic, id, event) => { calls.queuedEngagement.push({ topic, id, event }); },
      deleteEngagementPending: async (id) => { calls.deletedEngagement.push(id); },
      ...(overrides.keystore || {}),
    },
    ...(overrides.globals || {}),
  };
  sandbox.self = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(SW_SRC, sandbox, { filename: 'sw.js' });

  return { sandbox, calls, listeners };
}

function message(overrides = {}) {
  return {
    title: 'Backup failed',
    body: 'disk2 needs attention',
    topic: 'alerts',
    id: 'msg-1',
    click: undefined,
    image: undefined,
    priority: 3,
    ...overrides,
  };
}

test('normalizePriority maps missing/unparseable to 3 and clamps to 1–5', () => {
  const { sandbox } = loadSW();
  assert.equal(sandbox.normalizePriority(1), 1);
  assert.equal(sandbox.normalizePriority(5), 5);
  assert.equal(sandbox.normalizePriority('4'), 4);
  assert.equal(sandbox.normalizePriority(undefined), 3);
  assert.equal(sandbox.normalizePriority('garbage'), 3);
  assert.equal(sandbox.normalizePriority(9), 3);
  assert.equal(sandbox.normalizePriority(0), 3);
});

test('tagFor collapses priorities 1–4 per topic and keeps 5 unique', () => {
  const { sandbox } = loadSW();
  assert.equal(sandbox.tagFor(message({ priority: 1 }), 1), 'pigeon:alerts');
  assert.equal(sandbox.tagFor(message({ priority: 4 }), 4), 'pigeon:alerts');
  assert.equal(sandbox.tagFor(message({ priority: 5 }), 5), 'pigeon:alerts:msg-1');
  // Priority 5 without an id falls back to no tag (unique by default).
  assert.equal(sandbox.tagFor(message({ id: undefined, priority: 5 }), 5), undefined);
  // No topic falls back to the id rather than "pigeon:undefined".
  assert.equal(sandbox.tagFor(message({ topic: undefined }), 3), 'msg-1');
});

test('audibleDecision: priorities 1–3 are always silent and never update the clock', async () => {
  const { sandbox } = loadSW();
  for (const p of [1, 2, 3]) {
    const r = await sandbox.audibleDecision(p);
    assert.equal(r.silent, true);
    assert.equal(r.update, false);
  }
});

test('audibleDecision: priority 5 always tries and updates the clock', async () => {
  const { sandbox } = loadSW();
  const r = await sandbox.audibleDecision(5);
  assert.equal(r.silent, false);
  assert.equal(r.update, true);
});

test('audibleDecision: priority 4 is audible when no audible recorded yet', async () => {
  const { sandbox } = loadSW({ keystore: { getLastAudibleAt: async () => null } });
  const r = await sandbox.audibleDecision(4);
  assert.equal(r.silent, false);
  assert.equal(r.update, true);
});

test('audibleDecision: priority 4 is silent within the 60s window', async () => {
  const now = 1_000_000_000;
  const { sandbox } = loadSW({
    now,
    keystore: { getLastAudibleAt: async () => now - 20_000 },
  });
  const r = await sandbox.audibleDecision(4);
  assert.equal(r.silent, true);
  assert.equal(r.update, false);
});

test('audibleDecision: priority 4 is audible once the window has passed', async () => {
  const now = 1_000_000_000;
  const { sandbox } = loadSW({
    now,
    keystore: { getLastAudibleAt: async () => now - 60_000 },
  });
  const r = await sandbox.audibleDecision(4);
  assert.equal(r.silent, false);
  assert.equal(r.update, true);
});

test('audibleDecision: IDB unavailable fails closed (priority 4 silent, 5 audible)', async () => {
  const boom = async () => { throw new Error('IDB blocked'); };
  const { sandbox } = loadSW({ keystore: { getLastAudibleAt: boom } });
  assert.equal((await sandbox.audibleDecision(4)).silent, true);
  assert.equal((await sandbox.audibleDecision(5)).silent, false);
});

test('showNotificationFor: p3 is silent, collapsed tag, Copy action, no clock write', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message({ priority: 3 }));
  assert.equal(calls.shown.length, 1);
  const { options } = calls.shown[0];
  assert.equal(options.silent, true);
  assert.equal(options.tag, 'pigeon:alerts');
  assert.equal(options.actions.length, 1);
  assert.equal(options.actions[0].action, 'pigeon-copy');
  assert.equal(options.actions[0].title, 'Copy');
  assert.equal(calls.setAudible.length, 0);
});

test('showNotificationFor: p5 is audible, unique tag, Copy action, writes the clock', async () => {
  const now = 1_000_000_000;
  const { sandbox, calls } = loadSW({ now });
  await sandbox.showNotificationFor(message({ priority: 5 }));
  assert.equal(calls.shown.length, 1);
  const { options } = calls.shown[0];
  assert.equal(options.silent, false);
  assert.equal(options.tag, 'pigeon:alerts:msg-1');
  assert.equal(options.actions.length, 1);
  assert.equal(options.actions[0].action, 'pigeon-copy');
  assert.deepEqual(calls.setAudible, [now]);
});

test('showNotificationFor: generic encrypted placeholder omits the Copy action', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor({
    title: '🔒 alerts',
    body: 'New encrypted message',
    topic: 'alerts',
    id: 'msg-1',
    priority: 5,
    placeholder: true,
  });
  assert.equal(calls.shown[0].options.actions, undefined);
});

test('showNotificationFor: empty body omits the Copy action', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message({ body: '' }));
  assert.equal(calls.shown[0].options.actions, undefined);
});

test('showNotificationFor: Notification.maxActions === 0 omits the Copy action', async () => {
  const { sandbox, calls } = loadSW({ globals: { Notification: { maxActions: 0 } } });
  await sandbox.showNotificationFor(message());
  assert.equal(calls.shown[0].options.actions, undefined);
});

test('showNotificationFor: notification.data carries the body for copyShadeBody', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message());
  const data = calls.shown[0].options.data;
  assert.equal(data.body, 'disk2 needs attention');
  assert.equal(data.title, 'Backup failed');
  assert.equal(data.topic, 'alerts');
  assert.equal(data.id, 'msg-1');
});

test('copyShadeBody: prefers navigator.clipboard when the SW has it', async () => {
  const written = [];
  const { sandbox, calls } = loadSW({
    globals: {
      navigator: { clipboard: { writeText: async (t) => { written.push(t); } } },
    },
  });
  await sandbox.copyShadeBody({ body: 'OTP 123456', topic: 'alerts' });
  assert.deepEqual(written, ['OTP 123456']);
  assert.deepEqual(calls.openWindows, []);
});

test('copyShadeBody: falls back to a fragment consume URL and never opens for empty body', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.copyShadeBody({ body: 'OTP 123456', topic: 'my alerts' });
  assert.deepEqual(calls.openWindows, ['/?topic=my%20alerts&copy=1#c=OTP%20123456']);

  calls.openWindows.length = 0;
  await sandbox.copyShadeBody({ body: '', topic: 'alerts' });
  assert.deepEqual(calls.openWindows, []);
});

test('copyShadeBody: caps the #c= fragment at 512 UTF-8 bytes', async () => {
  const { sandbox, calls } = loadSW();
  const long = 'x'.repeat(600);
  await sandbox.copyShadeBody({ body: long, topic: 'alerts' });
  const url = calls.openWindows[0];
  const fragment = decodeURIComponent(url.split('#c=')[1]);
  assert.equal(new TextEncoder().encode(fragment).length, 512);
});

test('truncateUtf8Bytes never splits a code point', () => {
  const { sandbox } = loadSW();
  // 'é' is two bytes in UTF-8. A cut that would split it steps back.
  assert.equal(sandbox.truncateUtf8Bytes('aéé', 3), 'aé');
  assert.equal(sandbox.truncateUtf8Bytes('abc', 3), 'abc');
  assert.equal(sandbox.truncateUtf8Bytes('abc', 2), 'ab');
  assert.equal(new TextEncoder().encode(sandbox.truncateUtf8Bytes('a'.repeat(1000), 512)).length, 512);
});

// ---------------------------------------------------------------------------
// #53 activation-without-JS: showNotification({ navigate })
// ---------------------------------------------------------------------------

test('showNotificationFor: topic-only toast gets navigate /?topic=…', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message());
  assert.equal(calls.shown[0].options.navigate, '/?topic=alerts');
});

test('showNotificationFor: off-origin https: X-Click becomes navigate', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message({ click: 'https://example.com/incident/42' }));
  assert.equal(calls.shown[0].options.navigate, 'https://example.com/incident/42');
});

test('showNotificationFor: javascript: X-Click falls back to /?topic=', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message({ click: 'javascript:alert(1)' }));
  assert.equal(calls.shown[0].options.navigate, '/?topic=alerts');
});

test('showNotificationFor: same-origin X-Click opens the topic, not the path', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message({ click: 'https://pigeon.test/some/random/path' }));
  assert.equal(calls.shown[0].options.navigate, '/?topic=alerts');
});

test('showNotificationFor: off-origin http: X-Click is dropped', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message({ click: 'http://127.0.0.1:8080/x' }));
  assert.equal(calls.shown[0].options.navigate, '/?topic=alerts');
});

test('showNotificationFor: no topic omits navigate', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message({ topic: undefined }));
  assert.equal(calls.shown[0].options.navigate, undefined);
});

test('showNotificationFor: encrypted placeholder still gets navigate /?topic=…', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor({
    title: '🔒 alerts',
    body: 'New encrypted message',
    topic: 'alerts',
    id: 'msg-1',
    priority: 5,
    placeholder: true,
  });
  assert.equal(calls.shown[0].options.navigate, '/?topic=alerts');
});

test('notificationclick: pigeon-copy still runs copyShadeBody without navigate', async () => {
  const { sandbox, calls, listeners } = loadSW();
  await sandbox.showNotificationFor(message({ topic: 'alerts' }));
  const shown = calls.shown[0];

  let pending = Promise.resolve();
  const event = {
    action: 'pigeon-copy',
    notification: {
      data: shown.options.data,
      close: () => {},
    },
    waitUntil: (p) => { pending = p; },
  };

  listeners.notificationclick(event);
  await pending;

  // SW has no clipboard in this harness, so Copy falls back to the consume URL.
  assert.deepEqual(calls.openWindows, ['/?topic=alerts&copy=1#c=disk2%20needs%20attention']);
});

// ---------------------------------------------------------------------------
// #56 delivery proof: shade event time (timestamp) and language (lang)
// ---------------------------------------------------------------------------

test('showNotificationFor: created_at five hours ago sets timestamp in ms', async () => {
  const now = 1_000_000_000;
  const { sandbox, calls } = loadSW({ now });
  const created = now / 1000 - 5 * 3600; // Unix seconds, five hours ago
  await sandbox.showNotificationFor(message({ created_at: created }));
  assert.equal(calls.shown[0].options.timestamp, created * 1000);
});

test('showNotificationFor: no created_at omits timestamp', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message());
  assert.equal(calls.shown[0].options.timestamp, undefined);
});

test('showNotificationFor: out-of-range created_at (zero / far future) is dropped', async () => {
  const now = 1_000_000_000;
  const { sandbox, calls } = loadSW({ now });
  await sandbox.showNotificationFor(message({ created_at: 0 }));
  assert.equal(calls.shown[0].options.timestamp, undefined);
  await sandbox.showNotificationFor(message({ created_at: 1e13 }));
  assert.equal(calls.shown[1].options.timestamp, undefined);
});

test('showNotificationFor: lang is set only for a valid tag', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message({ language: 'en-GB' }));
  assert.equal(calls.shown[0].options.lang, 'en-GB');
});

test('showNotificationFor: invalid lang is omitted, not thrown', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message({ language: 'not a tag' }));
  assert.equal(calls.shown[0].options.lang, undefined);
});

// ---------------------------------------------------------------------------
// #58 declarative push: { web_push: 8030, notification, pigeon }
// ---------------------------------------------------------------------------

function firePush(listeners, payload) {
  let pending = Promise.resolve();
  listeners.push({
    data: { json: () => payload },
    waitUntil: (p) => { pending = p; },
  });
  return pending;
}

test('push: declarative {web_push, notification, pigeon} renders one toast with priority-5 requireInteraction', async () => {
  const { calls, listeners } = loadSW();
  await firePush(listeners, {
    web_push: 8030,
    notification: {
      title: 'disk2 backup failed',
      body: 'snapshot took 412s',
      silent: false,
      app_badge: '1',
    },
    pigeon: {
      id: 'msg-1',
      topic: 'alerts',
      message: 'snapshot took 412s',
      title: 'disk2 backup failed',
      priority: 5,
      created_at: 1_000_000,
    },
  });
  assert.equal(calls.shown.length, 1);
  const { title, options } = calls.shown[0];
  assert.equal(title, 'disk2 backup failed');
  assert.equal(options.requireInteraction, true);
  // Priority 5 keeps a unique tag, so a re-alert would be a no-op.
  assert.equal(options.renotify, undefined);
  assert.equal(options.tag, 'pigeon:alerts:msg-1');
  assert.equal(options.silent, false);
});

test('push: declarative payload with no pigeon renders one toast from notification.title', async () => {
  const { calls, listeners } = loadSW();
  await firePush(listeners, {
    web_push: 8030,
    notification: {
      title: 'Backup failed',
      body: 'disk2 needs attention',
      lang: 'en-GB',
    },
  });
  assert.equal(calls.shown.length, 1);
  assert.equal(calls.shown[0].title, 'Backup failed');
  assert.equal(calls.shown[0].options.body, 'disk2 needs attention');
  assert.equal(calls.shown[0].options.lang, 'en-GB');
});

test('showNotificationFor: priority 4 re-alerts on the collapsing per-topic tag', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message({ priority: 4 }));
  assert.equal(calls.shown[0].options.renotify, true);
  assert.equal(calls.shown[0].options.tag, 'pigeon:alerts');
  assert.equal(calls.shown[0].options.requireInteraction, undefined);
});

test('showNotificationFor: priority 5 does not re-alert (unique tag, requireInteraction)', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.showNotificationFor(message({ priority: 5 }));
  assert.equal(calls.shown[0].options.renotify, undefined);
  assert.equal(calls.shown[0].options.requireInteraction, true);
});

// ---------------------------------------------------------------------------
// #66 engagement proof: notificationclick -> opened, notificationclose -> dismissed
// ---------------------------------------------------------------------------

function fireNotificationEvent(listeners, type, data) {
  let pending = Promise.resolve();
  listeners[type]({
    action: '',
    notification: {
      data,
      close: () => {},
    },
    waitUntil: (p) => { pending = p; },
  });
  return pending;
}

test('notificationclick posts opened with id, event and endpoint', async () => {
  const { calls, listeners } = loadSW();
  const data = { topic: 'alerts', id: 'msg-1', body: 'disk2', title: 'Backup failed' };
  await fireNotificationEvent(listeners, 'notificationclick', data);

  const post = calls.fetches.find((f) => String(f.url).endsWith('/alerts/push/engagement'));
  assert.ok(post, 'engagement POST should be sent');
  assert.equal(JSON.parse(post.init.body).id, 'msg-1');
  assert.equal(JSON.parse(post.init.body).event, 'opened');
  assert.equal(JSON.parse(post.init.body).endpoint, 'https://fcm.googleapis.com/fcm/send/abc');
  // The click still opens the topic.
  assert.deepEqual(calls.openWindows, ['/?topic=alerts']);
});

test('notificationclick reports opened even when openWindow fails', async () => {
  const { sandbox, calls, listeners } = loadSW({
    globals: {
      clients: {
        openWindow: async () => { throw new Error('no window'); },
        claim: async () => {},
      },
    },
  });
  const data = { topic: 'alerts', id: 'msg-1' };
  await fireNotificationEvent(listeners, 'notificationclick', data);
  const post = calls.fetches.find((f) => String(f.url).endsWith('/alerts/push/engagement'));
  assert.ok(post, 'engagement POST should still be sent');
  assert.equal(JSON.parse(post.init.body).event, 'opened');
});

test('notificationclose posts dismissed', async () => {
  const { calls, listeners } = loadSW();
  const data = { topic: 'alerts', id: 'msg-1', body: 'disk2', title: 'Backup failed' };
  await fireNotificationEvent(listeners, 'notificationclose', data);

  const post = calls.fetches.find((f) => String(f.url).endsWith('/alerts/push/engagement'));
  assert.ok(post, 'engagement POST should be sent');
  assert.equal(JSON.parse(post.init.body).event, 'dismissed');
  assert.equal(JSON.parse(post.init.body).id, 'msg-1');
});

test('a failed engagement POST is queued and retried once on the next push', async () => {
  let fail = true;
  const pending = [];
  const { calls, listeners } = loadSW({
    globals: {
      fetch: async (url, init) => {
        calls.fetches.push({ url, init });
        if (fail) throw new Error('offline');
        return { ok: true };
      },
    },
    keystore: {
      getEngagementPending: async () => pending.slice(),
      putEngagementPending: async (topic, id, event) => { pending.push({ topic, id, event }); },
      deleteEngagementPending: async (id) => {
        const i = pending.findIndex((p) => p.id === id);
        if (i >= 0) pending.splice(i, 1);
      },
    },
  });

  const data = { topic: 'alerts', id: 'msg-1', body: 'disk2', title: 'Backup failed' };
  // First click: POST fails, so the report is queued in IndexedDB.
  await fireNotificationEvent(listeners, 'notificationclick', data);
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0], { topic: 'alerts', id: 'msg-1', event: 'opened' });
  const before = calls.fetches.filter((f) => String(f.url).endsWith('/alerts/push/engagement'));
  assert.equal(before.length, 1, 'the failed first attempt was made');

  // Next push: the pending report is retried (succeeds) and cleared.
  fail = false;
  await firePush(listeners, {
    web_push: 8030,
    notification: { title: 'x', body: 'y', silent: false, app_badge: '1' },
    pigeon: { id: 'msg-2', topic: 'alerts', message: 'y', title: 'x', priority: 3 },
  });

  const after = calls.fetches.filter((f) => String(f.url).endsWith('/alerts/push/engagement'));
  assert.equal(after.length, 2, 'exactly one retry POST');
  assert.equal(JSON.parse(after[1].init.body).id, 'msg-1');
  assert.equal(JSON.parse(after[1].init.body).event, 'opened');
  assert.equal(pending.length, 0, 'pending row cleared after the retry');
});

test('reportEngagement with no topic or id does nothing', async () => {
  const { sandbox, calls } = loadSW();
  await sandbox.reportEngagement({}, 'opened');
  assert.equal(calls.fetches.length, 0);
  assert.equal(calls.queuedEngagement.length, 0);
});

// ---------------------------------------------------------------------------
// #102 local display name: the shade never shows the topic id
// ---------------------------------------------------------------------------

test('buildPlaintext: empty message omits the body and does not use the topic id', () => {
  const { sandbox } = loadSW();
  const n = sandbox.buildPlaintext({ topic: 'capability-url-secret', id: 'msg-1', message: '', priority: 3 });
  assert.equal(n.title, 'New message');
  assert.equal(n.body, undefined);
  assert.equal(n.topic, 'capability-url-secret');
  assert.ok(!n.title.includes('capability-url-secret'));
});

test('genericEncrypted: title is New encrypted message, never the topic id', () => {
  const { sandbox } = loadSW();
  const n = sandbox.genericEncrypted({ topic: 'capability-url-secret', id: 'msg-1', priority: 5 });
  assert.equal(n.title, 'New encrypted message');
  assert.equal(n.body, 'New encrypted message');
  assert.equal(n.placeholder, true);
  assert.ok(!n.title.includes('capability-url-secret'));
  assert.ok(!String(n.body).includes('capability-url-secret'));
});

test('push: empty plaintext does not put the topic id in the title or body', async () => {
  const { calls, listeners } = loadSW();
  await firePush(listeners, { topic: 'capability-url-secret', id: 'msg-1', message: '', priority: 3 });
  assert.equal(calls.shown.length, 1);
  assert.equal(calls.shown[0].title, 'New message');
  assert.equal(calls.shown[0].options.body, undefined);
  assert.ok(!calls.shown[0].title.includes('capability-url-secret'));
});

test('push: thin encrypted placeholder does not use the topic id or the display name', async () => {
  const { calls, listeners } = loadSW({
    keystore: { getTopicDisplayName: async () => 'Backups' },
  });
  await firePush(listeners, {
    encrypted: true,
    topic: 'capability-url-secret',
    id: 'msg-1',
    priority: 5,
  });
  assert.equal(calls.shown[0].title, 'New encrypted message');
  assert.equal(calls.shown[0].options.body, 'New encrypted message');
  assert.ok(!calls.shown[0].title.includes('capability-url-secret'));
  assert.ok(!calls.shown[0].title.includes('Backups'));
});

test('push: untitled plaintext uses the device display name as the title', async () => {
  const { calls, listeners } = loadSW({
    keystore: { getTopicDisplayName: async () => '  Backups  ' },
  });
  await firePush(listeners, {
    topic: 'capability-url-secret',
    id: 'msg-9',
    message: 'disk2 needs attention',
    priority: 3,
  });
  assert.equal(calls.shown[0].title, 'Backups');
  assert.equal(calls.shown[0].options.body, 'disk2 needs attention');
  assert.ok(!calls.shown[0].title.includes('capability-url-secret'));
  assert.ok(!String(calls.shown[0].options.body).includes('capability-url-secret'));
});

test('push: a publisher title wins over the display name', async () => {
  const { calls, listeners } = loadSW({
    keystore: { getTopicDisplayName: async () => 'Backups' },
  });
  await firePush(listeners, {
    topic: 'capability-url-secret',
    id: 'msg-9',
    title: 'Disk alert',
    message: 'disk2 needs attention',
    priority: 4,
  });
  assert.equal(calls.shown[0].title, 'Disk alert');
  assert.equal(calls.shown[0].options.body, 'disk2 needs attention');
});

test('push: display name titles an empty plaintext and still omits the topic id', async () => {
  const { calls, listeners } = loadSW({
    keystore: { getTopicDisplayName: async () => 'Backups' },
  });
  await firePush(listeners, {
    topic: 'capability-url-secret',
    id: 'msg-9',
    message: '   ',
    priority: 2,
  });
  assert.equal(calls.shown[0].title, 'Backups');
  assert.equal(calls.shown[0].options.body, undefined);
});

test('push: a display name with a newline is ignored', async () => {
  const { calls, listeners } = loadSW({
    keystore: { getTopicDisplayName: async () => 'Backups\nsecret' },
  });
  await firePush(listeners, {
    topic: 'capability-url-secret',
    id: 'msg-9',
    message: '',
    priority: 3,
  });
  assert.equal(calls.shown[0].title, 'New message');
  assert.equal(calls.shown[0].options.body, undefined);
});

test('push: display name is truncated to 50 graphemes', async () => {
  const { calls, listeners } = loadSW({
    keystore: { getTopicDisplayName: async () => '🔔'.repeat(60) },
  });
  await firePush(listeners, {
    topic: 'alerts',
    id: 'msg-9',
    message: 'hi',
    priority: 3,
  });
  assert.equal(calls.shown[0].title, '🔔'.repeat(50));
  assert.equal(calls.shown[0].options.body, 'hi');
});

test('push: a display-name lookup failure does not fall back to the topic id', async () => {
  const { calls, listeners } = loadSW({
    keystore: { getTopicDisplayName: async () => { throw new Error('IDB blocked'); } },
  });
  await firePush(listeners, {
    topic: 'capability-url-secret',
    id: 'msg-9',
    message: '',
    priority: 3,
  });
  assert.equal(calls.shown[0].title, 'New message');
  assert.equal(calls.shown[0].options.body, undefined);
});

test('push: a payload displayName cannot set the shade title', async () => {
  const { calls, listeners } = loadSW();
  await firePush(listeners, {
    topic: 'alerts',
    id: 'msg-9',
    message: 'hello',
    displayName: 'Injected',
    priority: 3,
  });
  assert.notEqual(calls.shown[0].title, 'Injected');
  assert.equal(calls.shown[0].title, 'hello');
});
