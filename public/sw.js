/* global PigeonCrypto, PigeonKeystore */
importScripts('/keystore.js', '/crypto.js');

// The server fills in the build fingerprint (see build.rs), so every deploy
// ships a byte-different worker under a new cache name. The browser installs
// it on its next update check, and `activate` drops the old cache. Before
// this, the name was bumped by hand and old files outlived deploys until site
// data was cleared.
const BUILD_ID = '__PIGEON_BUILD__';
const CACHE_NAME = `pigeon-${BUILD_ID}`;
// The app's own files. They are fetched network-first so a reload always runs
// the deployed code; the cache is only the offline fallback.
const APP_FILES = ['/', '/index.html', '/style.css', '/theme.js', '/app.js', '/crypto.js', '/keystore.js', '/manifest.json'];
// The editor bundle, its stylesheets and the icons were previously missing, so
// an offline launch rendered without a compose box.
const STATIC_ASSETS = [
  '/', '/index.html', '/style.css', '/theme.js', '/app.js', '/crypto.js', '/keystore.js', '/manifest.json',
  '/badge.png', '/favicon.png', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png',
  '/icon-maskable-192.png', '/icon-maskable-512.png', '/logo.png',
  '/vendor/marked.min.js', '/vendor/purify.min.js', '/vendor/Sortable.min.js',
  '/vendor/toastui-editor-all.min.js',
  '/vendor/toastui-editor.min.css', '/vendor/toastui-editor-dark.min.css',
];

// Android 16/17 Notification Cooldown: one full-volume heads-up per origin per
// ~60 seconds (priority 5 is exempt). Web Push on Chrome Android shares the
// same attention budget as FCM, and the same rule is correct on desktop.
const AUDIBLE_WINDOW_MS = 60_000;
// Cap for the #c= copy fragment: the shade body is already short (≤120
// graphemes), but cap the bytes so a pathological body cannot bloat the URL.
const COPY_FRAGMENT_MAX_BYTES = 512;
const GENERIC_ENCRYPTED_BODY = 'New encrypted message';

self.addEventListener('install', (event) => {
  // cache: 'reload' skips the HTTP cache, so a new worker never seeds its
  // cache with a copy the browser kept from the previous deploy.
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(STATIC_ASSETS.map((url) => new Request(url, { cache: 'reload' }))))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(n => n !== CACHE_NAME).map(n => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  // Only cache GET requests for static assets
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // Navigations fall back to the cached shell when the network is unavailable,
  // so a cold offline launch shows the app instead of the browser's error page.
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(() => caches.match('/'))
    );
    return;
  }

  if (url.origin !== self.location.origin) return;

  // App files: network first (the server answers a 304 when nothing changed),
  // cache only when offline. Stale-while-revalidate here is what used to show
  // the previous version after a deploy.
  if (APP_FILES.includes(url.pathname)) {
    event.respondWith(
      fetch(event.request).then((response) => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      }).catch(() => caches.match(event.request).then((cached) => cached || Response.error()))
    );
    return;
  }

  // Pinned vendor bundles and images rarely change: serve from cache and
  // refresh in the background.
  if (STATIC_ASSETS.includes(url.pathname)) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        // Return cached version, but update in background
        const fetchPromise = fetch(event.request).then((response) => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return response;
        }).catch(() => cached);

        return cached || fetchPromise;
      })
    );
  }
});

function stripMarkdown(text) {
  if (!text) return '';
  return text
    // Remove Images
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '')
    // Remove Links [text](url)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    // Remove Headers
    .replace(/^#{1,6}\s+(.*)/gm, '$1')
    // Remove Bold/Italic
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    // Remove Strikethrough
    .replace(/~~(.*?)~~/g, '$1')
    // Replace Code Blocks with [Code]
    .replace(/```[\s\S]*?```/g, '[Code Block]')
    // Remove Inline Code
    .replace(/`([^`]+)`/g, '$1')
    // Remove Blockquotes
    .replace(/^\s*>\s+/gm, '')
    // Remove Lists
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .trim();
}

// X-Priority is 1–5. Missing or unparseable priorities are treated as the
// default 3 so a malformed push can never accidentally earn "always audible".
function normalizePriority(p) {
  const n = typeof p === 'number' ? p : Number.parseInt(p, 10);
  return (Number.isFinite(n) && n >= 1 && n <= 5) ? n : 3;
}

// Device-local name (#102). The topic id is a publish credential; it must
// never be a notification title or body. 50 graphemes is the lock-screen
// title budget already used for publisher titles.
const DISPLAY_NAME_MAX = 50;

function acceptedDisplayName(raw) {
  if (typeof raw !== 'string') return null;
  if (/[\r\n]/.test(raw)) return null;
  const name = raw.trim();
  if (!name) return null;
  return truncateChars(name, DISPLAY_NAME_MAX);
}

async function lookupDisplayName(topic) {
  if (!topic || !PigeonKeystore || typeof PigeonKeystore.getTopicDisplayName !== 'function') return null;
  try {
    return acceptedDisplayName(await PigeonKeystore.getTopicDisplayName(topic));
  } catch (err) {
    console.warn('SW display name lookup failed:', err);
    return null;
  }
}

async function buildNotification(data) {
  const displayName = data && data.topic ? await lookupDisplayName(data.topic) : null;
  // If the server flagged this as encrypted with a ciphertext envelope, try to
  // decrypt with the stored topic key. On any failure, fall back to a generic
  // notification so the user still gets a heads-up. The placeholder never
  // includes the topic id (#102).
  if (data && data.encrypted && typeof data.ct === 'string' && data.topic) {
    const envelope = PigeonCrypto.parseEnvelope(data.ct);
    const rec = await PigeonKeystore.getTopicKey(data.topic).catch(() => null);
    if (envelope && rec && rec.passphrase) {
      try {
        // Derive from the envelope's own kdf so a manual resubscribe (which
        // mints a fresh local salt) still decrypts pushes encrypted earlier.
        const key = await PigeonCrypto.deriveKey(rec.passphrase, envelope.kdf.salt, envelope.kdf.iter);
        const fields = await PigeonCrypto.decryptEnvelope(key, envelope);
        return buildPlaintext({
          title: fields.title,
          message: fields.message,
          markdown: fields.markdown,
          image: fields.image,
          click: fields.click,
          topic: data.topic,
          id: data.id,
          priority: data.priority,
          // Event time is the server's outer stamp (not secret), never a value
          // from inside `ct`; language lives in the sealed fields for E2EE.
          created_at: data.created_at,
          language: fields.language,
          displayName,
        });
      } catch (err) {
        console.warn('SW decrypt failed:', err);
      }
    }
    return genericEncrypted(data);
  }

  return buildPlaintext(Object.assign({}, data, { displayName }));
}

// Split a string into grapheme clusters (falls back to code points). Lock
// Screen truncation must never split an emoji sequence mid-cluster.
function graphemeSegments(text) {
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(seg.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

function truncateChars(text, max) {
  if (!text) return '';
  const segs = graphemeSegments(text);
  if (segs.length <= max) return text;
  return segs.slice(0, max).join('');
}

// Truncate a string to at most `max` UTF-8 bytes without splitting a code
// point. Used to cap the #c= copy fragment.
function truncateUtf8Bytes(text, max) {
  if (!text) return '';
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= max) return text;
  let out = '';
  for (const ch of Array.from(text)) {
    const candidate = out + ch;
    if (encoder.encode(candidate).length > max) break;
    out = candidate;
  }
  return out;
}

// First-line copy (delivery budget §5). The Lock Screen may rewrite the
// notification, so the fact must be in the first line. Never fall back to the
// topic id or "Pigeon" as a title or body (#23, #44, #102). A device-local
// display name may title an untitled message; a publisher title still wins.
function buildPlaintext(data) {
  const message = data.markdown ? stripMarkdown(data.message || '') : (data.message || '');
  const priority = normalizePriority(data.priority);
  const base = {
    image: data.image || undefined,
    click: data.click || undefined,
    topic: data.topic,
    id: data.id,
    priority,
    created_at: data.created_at,
    language: data.language,
  };

  if (data.title) {
    return Object.assign({}, base, {
      title: truncateChars(data.title, 50),
      body: truncateChars(message, 120),
    });
  }

  const trimmed = message.trim();
  const displayName = acceptedDisplayName(data.displayName);
  if (displayName) {
    const named = Object.assign({}, base, { title: displayName });
    if (trimmed) named.body = truncateChars(trimmed, 120);
    return named;
  }

  if (!trimmed) {
    return Object.assign({}, base, { title: 'New message' });
  }

  const nl = trimmed.search(/\r?\n/);
  const first = nl === -1 ? trimmed : trimmed.slice(0, nl);
  const rest = nl === -1 ? '' : trimmed.slice(nl).replace(/^\r?\n/, '').trimStart();

  return Object.assign({}, base, {
    title: truncateChars(first, 50),
    body: truncateChars(rest, 120),
  });
}

function genericEncrypted(data) {
  return {
    title: 'New encrypted message',
    body: GENERIC_ENCRYPTED_BODY,
    topic: data.topic,
    id: data.id,
    priority: normalizePriority(data.priority),
    placeholder: true,
    created_at: data.created_at,
  };
}

// A thin E2EE push omitted `ct` to stay inside the push-service size budget.
// The closed PWA can't decrypt from the push alone, so fetch the full envelope
// and replace the generic toast with the real copy. On any failure keep the
// generic toast — userVisibleOnly is satisfied either way.
async function tryFetchAndDecrypt(data) {
  if (!data || !data.topic || !data.id) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(
      `/${encodeURIComponent(data.topic)}/messages/${encodeURIComponent(data.id)}`,
      { credentials: 'omit', signal: controller.signal },
    );
    if (!res.ok) return null;
    const full = await res.json();
    const envelope = PigeonCrypto.parseEnvelope(full.message);
    if (!envelope) return null;
    const rec = await PigeonKeystore.getTopicKey(data.topic).catch(() => null);
    if (!rec || !rec.passphrase) return null;
    const key = await PigeonCrypto.deriveKey(rec.passphrase, envelope.kdf.salt, envelope.kdf.iter);
    const fields = await PigeonCrypto.decryptEnvelope(key, envelope);
    return buildPlaintext({
      title: fields.title,
      message: fields.message,
      markdown: fields.markdown,
      image: fields.image,
      click: fields.click,
      topic: data.topic,
      id: data.id,
      priority: data.priority,
      created_at: data.created_at,
      language: fields.language,
      displayName: await lookupDisplayName(data.topic),
    });
  } catch (err) {
    console.warn('SW thin-push upgrade failed:', err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Sentinels for the audible-budget read. `null` means "no audible yet recorded"
// (a first priority-4 may chime); the sentinel means "IDB unavailable" (fail
// closed on volume for everything below priority 5).
const IDB_UNAVAILABLE = Symbol('idb-unavailable');

async function getLastAudibleAt() {
  try {
    return await PigeonKeystore.getLastAudibleAt();
  } catch (err) {
    return IDB_UNAVAILABLE;
  }
}

async function setLastAudibleAt(ms) {
  try {
    await PigeonKeystore.setLastAudibleAt(ms);
  } catch (err) {
    console.warn('Could not persist last-audible timestamp:', err);
  }
}

// Android 16/17 cooldown budget. Returns whether this toast may make sound and
// whether it should (re)start the 60s window. Priority 5 always tries to be
// audible; priorities 1–3 are tray-only; priority 4 is audible only when
// nothing audible happened in the last minute.
async function audibleDecision(priority) {
  if (priority === 5) return { silent: false, update: true };
  if (priority <= 3) return { silent: true, update: false };

  // Priority 4.
  const last = await getLastAudibleAt();
  if (last === IDB_UNAVAILABLE) return { silent: true, update: false };
  const now = Date.now();
  if (last === null || now - last >= AUDIBLE_WINDOW_MS) {
    return { silent: false, update: true };
  }
  return { silent: true, update: false };
}

// Collapse chatter so Notification Organizer / cooldown grouping see one row
// per topic instead of N snowflake heads-ups. Priority 5 keeps a unique tag so a
// fire-alert is never overwritten by — and never overwrites — routine chatter.
// (The RFC 8030 `Topic` header the server now sends on the push request — #58 —
// owns the push-service-side collapse; this is the toast-level tag.)
function tagFor(n, priority) {
  if (priority === 5) {
    return (n.id && n.topic) ? `pigeon:${n.topic}:${n.id}` : (n.id || undefined);
  }
  return n.topic ? `pigeon:${n.topic}` : (n.id || undefined);
}

// True when `tag` is the collapsing per-topic tag (`pigeon:<topic>`), as
// opposed to priority 5's unique `pigeon:<topic>:<id>` tag.
function isCollapsingPerTopicTag(tag) {
  if (typeof tag !== 'string' || !tag.startsWith('pigeon:')) return false;
  return tag.indexOf(':', 'pigeon:'.length) === -1;
}

// A Copy action that writes the shade body to the clipboard without opening the
// PWA (ntfy iOS 1.7 made tap-to-copy the default; on a PWA, body-tap still opens
// the topic — Copy is the button). Feature-detect Notification.maxActions so
// Safari iOS (0 actions) gets no button and no throw. Never offer Copy for the
// generic encrypted placeholder or an empty body.
function buildCopyAction(n) {
  if (n.placeholder || !n.body) return null;
  if (typeof Notification === 'undefined' || typeof Notification.maxActions !== 'number') return null;
  if (Notification.maxActions < 1) return null;
  return { action: 'pigeon-copy', title: 'Copy' };
}

// Activation-without-JS contract (#53). Prefer the WHATWG `Notification.navigate`
// member so a toast carries its own URL and a body-tap opens the topic even when
// the service worker never runs. Engines that don't implement `navigate` ignore
// the key and still fire `notificationclick` (the fallback). Action buttons
// (Copy, later Mute / X-Actions) still fire `notificationclick` with
// `event.action`, so `navigate` never steals them.
function navigateFor(n) {
  if (!n || !n.topic) return null;

  const click = n.click;
  if (click) {
    let parsed = null;
    try {
      parsed = new URL(click, self.location.origin);
    } catch {
      parsed = null;
    }
    if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      if (parsed.origin !== self.location.origin) {
        // Off-origin X-Click: only https: is publisher intent (same gate as
        // #37 / #40). http: (e.g. http://127.0.0.1) is dropped here.
        if (parsed.protocol === 'https:') return parsed.href;
      } else {
        // Same-origin deep links belong to us; open the topic, never a random
        // path a publisher stuffed into X-Click.
        return `/?topic=${encodeURIComponent(n.topic)}`;
      }
    }
    // javascript:, data:, blob:, and unparseable → fall through to the topic URL.
  }

  return `/?topic=${encodeURIComponent(n.topic)}`;
}

// BCP 47-ish tag the server (and, for E2EE, the sealing client) validated.
// showNotification rejects a bad `lang` on some engines, and a thrown options
// bag fails the whole toast — so a value that fails is omitted, not thrown.
const LANGUAGE_TAG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

function validLanguageTag(lang) {
  return typeof lang === 'string' && lang.length <= 35 && LANGUAGE_TAG_RE.test(lang);
}

// `showNotification.timestamp` is Unix milliseconds; our created_at is Unix
// seconds. Return the event time in ms clamped to [now - 7d, now + 5min].
// Out-of-range stamps are dropped (undefined), not clamped — clamping a future
// or ancient stamp would still be a lie. No stamp means "delivery time", which
// is correct for a message that genuinely just happened.
function eventTimestampMs(n) {
  const created = n && n.created_at;
  if (!Number.isFinite(created)) return undefined;
  const ms = created * 1000;
  const now = Date.now();
  if (ms < now - 7 * 86400_000 || ms > now + 5 * 60_000) return undefined;
  return ms;
}

async function showNotificationFor(n) {
  const priority = normalizePriority(n.priority);
  const decision = await audibleDecision(priority);
  const tag = tagFor(n, priority);

  const options = {
    tag,
    icon: '/icon-192.png',
    badge: '/badge.png',
    image: n.image,
    silent: decision.silent,
    // notificationclick cannot read the body back from the Notifications API,
    // so carry the shade copy on the data object for the Copy action. `topic`
    // is for click routing only — it is not a rendered field (#102).
    data: { click: n.click, topic: n.topic, body: n.body, title: n.title, id: n.id },
  };
  // Omit an empty body. An empty publish used to put the topic id here.
  if (n.body) options.body = n.body;

  // A fire-alert (priority 5) must stay on screen — Chrome minimises a desktop
  // toast in seconds without requireInteraction.
  if (priority === 5) options.requireInteraction = true;

  // A priority ≥ 4 replacement re-alerts, but only for the collapsing per-topic
  // tag: renotify without a tag throws on some engines, and priority 5's unique
  // tag makes renotify a no-op anyway.
  if (priority >= 4 && isCollapsingPerTopicTag(tag)) options.renotify = true;

  // Event time on the shade (#56): a late toast shows when the event happened,
  // not when the radio woke up. Language names the voice for screen readers and
  // the OS summarizer; an invalid stored tag is omitted rather than thrown.
  const timestamp = eventTimestampMs(n);
  if (timestamp !== undefined) options.timestamp = timestamp;
  if (validLanguageTag(n.language)) options.lang = n.language;

  const copyAction = buildCopyAction(n);
  if (copyAction) options.actions = [copyAction];

  // The toast itself carries the deep link; notificationclick remains the
  // fallback for engines that ignore `navigate`.
  const navigate = navigateFor(n);
  if (navigate) options.navigate = navigate;

  await self.registration.showNotification(n.title, options);

  if (decision.update) {
    await setLastAudibleAt(Date.now());
  }
}

// A declarative push (#58) is `{ web_push: 8030, notification, pigeon }`.
// `notification` is what a declarative UA (Safari) renders without us; `pigeon`
// is what we render when our worker runs (priority, tag, Copy, audible clock).
// Render from `pigeon` when present; from `notification` when `pigeon` was the
// thing the size ladder had to drop.
function unwrapPush(data) {
  if (data && data.web_push === 8030 && data.notification && typeof data.notification === 'object') {
    if (data.pigeon && typeof data.pigeon === 'object') return data.pigeon;
    const n = data.notification;
    return {
      title: n.title,
      message: typeof n.body === 'string' ? n.body : '',
      language: n.lang,
    };
  }
  return data;
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { message: event.data ? event.data.text() : 'New notification' };
  }

  event.waitUntil((async () => {
    await flushPendingEngagement();
    const d = unwrapPush(data);
    // Thin E2EE push (encrypted but no ct): show the generic toast immediately,
    // then try to fetch + decrypt the full envelope and replace it.
    if (d && d.encrypted && typeof d.ct !== 'string' && d.topic && d.id) {
      await showNotificationFor(genericEncrypted(d));
      const real = await tryFetchAndDecrypt(d);
      if (real) await showNotificationFor(real);
      return;
    }
    await showNotificationFor(await buildNotification(d));
  })());
});

// Copy-without-open consume path (#50). The service worker has no clipboard, so
// the Copy shade action opens a same-origin URL whose fragment carries the body;
// app.js copies it on load. The body travels in the fragment — never the query —
// so it never hits access logs or Referer.
async function copyShadeBody(data) {
  const body = data && data.body;
  if (!body) return;

  // The service worker usually has no clipboard; if it does, use it directly.
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(body);
      return;
    }
  } catch (err) {
    console.warn('SW clipboard copy failed; opening consume URL:', err);
  }

  const capped = truncateUtf8Bytes(body, COPY_FRAGMENT_MAX_BYTES);
  const topic = data.topic ? encodeURIComponent(data.topic) : '';
  const url = `/?topic=${topic}&copy=1#c=${encodeURIComponent(capped)}`;
  await clients.openWindow(url);
}

// ---------------------------------------------------------------------------
// #66 engagement proof: the shade reports back whether a person acted
// ---------------------------------------------------------------------------

// POST one engagement event for a message. Returns true when the server
// accepted it. `endpoint` is the browser's own subscription endpoint — the
// server hashes it (never stores it) and dedupes one row per (message, device).
async function postEngagement(topic, id, event) {
  let endpoint = null;
  try {
    const sub = await self.registration.pushManager.getSubscription();
    endpoint = sub ? sub.endpoint : null;
  } catch (err) {
    console.warn('SW engagement: could not read subscription:', err);
  }
  if (!endpoint) return false; // no endpoint -> no dedupe; don't queue a useless row
  try {
    const res = await fetch(`/${encodeURIComponent(topic)}/push/engagement`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, event, endpoint }),
    });
    return res.ok;
  } catch (err) {
    console.warn('SW engagement POST failed:', err);
    return false;
  }
}

async function reportEngagement(data, event) {
  if (!data || !data.topic || !data.id) return;
  const ok = await postEngagement(data.topic, data.id, event);
  if (ok) {
    try { await PigeonKeystore.deleteEngagementPending(data.id); } catch (err) { /* noop */ }
  } else {
    // Retry once on the next push / notificationclick for this message.
    try { await PigeonKeystore.putEngagementPending(data.topic, data.id, event); } catch (err) {
      console.warn('SW engagement: could not queue retry:', err);
    }
  }
}

// Retry each pending engagement POST exactly once. Cleared whether it succeeds
// or fails — never retry forever, and never from a timer (a timer wakes the
// worker and spends the startup budget #52 exists to protect).
async function flushPendingEngagement() {
  let pending = [];
  try { pending = await PigeonKeystore.getEngagementPending(); } catch (err) {
    console.warn('SW engagement: could not read retry queue:', err);
    return;
  }
  for (const p of pending || []) {
    if (!p || !p.topic || !p.id) continue;
    await postEngagement(p.topic, p.id, p.event);
    try { await PigeonKeystore.deleteEngagementPending(p.id); } catch (err) { /* noop */ }
  }
}

self.addEventListener('notificationclick', (event) => {
  const data = event.notification.data || {};

  // The Copy button writes the body to the clipboard and does not open a
  // window — the whole point is to avoid a second interruption inside the
  // Android cooldown window.
  if (event.action === 'pigeon-copy') {
    event.notification.close();
    event.waitUntil(copyShadeBody(data));
    return;
  }

  event.notification.close();
  // X-Click is publisher-controlled. Some browsers historically allowed
  // non-http(s) schemes through clients.openWindow; gate it here defensively.
  const click = data.click;
  let url = '/';
  if (click) {
    try {
      const parsed = new URL(click, self.location.origin);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        url = parsed.href;
      }
    } catch {
      // Fall back to root.
    }
  } else if (data.topic) {
    // No X-Click: body-tap opens the topic (deep link), not the bare shell.
    url = `/?topic=${encodeURIComponent(data.topic)}`;
  }
  event.waitUntil((async () => {
    // Retry any earlier failed report first, then report this click.
    await flushPendingEngagement();
    try {
      await clients.openWindow(url);
    } catch (err) {
      console.warn('openWindow failed:', err);
    }
    // Report opened even if openWindow failed: the person acted; the window
    // failing is a separate bug.
    await reportEngagement(data, 'opened');
  })());
});

// notificationclose is unreliable (it does not fire for every UA, and not when
// the OS expires the toast), but when it does fire it is a genuine dismiss.
self.addEventListener('notificationclose', (event) => {
  const data = event.notification.data || {};
  event.waitUntil(reportEngagement(data, 'dismissed'));
});
