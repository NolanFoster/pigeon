// IndexedDB key store shared between page (app.js) and Service Worker (sw.js).
//
// Storing the passphrase in IDB is the same trust level as localStorage — it's
// at rest on disk, decryptable by anyone with device access. We use IDB
// (not localStorage) because Service Workers cannot read localStorage but can
// read IndexedDB.
//
// Records: { topic (key), passphrase, salt, iter, e2ee: true }

(function (root) {
  const DB_NAME = 'pigeon';
  const DB_VERSION = 5;
  const STORE_KEYS = 'topic_keys';
  const STORE_MESSAGES = 'topic_messages';
  // Origin-wide audible budget (#50): a single row recording when the last
  // non-silent notification was shown, so the service worker can honour the
  // Android 16/17 Notification Cooldown (at most one audible heads-up per
  // minute). One row, not per topic — the cooldown is per app, not per topic.
  const STORE_AUDIBLE = 'pigeon_audible';
  const AUDIBLE_KEY = 'lastAudibleAt';
  // Engagement-report retry queue (#66): a failed opened/dismissed POST is
  // retried once on the next push / notificationclick. Keyed by message id so
  // at most one pending row exists per message.
  const STORE_ENGAGEMENT = 'pigeon_engagement';
  // Handled-message ledger (#105): which message ids this device has already
  // opened, dismissed, or snoozed, so a later push for that id is closed
  // instead of re-toasted. Keyed by message id (ids are UUIDs, unique across
  // topics). Snoozed rows carry `until` (unix seconds); opened/dismissed rows
  // carry no `until` and mean "handled for good".
  const STORE_HANDLED = 'pigeon_handled';
  // A phone, not a calendar: keep at most this many pending snoozes per device.
  const MAX_HANDLED_SNOOZES = 20;
  // Snooze POST retry queue (#105): a failed /push/snooze is retried once on
  // the next push event, the way #66 queues engagement. Keyed by message id.
  const STORE_SNOOZE = 'pigeon_snooze';

  function open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_KEYS)) {
          db.createObjectStore(STORE_KEYS, { keyPath: 'topic' });
        }
        if (!db.objectStoreNames.contains(STORE_MESSAGES)) {
          db.createObjectStore(STORE_MESSAGES, { keyPath: 'topic' });
        }
        if (!db.objectStoreNames.contains(STORE_AUDIBLE)) {
          db.createObjectStore(STORE_AUDIBLE, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_ENGAGEMENT)) {
          db.createObjectStore(STORE_ENGAGEMENT, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_HANDLED)) {
          db.createObjectStore(STORE_HANDLED, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_SNOOZE)) {
          db.createObjectStore(STORE_SNOOZE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function txPromise(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async function putTopicKey(topic, record) {
    const db = await open();
    const tx = db.transaction(STORE_KEYS, 'readwrite');
    tx.objectStore(STORE_KEYS).put({ topic, ...record });
    await txPromise(tx);
    db.close();
  }

  async function getTopicKey(topic) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_KEYS, 'readonly');
      const req = tx.objectStore(STORE_KEYS).get(topic);
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  }

  async function deleteTopicKey(topic) {
    const db = await open();
    const tx = db.transaction(STORE_KEYS, 'readwrite');
    tx.objectStore(STORE_KEYS).delete(topic);
    await txPromise(tx);
    db.close();
  }

  async function putTopicMessages(topic, messages) {
    const db = await open();
    const tx = db.transaction(STORE_MESSAGES, 'readwrite');
    tx.objectStore(STORE_MESSAGES).put({ topic, messages, updatedAt: Date.now() });
    await txPromise(tx);
    db.close();
  }

  async function getTopicMessages(topic) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_MESSAGES, 'readonly');
      const req = tx.objectStore(STORE_MESSAGES).get(topic);
      req.onsuccess = () => { db.close(); resolve(req.result ? req.result.messages : null); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  }

  async function deleteTopicMessages(topic) {
    const db = await open();
    const tx = db.transaction(STORE_MESSAGES, 'readwrite');
    tx.objectStore(STORE_MESSAGES).delete(topic);
    await txPromise(tx);
    db.close();
  }

  // Audible-budget timestamp (#50). Returns the epoch-ms of the last non-silent
  // notification, or null if none has been recorded yet.
  async function getLastAudibleAt() {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_AUDIBLE, 'readonly');
      const req = tx.objectStore(STORE_AUDIBLE).get(AUDIBLE_KEY);
      req.onsuccess = () => { db.close(); resolve(req.result ? req.result.value : null); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  }

  async function setLastAudibleAt(ms) {
    const db = await open();
    const tx = db.transaction(STORE_AUDIBLE, 'readwrite');
    tx.objectStore(STORE_AUDIBLE).put({ key: AUDIBLE_KEY, value: ms });
    await txPromise(tx);
    db.close();
  }

  // Engagement-report retry queue (#66). `event` is opened|dismissed.
  async function putEngagementPending(topic, id, event) {
    const db = await open();
    const tx = db.transaction(STORE_ENGAGEMENT, 'readwrite');
    tx.objectStore(STORE_ENGAGEMENT).put({ id, topic, event, queuedAt: Date.now() });
    await txPromise(tx);
    db.close();
  }

  async function getEngagementPending() {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_ENGAGEMENT, 'readonly');
      const req = tx.objectStore(STORE_ENGAGEMENT).getAll();
      req.onsuccess = () => { db.close(); resolve(req.result || []); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  }

  async function deleteEngagementPending(id) {
    const db = await open();
    const tx = db.transaction(STORE_ENGAGEMENT, 'readwrite');
    tx.objectStore(STORE_ENGAGEMENT).delete(id);
    await txPromise(tx);
    db.close();
  }

  function getAllFrom(store) {
    return new Promise((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  // Record that this device handled a message (#105). `reason` is opened |
  // dismissed | snoozed. Snoozed rows carry `until` (unix seconds) and are
  // capped at MAX_HANDLED_SNOOZES: a 21st replaces the soonest — this is a
  // phone, not a calendar.
  async function putHandled(topic, id, reason, until) {
    const db = await open();
    const tx = db.transaction(STORE_HANDLED, 'readwrite');
    const store = tx.objectStore(STORE_HANDLED);
    if (reason === 'snoozed') {
      const all = await getAllFrom(store);
      const snoozes = all
        .filter((r) => typeof r.until === 'number')
        .sort((a, b) => a.until - b.until);
      if (snoozes.length >= MAX_HANDLED_SNOOZES) {
        store.delete(snoozes[0].id);
      }
    }
    store.put({ id, topic, reason, until, at: Date.now() });
    await txPromise(tx);
    db.close();
  }

  async function getHandled(id) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLED, 'readonly');
      const req = tx.objectStore(STORE_HANDLED).get(id);
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  }

  async function deleteHandled(id) {
    const db = await open();
    const tx = db.transaction(STORE_HANDLED, 'readwrite');
    tx.objectStore(STORE_HANDLED).delete(id);
    await txPromise(tx);
    db.close();
  }

  async function putSnoozePending(topic, id, until) {
    const db = await open();
    const tx = db.transaction(STORE_SNOOZE, 'readwrite');
    tx.objectStore(STORE_SNOOZE).put({ id, topic, until, queuedAt: Date.now() });
    await txPromise(tx);
    db.close();
  }

  async function getSnoozePending() {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_SNOOZE, 'readonly');
      const req = tx.objectStore(STORE_SNOOZE).getAll();
      req.onsuccess = () => { db.close(); resolve(req.result || []); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  }

  async function deleteSnoozePending(id) {
    const db = await open();
    const tx = db.transaction(STORE_SNOOZE, 'readwrite');
    tx.objectStore(STORE_SNOOZE).delete(id);
    await txPromise(tx);
    db.close();
  }

  root.PigeonKeystore = {
    putTopicKey, getTopicKey, deleteTopicKey,
    putTopicMessages, getTopicMessages, deleteTopicMessages,
    getLastAudibleAt, setLastAudibleAt,
    putEngagementPending, getEngagementPending, deleteEngagementPending,
    putHandled, getHandled, deleteHandled,
    putSnoozePending, getSnoozePending, deleteSnoozePending,
  };
})(typeof self !== 'undefined' ? self : window);
