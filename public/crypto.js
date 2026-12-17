// WebCrypto envelope for end-to-end encrypted topic messages.
//
// Envelope shape (JSON, base64url fields, stored verbatim in messages.message):
//   { v: 1, alg: "A256GCM-PBKDF2",
//     kdf: { salt, iter },
//     iv,
//     ct }
//
// Key derivation: PBKDF2-HMAC-SHA-256 -> 32-byte AES-GCM key.
// The server never sees the passphrase or derived key.
//
// Encrypted agent boards (bridge/pigeon-bridge.mjs) also send routing metadata
// in the clear: the task-structure tags (todo, done, human) and the tags of the
// server's claim and result notes (claim, result) as they are, and every
// other tag and author name as an opaque token, `~` + 22 base64url chars — the
// first 16 bytes of HMAC-SHA-256(tokenKey, value). tokenKey is PBKDF2 of the
// passphrase with salt "pigeon-token:<topic>", so every client holding the
// passphrase computes the same tokens. `for-<agent>` keeps its prefix:
// `for-` + token(agent). Keep this in step with the bridge.

const ENVELOPE_VERSION = 1;
const ENVELOPE_ALG = 'A256GCM-PBKDF2';
const PBKDF2_ITERATIONS = 600000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

(typeof self !== 'undefined' ? self : window).PigeonCrypto = (function () {
  function b64uEncode(buf) {
    const bytes = new Uint8Array(buf);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64uDecode(str) {
    const padding = '='.repeat((4 - (str.length % 4)) % 4);
    const base64 = (str + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const arr = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
    return arr;
  }

  function randomBytes(n) {
    const arr = new Uint8Array(n);
    crypto.getRandomValues(arr);
    return arr;
  }

  function newSalt() {
    return b64uEncode(randomBytes(SALT_BYTES));
  }

  async function deriveKey(passphrase, saltB64u, iterations) {
    const salt = b64uDecode(saltB64u);
    const baseKey = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(passphrase),
      { name: 'PBKDF2' },
      false,
      ['deriveKey'],
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  }

  async function deriveTokenKey(passphrase, topic) {
    const baseKey = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(passphrase), { name: 'PBKDF2' }, false, ['deriveKey'],
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: new TextEncoder().encode(`pigeon-token:${topic}`), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
      baseKey,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign'],
    );
  }

  async function makeToken(tokenKey, value) {
    const mac = await crypto.subtle.sign('HMAC', tokenKey, new TextEncoder().encode(value));
    return '~' + b64uEncode(new Uint8Array(mac).slice(0, 16));
  }

  // Tags the server must read (task structure) or writes itself on the claim
  // and result notes it posts for agents. Every other tag is a token.
  const STRUCTURAL_TAGS = ['todo', 'done', 'human', 'claim', 'result'];
  // Envelopes come from anyone who knows the topic: refuse KDF costs that
  // would fail or stall key derivation.
  const MAX_PBKDF2_ITERATIONS = 10000000;

  // Comma-separated tags -> the comma-separated form sent in the clear.
  async function routeTags(tokenKey, tags) {
    const list = String(tags || '').split(',').map(t => t.trim()).filter(Boolean);
    const out = [];
    for (const t of list) {
      if (STRUCTURAL_TAGS.includes(t)) out.push(t);
      else if (t.startsWith('for-') && t.length > 4) out.push('for-' + await makeToken(tokenKey, t.slice(4)));
      else out.push(await makeToken(tokenKey, t));
    }
    return out.join(',');
  }

  // fields: { title?, message, tags?, click?, image?, markdown?, language?, author? }
  // Returns the envelope JSON string (to be sent as the HTTP body).
  async function encryptFields(key, fields, saltB64u, iterations) {
    const iv = randomBytes(IV_BYTES);
    const plaintext = new TextEncoder().encode(JSON.stringify(fields));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
    return JSON.stringify({
      v: ENVELOPE_VERSION,
      alg: ENVELOPE_ALG,
      kdf: { salt: saltB64u, iter: iterations },
      iv: b64uEncode(iv),
      ct: b64uEncode(ct),
    });
  }

  // Detects whether a string looks like our envelope. Cheap parse that never throws.
  function parseEnvelope(str) {
    if (typeof str !== 'string' || str.length < 8 || str[0] !== '{') return null;
    let obj;
    try { obj = JSON.parse(str); } catch { return null; }
    if (!obj || obj.v !== ENVELOPE_VERSION || obj.alg !== ENVELOPE_ALG) return null;
    if (!obj.kdf || typeof obj.kdf.salt !== 'string') return null;
    const iter = obj.kdf.iter;
    if (!Number.isInteger(iter) || iter < 1 || iter > MAX_PBKDF2_ITERATIONS) return null;
    if (typeof obj.iv !== 'string' || typeof obj.ct !== 'string') return null;
    return obj;
  }

  // Decrypts an envelope object using a pre-derived key.
  async function decryptEnvelope(key, envelope) {
    const iv = b64uDecode(envelope.iv);
    const ct = b64uDecode(envelope.ct);
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    const text = new TextDecoder().decode(plaintext);
    return JSON.parse(text);
  }

  return {
    ENVELOPE_VERSION,
    ENVELOPE_ALG,
    PBKDF2_ITERATIONS,
    b64uEncode,
    b64uDecode,
    newSalt,
    deriveKey,
    deriveTokenKey,
    makeToken,
    routeTags,
    encryptFields,
    parseEnvelope,
    decryptEnvelope,
  };
})();
