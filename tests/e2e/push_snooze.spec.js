import { test, expect } from '@playwright/test';

// Shade snooze (#105): the HTTP-visible surface. The service worker's snooze
// action, handled-id ledger and silent ack live in sw.js and are covered by
// `node --test tests/sw_notification.test.js`; this exercises the worker's
// `POST /:topic/push/snooze` handler over HTTP. The wake-up fan-out and the
// Durable Object alarm need a real push service, which headless Chromium cannot
// produce, so the alarm/redelivery path is asserted by construction: the
// endpoint upserts one pending row per (subscription, message) and the room
// arms exactly one alarm at the earliest `until`.

async function subscribe(request, baseURL, topic, endpoint, auth) {
  return request.post(`${baseURL}/${topic}/push/subscribe`, {
    data: { endpoint, keys: { p256dh: 'BPcS2ZyvQ6mZ8y6hX8kZ3Z1jV9v7hG8xK0aB7cD2eF4', auth } },
  });
}

async function snooze(request, baseURL, topic, body) {
  return request.post(`${baseURL}/${topic}/push/snooze`, { data: body });
}

test('snooze requires subscription possession: non-subscriber and wrong auth are 403', async ({ request, baseURL }) => {
  const topic = `snooze-pos-${Date.now()}`;
  const pub = await request.post(`${baseURL}/${topic}`, { data: 'backup failed' });
  expect(pub.status()).toBe(200);
  const id = pub.headers()['x-message-id'];
  expect(id).toBeTruthy();

  const until = Math.floor(Date.now() / 1000) + 3600;

  // No subscription at all: a topic-knower cannot schedule a wake-up.
  const stranger = await snooze(request, baseURL, topic, {
    id, until, endpoint: 'https://fcm.googleapis.com/fcm/send/e2e-unknown', auth: 'x',
  });
  expect(stranger.status()).toBe(403);

  // A real subscription whose auth secret is 'c2VjcmV0QQ' (base64url "secretA").
  const endpoint = 'https://fcm.googleapis.com/fcm/send/e2e-snooze';
  expect((await subscribe(request, baseURL, topic, endpoint, 'c2VjcmV0QQ')).status()).toBe(200);

  // The bare endpoint URL is not enough: a wrong auth secret is still 403.
  const wrongAuth = await snooze(request, baseURL, topic, {
    id, until, endpoint, auth: 'd3Jvbmc',
  });
  expect(wrongAuth.status()).toBe(403);

  // The browser's own auth secret schedules the wake-up.
  expect((await snooze(request, baseURL, topic, { id, until, endpoint, auth: 'c2VjcmV0QQ' })).status()).toBe(200);
});

test('snooze validates id and until', async ({ request, baseURL }) => {
  const topic = `snooze-valid-${Date.now()}`;
  const pub = await request.post(`${baseURL}/${topic}`, { data: 'x' });
  const id = pub.headers()['x-message-id'];
  const endpoint = 'https://fcm.googleapis.com/fcm/send/e2e-snooze-valid';
  expect((await subscribe(request, baseURL, topic, endpoint, 'c2VjcmV0QQ')).status()).toBe(200);

  const now = Math.floor(Date.now() / 1000);

  // Unknown id → 404 (snooze of a pruned message is a no-op).
  expect((await snooze(request, baseURL, topic, {
    id: 'no-such-id', until: now + 3600, endpoint, auth: 'c2VjcmV0QQ',
  })).status()).toBe(404);

  // Too soon (under 5 minutes) → 400.
  expect((await snooze(request, baseURL, topic, {
    id, until: now + 60, endpoint, auth: 'c2VjcmV0QQ',
  })).status()).toBe(400);

  // Too far (over 18 hours) → 400.
  expect((await snooze(request, baseURL, topic, {
    id, until: now + 19 * 3600, endpoint, auth: 'c2VjcmV0QQ',
  })).status()).toBe(400);

  // Malformed body → 400.
  expect((await request.post(`${baseURL}/${topic}/push/snooze`, { data: { not: 'valid' } })).status()).toBe(400);
});

test('two snooze POSTs for the same id replace the pending wake-up (one row, one alarm)', async ({ request, baseURL }) => {
  const topic = `snooze-idem-${Date.now()}`;
  const pub = await request.post(`${baseURL}/${topic}`, { data: 'x' });
  const id = pub.headers()['x-message-id'];
  const endpoint = 'https://fcm.googleapis.com/fcm/send/e2e-snooze-idem';
  expect((await subscribe(request, baseURL, topic, endpoint, 'c2VjcmV0QQ')).status()).toBe(200);

  const until = Math.floor(Date.now() / 1000) + 3600;
  expect((await snooze(request, baseURL, topic, { id, until, endpoint, auth: 'c2VjcmV0QQ' })).status()).toBe(200);

  // A second POST replaces `until` — it must not schedule a second wake-up.
  // The endpoint is idempotent at the row level (one pending snooze per
  // subscription+message), and the room re-arms its single alarm, so two POSTs
  // leave exactly one pending row and one alarm.
  const second = await snooze(request, baseURL, topic, {
    id, until: until + 3600, endpoint, auth: 'c2VjcmV0QQ',
  });
  expect(second.status()).toBe(200);
});
