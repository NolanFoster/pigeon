import { test, expect } from '@playwright/test';

// Engagement proof (#66): the HTTP-visible surface. The service worker's
// notificationclick/notificationclose reporting lives in sw.js and is covered
// by node --test unit tests; this exercises the worker's POST/GET handlers over
// HTTP. The declarative-path case (pending == attempted when a receipt exists)
// needs a real push fan-out, which headless Chromium cannot produce, so the
// "attempted omitted without a receipt" branch is what is asserted here.

async function report(request, baseURL, topic, id, event, endpoint) {
  return request.post(`${baseURL}/${topic}/push/engagement`, {
    data: { id, event, endpoint },
  });
}

test('engagement POST + GET round-trip (aggregate, opened wins, no leak)', async ({ request, baseURL }) => {
  const topic = `engage-${Date.now()}`;
  const pub = await request.post(`${baseURL}/${topic}`, { data: 'disk needs attention' });
  expect(pub.status()).toBe(200);
  const id = pub.headers()['x-message-id'];
  expect(id).toBeTruthy();

  const epA = 'https://fcm.googleapis.com/fcm/send/engage-a';
  const epB = 'https://fcm.googleapis.com/fcm/send/engage-b';
  const epC = 'https://fcm.googleapis.com/fcm/send/engage-c';

  // Same endpoint, opened then dismissed: one row, opened wins.
  expect((await report(request, baseURL, topic, id, 'opened', epA)).status()).toBe(200);
  expect((await report(request, baseURL, topic, id, 'dismissed', epA)).status()).toBe(200);
  expect((await report(request, baseURL, topic, id, 'opened', epB)).status()).toBe(200);
  expect((await report(request, baseURL, topic, id, 'dismissed', epC)).status()).toBe(200);

  const since = Math.floor(Date.now() / 1000) - 60;
  const got = await request.get(`${baseURL}/${topic}/push/engagement?since=${since}&id=${id}`);
  expect(got.status()).toBe(200);
  const text = await got.text();
  const body = JSON.parse(text);

  expect(body.messages.length).toBe(1);
  const m = body.messages[0];
  expect(m.id).toBe(id);
  expect(m.opened).toBe(2);
  expect(m.dismissed).toBe(1);
  // No subscribers -> no accepted delivery receipt -> attempted/pending absent.
  expect(m.attempted).toBeUndefined();
  expect(m.pending).toBeUndefined();

  // Aggregate only: the endpoint is a capability credential.
  expect(text).not.toContain('endpoint');
  expect(text).not.toContain('fcm.googleapis.com');
  expect(text).not.toContain('push.apple.com');
});

test('engagement POST rejects bad event / endpoint / unknown id', async ({ request, baseURL }) => {
  const topic = `engage-bad-${Date.now()}`;
  const pub = await request.post(`${baseURL}/${topic}`, { data: 'x' });
  const id = pub.headers()['x-message-id'];

  const badEvent = await request.post(`${baseURL}/${topic}/push/engagement`, {
    data: { id, event: 'ignored', endpoint: 'https://fcm.googleapis.com/fcm/send/x' },
  });
  expect(badEvent.status()).toBe(400);

  const badEndpoint = await request.post(`${baseURL}/${topic}/push/engagement`, {
    data: { id, event: 'opened', endpoint: '' },
  });
  expect(badEndpoint.status()).toBe(400);

  const unknown = await request.post(`${baseURL}/${topic}/push/engagement`, {
    data: { id: 'no-such-id', event: 'opened', endpoint: 'https://fcm.googleapis.com/fcm/send/x' },
  });
  expect(unknown.status()).toBe(404);
});

test('engagement GET requires a since within the last 24 hours', async ({ request, baseURL }) => {
  const topic = `engage-since-${Date.now()}`;

  const noSince = await request.get(`${baseURL}/${topic}/push/engagement`);
  expect(noSince.status()).toBe(400);

  const tooOld = await request.get(`${baseURL}/${topic}/push/engagement?since=1`);
  expect(tooOld.status()).toBe(400);
});
