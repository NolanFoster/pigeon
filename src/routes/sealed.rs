//! Sealed MCP: an encrypted board over plain remote MCP.
//!
//! `/:topic/mcp` is a normal MCP endpoint. When a request carries the board's
//! key, the endpoint behaves as the Pigeon bridge (bridge/pigeon-bridge.mjs)
//! does on a person's machine: it encrypts what the agent posts, decrypts what
//! it reads, and swaps author names and tags for opaque tokens, so the
//! database holds only ciphertext, task structure and tokens. This exists for
//! agents that can reach a URL but cannot run a local program (hosted chat
//! apps), and the two stay interchangeable: a bridge, this endpoint and the web
//! app can all work one board.
//!
//! The key is the board's passphrase, sent as `X-Pigeon-Key: <passphrase>` (or `Authorization: Bearer <passphrase>`)
//! or `X-Pigeon-Key: <passphrase>`. The board's share link,
//! `<origin>/#topic=…&k=…&s=…&i=…`, works too (or its `k=…&s=…&i=…` part), and
//! `?key=` is a last resort for clients that cannot set a header (URLs are
//! logged in more places than headers). The salt and iteration count in a link
//! are not secret and only matter for what this endpoint writes: every
//! envelope carries its own, so the passphrase alone opens any message.
//!
//! What this trades away: the Worker sees the key and the plaintext while it
//! handles a request. It keeps neither: the key lives in the request, and the
//! only thing cached between requests is derived key material in the isolate's
//! memory. A request with a malformed key fails; it never falls back to
//! plaintext.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::JsFuture;
use worker::*;

use crate::db;
use crate::routes::mcp::{dispatch, envelope_value, ToolResult, MAX_PBKDF2_ITERATIONS};

/// Iterations for the token key, fixed so every client derives the same one
/// (see public/crypto.js).
const TOKEN_ITERATIONS: u32 = 600_000;
/// The least a share link may ask for.
const MIN_LINK_ITERATIONS: u32 = 100_000;
/// Tags the server must read (task structure) or writes itself on the claim
/// and result notes it posts. Every other tag is a token.
const STRUCTURAL_TAGS: &[&str] = &["todo", "done", "human", "claim", "result"];
/// List views carry at most this much of each body, like plaintext boards.
const PREVIEW_BYTES: usize = 2000;
/// Envelopes written under another salt (the web app mints one per browser)
/// need their own key derivation. A request derives at most this many that
/// aren't already cached, so a board full of hostile salts can't spend a
/// request's CPU budget.
const FOREIGN_DERIVATIONS_PER_REQUEST: u32 = 3;

const SEALED_NOTE: &str = "This board is end-to-end encrypted. The server you are connected to \
encrypts everything you post and decrypts what you read with the key you connected with, and \
stores only ciphertext, task status, and opaque tokens in place of names and tags: use the tools \
normally.";

/// Tools a sealed connection offers. Any other tool could post plaintext.
const KNOWN_TOOLS: &[&str] = &[
    "post_message", "read_messages", "wait_for_messages", "get_message", "resume", "get_guide",
    "create_task", "list_tasks", "claim_task", "release_task", "complete_task",
];

// --- The key ----------------------------------------------------------------

pub struct Board {
    passphrase: String,
    salt_b64: String,
    salt: Vec<u8>,
    iter: u32,
}

/// The board key a request carries, if any. `Err` means a key was offered and
/// is unusable: the caller must refuse the request, not serve it in plaintext.
pub fn board_from_request(req: &Request, topic: &str) -> std::result::Result<Option<Board>, String> {
    let headers = req.headers();
    let mut raw = headers.get("X-Pigeon-Key").ok().flatten();
    if raw.is_none() {
        if let Some(auth) = headers.get("Authorization").ok().flatten() {
            let auth = auth.trim();
            let bearer = auth.get(..7).filter(|p| p.eq_ignore_ascii_case("bearer "));
            raw = Some(match bearer {
                Some(_) => auth[7..].to_string(),
                None => return Err("Authorization must be `Bearer <board link>`".into()),
            });
        }
    }
    if raw.is_none() {
        if let Ok(url) = req.url() {
            raw = url.query_pairs().find(|(k, _)| k == "key").map(|(_, v)| v.into_owned());
        }
    }
    raw.map(|r| parse_key(&r, topic)).transpose()
}

/// The salt used to write envelopes when the key doesn't name one: fixed per
/// topic, so every client holding the passphrase agrees, and not secret.
fn default_salt(topic: &str) -> Vec<u8> {
    Sha256::digest(format!("pigeon-salt:{topic}").as_bytes())[..16].to_vec()
}

/// Whether a key is a share link or its fields rather than a bare passphrase.
/// A passphrase that itself begins `https://`, `#`, `topic=`, `k=`, `s=` or
/// `i=` can only be given as a link.
fn is_structured(raw: &str) -> bool {
    raw.starts_with("https://")
        || raw.starts_with("http://")
        || raw.starts_with('#')
        || ["topic=", "k=", "s=", "i="].iter().any(|p| raw.starts_with(p))
}

/// Accepts the passphrase alone, the whole share link, just its `#…` fragment,
/// or the fragment's content (`topic=…&k=…&s=…&i=…`; everything but `k` may be
/// left out).
pub fn parse_key(raw: &str, topic: &str) -> std::result::Result<Board, String> {
    let raw = raw.trim();
    let bad = |what: &str| format!("the board key is not usable: {what}");
    if raw.is_empty() {
        return Err(bad("it is empty"));
    }
    if !is_structured(raw) {
        let salt = default_salt(topic);
        return Ok(Board { passphrase: raw.to_string(), salt_b64: B64.encode(&salt), salt, iter: TOKEN_ITERATIONS });
    }
    let fragment = raw.split_once('#').map_or(raw, |(_, f)| f);
    let mut fields: HashMap<String, String> = HashMap::new();
    for pair in fragment.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            fields.insert(percent_decode(k), percent_decode(v));
        }
    }
    if let Some(t) = fields.get("topic") {
        if t != topic {
            return Err(bad("it is for a different board"));
        }
    }
    let passphrase = fields.get("k").filter(|k| !k.is_empty()).ok_or_else(|| bad("no passphrase (k)"))?;
    let (salt_b64, salt) = match fields.get("s").filter(|s| !s.is_empty()) {
        Some(s) => (
            s.clone(),
            B64.decode(s.trim_end_matches('=')).map_err(|_| bad("the salt (s) is not base64url"))?,
        ),
        None => {
            let salt = default_salt(topic);
            (B64.encode(&salt), salt)
        }
    };
    let iter = match fields.get("i").filter(|i| !i.is_empty()) {
        Some(i) => i
            .parse::<u32>()
            .ok()
            .filter(|i| (MIN_LINK_ITERATIONS..=MAX_PBKDF2_ITERATIONS as u32).contains(i))
            .ok_or_else(|| bad("the iteration count (i) is out of range"))?,
        None => TOKEN_ITERATIONS,
    };
    Ok(Board { passphrase: passphrase.clone(), salt_b64, salt, iter })
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() && b[i + 1].is_ascii_hexdigit() && b[i + 2].is_ascii_hexdigit() => {
                out.push(u8::from_str_radix(&s[i + 1..i + 3], 16).unwrap_or(b'%'));
                i += 2;
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// --- Crypto -------------------------------------------------------------------
//
// Key derivation (PBKDF2, 600k rounds) runs in the runtime's WebCrypto, which
// is native; in WASM it would take seconds. Everything else is cheap.

thread_local! {
    /// Derived keys by (passphrase, salt, iterations), for this isolate.
    static DERIVED: RefCell<HashMap<String, [u8; 32]>> = RefCell::new(HashMap::new());
}
const DERIVED_CACHE_MAX: usize = 64;

fn cache_id(passphrase: &str, salt: &[u8], iter: u32) -> String {
    let mut h = Sha256::new();
    h.update((passphrase.len() as u64).to_be_bytes());
    h.update(passphrase.as_bytes());
    h.update((salt.len() as u64).to_be_bytes());
    h.update(salt);
    h.update(iter.to_be_bytes());
    format!("{:x}", h.finalize())
}

fn cached(id: &str) -> Option<[u8; 32]> {
    DERIVED.with(|c| c.borrow().get(id).copied())
}

async fn derive(passphrase: &str, salt: &[u8], iter: u32) -> std::result::Result<[u8; 32], String> {
    let id = cache_id(passphrase, salt, iter);
    if let Some(k) = cached(&id) {
        return Ok(k);
    }
    let key = pbkdf2(passphrase.as_bytes(), salt, iter).await?;
    DERIVED.with(|c| {
        let mut c = c.borrow_mut();
        if c.len() >= DERIVED_CACHE_MAX {
            c.clear();
        }
        c.insert(id, key);
    });
    Ok(key)
}

/// Cloudflare's runtime refuses PBKDF2 above this many iterations in WebCrypto
/// (a production-only limit: local workerd has none). Every Pigeon board uses
/// 600,000, so above it the derivation runs here, in Rust.
const WEBCRYPTO_MAX_PBKDF2_ITERATIONS: u32 = 100_000;

async fn pbkdf2(secret: &[u8], salt: &[u8], iter: u32) -> std::result::Result<[u8; 32], String> {
    if iter > WEBCRYPTO_MAX_PBKDF2_ITERATIONS {
        return Ok(pbkdf2_sha256(secret, salt, iter));
    }
    let fail = |what: &str, e: wasm_bindgen::JsValue| {
        console_log!("sealed MCP: {what}: {:?}", e);
        "internal error; try again".to_string()
    };
    let crypto = js_sys::Reflect::get(&js_sys::global(), &"crypto".into()).map_err(|e| fail("no crypto", e))?;
    let subtle = js_sys::Reflect::get(&crypto, &"subtle".into()).map_err(|e| fail("no subtle", e))?;
    let call = |name: &str, args: js_sys::Array| -> std::result::Result<JsFuture, String> {
        let f = js_sys::Reflect::get(&subtle, &name.into())
            .and_then(|f| f.dyn_into::<js_sys::Function>())
            .map_err(|e| fail(name, e))?;
        let p = f.apply(&subtle, &args).map_err(|e| fail(name, e))?;
        Ok(JsFuture::from(js_sys::Promise::from(p)))
    };

    let alg = js_sys::Object::new();
    js_sys::Reflect::set(&alg, &"name".into(), &"PBKDF2".into()).map_err(|e| fail("alg", e))?;
    let key = call(
        "importKey",
        js_sys::Array::of5(
            &"raw".into(),
            &js_sys::Uint8Array::from(secret).into(),
            &alg,
            &false.into(),
            &js_sys::Array::of1(&"deriveBits".into()),
        ),
    )?
    .await
    .map_err(|e| fail("importKey", e))?;

    let params = js_sys::Object::new();
    for (k, v) in [
        ("name", "PBKDF2".into()),
        ("salt", js_sys::Uint8Array::from(salt).into()),
        ("iterations", f64::from(iter).into()),
        ("hash", "SHA-256".into()),
    ] {
        js_sys::Reflect::set(&params, &k.into(), &v).map_err(|e| fail("params", e))?;
    }
    let bits = call("deriveBits", js_sys::Array::of3(&params, &key, &256.into()))?
        .await
        .map_err(|e| fail("deriveBits", e))?;
    let bytes = js_sys::Uint8Array::new(&bits).to_vec();
    bytes.try_into().map_err(|_| "internal error; try again".to_string())
}

/// PBKDF2-HMAC-SHA-256 with a 32-byte output (one block), as WebCrypto's
/// `deriveBits(…, 256)` computes it. The keyed inner and outer hash states are
/// built once, so each iteration costs two SHA-256 compressions.
fn pbkdf2_sha256(secret: &[u8], salt: &[u8], iter: u32) -> [u8; 32] {
    let mut k = [0u8; 64];
    if secret.len() > 64 {
        k[..32].copy_from_slice(&Sha256::digest(secret));
    } else {
        k[..secret.len()].copy_from_slice(secret);
    }
    let mut inner = Sha256::new();
    inner.update(k.map(|b| b ^ 0x36));
    let mut outer = Sha256::new();
    outer.update(k.map(|b| b ^ 0x5c));
    let prf = |msg: &[&[u8]]| -> [u8; 32] {
        let mut i = inner.clone();
        for part in msg {
            i.update(part);
        }
        let mut o = outer.clone();
        o.update(i.finalize());
        o.finalize().into()
    };
    let mut u = prf(&[salt, &1u32.to_be_bytes()]);
    let mut out = u;
    for _ in 1..iter {
        u = prf(&[&u]);
        for (o, x) in out.iter_mut().zip(u) {
            *o ^= x;
        }
    }
    out
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(k.map(|b| b ^ 0x36));
    inner.update(msg);
    let mut outer = Sha256::new();
    outer.update(k.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

/// `~` + the first 16 bytes of HMAC-SHA-256 as base64url: 23 characters.
fn token_for(token_key: &[u8; 32], value: &str) -> String {
    format!("~{}", B64.encode(&hmac_sha256(token_key, value.as_bytes())[..16]))
}

fn seal_with(key: &[u8; 32], fields: &Value, board: &Board) -> std::result::Result<String, String> {
    let mut iv = [0u8; 12];
    getrandom::getrandom(&mut iv).map_err(|_| "internal error; try again".to_string())?;
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "internal error; try again".to_string())?;
    let ct = cipher
        .encrypt(Nonce::from_slice(&iv), fields.to_string().as_bytes())
        .map_err(|_| "internal error; try again".to_string())?;
    Ok(json!({
        "v": 1,
        "alg": "A256GCM-PBKDF2",
        "kdf": { "salt": board.salt_b64, "iter": board.iter },
        "iv": B64.encode(iv),
        "ct": B64.encode(ct),
    })
    .to_string())
}

fn open_with(key: &[u8; 32], envelope: &Value) -> Option<Value> {
    let iv = B64.decode(envelope.get("iv")?.as_str()?.trim_end_matches('=')).ok()?;
    let ct = B64.decode(envelope.get("ct")?.as_str()?.trim_end_matches('=')).ok()?;
    if iv.len() != 12 {
        return None;
    }
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    let plain = cipher.decrypt(Nonce::from_slice(&iv), ct.as_ref()).ok()?;
    serde_json::from_slice(&plain).ok()
}

// --- Tokens in text -----------------------------------------------------------

fn token_at(b: &[u8], i: usize) -> bool {
    b[i] == b'~'
        && i + 23 <= b.len()
        && b[i + 1..i + 23].iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-' || *c == b'_')
}

fn has_token(text: &str) -> bool {
    let b = text.as_bytes();
    (0..b.len()).any(|i| token_at(b, i))
}

// --- The session --------------------------------------------------------------

struct Sealed<'a> {
    ctx: &'a RouteContext<Context>,
    topic: &'a str,
    board: Board,
    key: [u8; 32],
    token_key: [u8; 32],
    names: RefCell<HashMap<String, String>>,
    warmed: Cell<bool>,
    foreign: Cell<u32>,
}

type Fields = Map<String, Value>;

impl<'a> Sealed<'a> {
    async fn new(
        ctx: &'a RouteContext<Context>,
        topic: &'a str,
        board: Board,
    ) -> std::result::Result<Sealed<'a>, String> {
        let key = derive(&board.passphrase, &board.salt, board.iter).await?;
        let token_key =
            derive(&board.passphrase, format!("pigeon-token:{topic}").as_bytes(), TOKEN_ITERATIONS).await?;
        Ok(Sealed {
            ctx,
            topic,
            board,
            key,
            token_key,
            names: RefCell::new(HashMap::new()),
            warmed: Cell::new(false),
            foreign: Cell::new(0),
        })
    }

    /// A sealed connection locks its board to ciphertext, as the bridge's `new`
    /// does, so a client that later connects without a key can't leave
    /// plaintext on it.
    async fn secure(&self) -> std::result::Result<(), String> {
        let d1 = self.ctx.env.d1("DB").map_err(|_| "internal error; try again".to_string())?;
        let locked = db::topic_is_e2ee(&d1, self.topic).await.map_err(|_| "internal error; try again".to_string())?;
        if !locked {
            db::set_topic_e2ee(&d1, self.topic, (js_sys::Date::now() / 1000.0) as i64)
                .await
                .map_err(|_| "internal error; try again".to_string())?;
        }
        Ok(())
    }

    async fn tool(&self, name: &str, args: Value) -> ToolResult {
        dispatch(self.ctx, self.topic, name, args)
            .await
            .unwrap_or_else(|| Err(format!("unknown tool: {name}")))
    }

    // Names and tags as the server sees them.

    fn token(&self, value: &str) -> String {
        let t = token_for(&self.token_key, value);
        self.names.borrow_mut().insert(t.clone(), value.to_string());
        t
    }

    fn author(&self, name: &Value) -> ToolResult2<String> {
        match name.as_str().map(str::trim) {
            Some(n) if !n.is_empty() => Ok(self.token(n)),
            _ => Err("author must not be empty".into()),
        }
    }

    /// Task structure in the clear, everything else a token. `for-<agent>`
    /// keeps its prefix and tokenizes the name, so it equals `for-` + that
    /// agent's author token (what `resume` looks up).
    fn route_tag(&self, tag: &str) -> ToolResult2<String> {
        let t = tag.trim();
        if t.is_empty() || t.contains(',') {
            return Err(format!("invalid tag {t:?}: tags are non-empty and contain no commas"));
        }
        if STRUCTURAL_TAGS.contains(&t) {
            return Ok(t.to_string());
        }
        match t.strip_prefix("for-").filter(|n| !n.is_empty()) {
            Some(agent) => Ok(format!("for-{}", self.token(agent))),
            None => Ok(self.token(t)),
        }
    }

    fn route_tags(&self, tags: &[String]) -> ToolResult2<Vec<String>> {
        tags.iter().map(|t| self.route_tag(t)).collect()
    }

    fn seal(&self, fields: Value) -> ToolResult2<String> {
        seal_with(&self.key, &fields, &self.board)
    }

    async fn open(&self, envelope: &str) -> Option<Value> {
        let env = envelope_value(envelope)?;
        let salt_b64 = env.pointer("/kdf/salt")?.as_str()?;
        let iter = u32::try_from(env.pointer("/kdf/iter")?.as_u64()?).ok()?;
        if !(1..=MAX_PBKDF2_ITERATIONS as u32).contains(&iter) {
            return None;
        }
        let key = if salt_b64 == self.board.salt_b64 && iter == self.board.iter {
            self.key
        } else {
            let salt = B64.decode(salt_b64.trim_end_matches('=')).ok()?;
            let id = cache_id(&self.board.passphrase, &salt, iter);
            match cached(&id) {
                Some(k) => k,
                None => {
                    if self.foreign.get() >= FOREIGN_DERIVATIONS_PER_REQUEST {
                        return None;
                    }
                    self.foreign.set(self.foreign.get() + 1);
                    derive(&self.board.passphrase, &salt, iter).await.ok()?
                }
            }
        };
        open_with(&key, &env)
    }

    fn name_of(&self, token: &str) -> String {
        self.names.borrow().get(token).cloned().unwrap_or_else(|| token.to_string())
    }

    fn untokenize(&self, text: &str) -> String {
        let names = self.names.borrow();
        let b = text.as_bytes();
        let (mut out, mut last, mut i) = (String::new(), 0, 0);
        while i < b.len() {
            if token_at(b, i) {
                if let Some(n) = names.get(&text[i..i + 23]) {
                    out.push_str(&text[last..i]);
                    out.push_str(n);
                    last = i + 23;
                }
                i += 23;
            } else {
                i += 1;
            }
        }
        out.push_str(&text[last..]);
        out
    }

    fn restore_names(&self, mut out: Fields) -> Value {
        for k in ["author", "claimed_by", "completed_by"] {
            if let Some(Value::String(t)) = out.get(k) {
                let name = self.name_of(t);
                out.insert(k.into(), Value::String(name));
            }
        }
        if let Some(Value::Array(tags)) = out.get_mut("tags") {
            for t in tags.iter_mut() {
                if let Value::String(s) = t {
                    *s = self.untokenize(s);
                }
            }
        }
        Value::Object(out)
    }

    /// A message as the agent should see it: decrypted, names and tags
    /// restored, long bodies previewed like the server does for plaintext.
    async fn view(&self, m: Value, full: bool) -> Value {
        let Value::Object(mut out) = m else { return m };
        let envelope = out.remove("envelope");
        let encrypted = out.get("encrypted").and_then(Value::as_bool) == Some(true);
        let (true, Some(Value::String(envelope))) = (encrypted, envelope) else {
            return self.restore_names(out);
        };
        let Some(f) = self.open(&envelope).await else {
            out.insert("undecryptable".into(), json!(true));
            return self.restore_names(out);
        };
        out.remove("encrypted");
        if let Some(name) = f.get("author").and_then(Value::as_str).filter(|a| !a.is_empty()) {
            if let Some(t) = out.get("author").and_then(Value::as_str) {
                self.names.borrow_mut().insert(t.to_string(), name.to_string());
            }
            out.insert("author".into(), json!(name));
        }
        if let Some(title) = f.get("title").and_then(Value::as_str).filter(|t| !t.is_empty()) {
            out.insert("title".into(), json!(title));
        }
        let tags: Vec<String> = f
            .get("tags")
            .and_then(Value::as_str)
            .unwrap_or("")
            .split(',')
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .collect();
        if tags.is_empty() {
            out.remove("tags");
        } else {
            for t in &tags {
                let _ = self.route_tag(t); // learns the token for this name
            }
            out.insert("tags".into(), json!(tags));
        }
        let body = match f.get("message") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(other) => other.to_string(),
        };
        if !full && body.len() > PREVIEW_BYTES {
            let mut cut = PREVIEW_BYTES;
            while !body.is_char_boundary(cut) {
                cut -= 1;
            }
            out.insert("body".into(), json!(&body[..cut]));
            out.insert("truncated".into(), json!(true));
        } else {
            out.insert("body".into(), json!(body));
        }
        self.restore_names(out)
    }

    async fn view_all(&self, list: Option<&Value>, full: bool) -> Value {
        let mut out = Vec::new();
        for m in list.and_then(Value::as_array).into_iter().flatten() {
            out.push(self.view(m.clone(), full).await);
        }
        Value::Array(out)
    }

    /// Learn the names behind tokens from recent history, once, if a result
    /// still holds tokens this request has never seen.
    async fn warm_names(&self, value: &Value) {
        if self.warmed.get() || !has_token(&value.to_string()) {
            return;
        }
        self.warmed.set(true);
        if let Ok(page) = self.tool("read_messages", json!({ "limit": 100 })).await {
            for m in page.get("messages").and_then(Value::as_array).into_iter().flatten() {
                self.view(m.clone(), false).await;
            }
        }
    }

    async fn task_title(&self, id: &Value) -> String {
        match self.tool("get_message", json!({ "id": id })).await {
            Ok(m) => {
                let v = self.view(m, true).await;
                v.get("title").and_then(Value::as_str).filter(|t| !t.is_empty()).unwrap_or("task").to_string()
            }
            Err(_) => "task".into(),
        }
    }

    // --- tools/call ---

    async fn call(&self, name: &str, args: Value) -> ToolResult {
        self.secure().await?;
        let a: Fields = match args {
            Value::Object(a) => a,
            Value::Null => Fields::new(),
            _ => return Err("invalid arguments: expected an object".into()),
        };
        let str_arg = |k: &str| a.get(k).and_then(Value::as_str);
        match name {
            "post_message" => {
                let body = str_arg("body").filter(|b| !b.trim().is_empty()).ok_or("body must not be empty")?;
                let tags = string_list(&a, "tags")?;
                let author = str_arg("author").map(str::trim).filter(|s| !s.is_empty());
                let mut fields = json!({
                    "title": str_arg("title").unwrap_or(""),
                    "message": body,
                    "tags": tags.join(","),
                    "markdown": a.get("markdown") != Some(&json!(false)),
                });
                if let Some(n) = author {
                    fields["author"] = json!(n);
                }
                let mut out = json!({ "envelope": self.seal(fields)? });
                if let Some(v) = a.get("author") {
                    out["author"] = json!(self.author(v)?);
                }
                if !tags.is_empty() {
                    out["tags"] = json!(self.route_tags(&tags)?);
                }
                copy(&a, &mut out, &["reply_to", "priority", "notify"]);
                self.tool("post_message", out).await
            }
            "create_task" => {
                let title = str_arg("title").map(str::trim).filter(|t| !t.is_empty()).ok_or("title must not be empty")?;
                let extra: Vec<String> = string_list(&a, "tags")?
                    .into_iter()
                    .map(|t| t.trim().to_string())
                    .filter(|t| !t.is_empty() && t != "todo")
                    .collect();
                let author = str_arg("author").map(str::trim).filter(|s| !s.is_empty());
                let message = str_arg("body").filter(|b| !b.trim().is_empty()).unwrap_or(title);
                let all: Vec<&str> = std::iter::once("todo").chain(extra.iter().map(String::as_str)).collect();
                let mut fields = json!({
                    "title": title,
                    "message": message,
                    "tags": all.join(","),
                    "markdown": true,
                });
                if let Some(n) = author {
                    fields["author"] = json!(n);
                }
                let mut out = json!({ "envelope": self.seal(fields)? });
                if let Some(v) = a.get("author") {
                    out["author"] = json!(self.author(v)?);
                }
                if !extra.is_empty() {
                    out["tags"] = json!(self.route_tags(&extra)?);
                }
                copy(&a, &mut out, &["priority", "notify"]);
                self.tool("create_task", out).await
            }
            "read_messages" | "wait_for_messages" => {
                let mut args = a.clone();
                if let Some(t) = a.get("tag").and_then(Value::as_str) {
                    args.insert("tag".into(), json!(self.route_tag(t)?));
                }
                let mut page = self.tool(name, Value::Object(args)).await?;
                self.warm_names(&page).await;
                let messages = self.view_all(page.get("messages"), false).await;
                page["messages"] = messages;
                Ok(page)
            }
            "get_message" => {
                let m = self.tool("get_message", Value::Object(a)).await?;
                Ok(self.view(m, true).await)
            }
            "list_tasks" => {
                let mut args = a.clone();
                if let Some(t) = a.get("tag").and_then(Value::as_str) {
                    args.insert("tag".into(), json!(self.route_tag(t)?));
                }
                if let Some(c) = a.get("claimed_by") {
                    args.insert("claimed_by".into(), json!(self.author(c)?));
                }
                let mut r = self.tool("list_tasks", Value::Object(args)).await?;
                self.warm_names(&r).await;
                let tasks = self.view_all(r.get("tasks"), false).await;
                r["tasks"] = tasks;
                Ok(r)
            }
            "claim_task" => {
                let who = str_arg("author").unwrap_or("").trim().to_string();
                let mut args = a.clone();
                args.insert("author".into(), json!(self.author(&json!(who))?));
                let note = json!({ "message": format!("Claimed by {who}"), "tags": "claim", "markdown": false, "author": who });
                args.insert("note_envelope".into(), json!(self.seal(note)?));
                let r = self.tool("claim_task", Value::Object(args)).await?;
                Ok(match r {
                    Value::Object(o) => self.restore_names(o),
                    other => other,
                })
            }
            "release_task" => {
                let who = str_arg("author").unwrap_or("").trim().to_string();
                let reason = str_arg("reason").unwrap_or("").trim().to_string();
                let mut args = a.clone();
                args.insert("author".into(), json!(self.author(&json!(who))?));
                args.remove("reason");
                let message = if reason.is_empty() {
                    format!("Released by {who}")
                } else {
                    format!("Released by {who}: {reason}")
                };
                let note = json!({ "message": message, "tags": "claim", "markdown": false, "author": who });
                args.insert("reason_envelope".into(), json!(self.seal(note)?));
                self.tool("release_task", Value::Object(args)).await
            }
            "complete_task" => {
                let who = str_arg("author").unwrap_or("").trim().to_string();
                let mut args = a.clone();
                args.insert("author".into(), json!(self.author(&json!(who))?));
                args.remove("result");
                if let Some(result) = str_arg("result").filter(|r| !r.trim().is_empty()) {
                    let id = a.get("id").cloned().unwrap_or(Value::Null);
                    let title = format!("Done: {}", self.task_title(&id).await);
                    let note = json!({ "title": title, "message": result, "tags": "result", "markdown": true, "author": who });
                    args.insert("result_envelope".into(), json!(self.seal(note)?));
                }
                self.tool("complete_task", Value::Object(args)).await
            }
            "resume" => {
                let who = str_arg("author").unwrap_or("").trim().to_string();
                let mut r = self.tool("resume", json!({ "author": self.author(&json!(who))? })).await?;
                self.warm_names(&r).await;
                let held = self.view_all(r.get("held_tasks"), false).await;
                let assigned = self.view_all(r.get("assigned_open_tasks"), false).await;
                let next = self.untokenize(r.get("next_step").and_then(Value::as_str).unwrap_or(""));
                r["author"] = json!(who);
                r["held_tasks"] = held;
                r["assigned_open_tasks"] = assigned;
                r["next_step"] = json!(next);
                Ok(r)
            }
            "get_guide" => self.tool("get_guide", Value::Object(a)).await,
            // Includes secure_board and anything a later version adds: a tool
            // this layer doesn't know could post plaintext.
            _ => Err(format!("unknown tool: {name}")),
        }
    }
}

type ToolResult2<T> = std::result::Result<T, String>;

fn string_list(a: &Fields, key: &str) -> ToolResult2<Vec<String>> {
    match a.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|t| t.as_str().map(str::to_string).ok_or_else(|| format!("{key} must be an array of strings")))
            .collect(),
        Some(_) => Err(format!("{key} must be an array of strings")),
    }
}

fn copy(from: &Fields, to: &mut Value, keys: &[&str]) {
    for k in keys {
        if let Some(v) = from.get(*k) {
            to[*k] = v.clone();
        }
    }
}

// --- What mcp.rs calls ------------------------------------------------------------

/// `initialize` for a sealed connection: the board's instructions plus a note
/// that encryption is handled for the agent.
pub fn instructions(base: &str) -> String {
    format!("{base} {SEALED_NOTE}")
}

/// The tool list a sealed connection sees: the same tools, without the
/// `*envelope` arguments the layer fills in itself.
pub fn tool_list(definitions: Value) -> Value {
    let tools: Vec<Value> = definitions
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| t.get("name").and_then(Value::as_str).is_some_and(|n| KNOWN_TOOLS.contains(&n)))
        .map(|t| {
            let mut t = t.clone();
            let name = t.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            if let Some(props) = t.pointer_mut("/inputSchema/properties").and_then(Value::as_object_mut) {
                props.retain(|k, _| !k.ends_with("envelope"));
            }
            match name.as_str() {
                "post_message" => t["inputSchema"]["required"] = json!(["body"]),
                "create_task" => t["inputSchema"]["required"] = json!(["title"]),
                _ => {}
            }
            t
        })
        .collect();
    Value::Array(tools)
}

/// A sealed `tools/call`. Failures a client can fix come back as tool errors,
/// like the plain endpoint's.
pub async fn call_tool(
    ctx: &RouteContext<Context>,
    topic: &str,
    board: Board,
    name: &str,
    args: Value,
) -> ToolResult {
    let session = Sealed::new(ctx, topic, board).await?;
    match session.call(name, args).await {
        Ok(v) => Ok(v),
        Err(e) => {
            session.warm_names(&Value::String(e.clone())).await;
            Err(session.untokenize(&e))
        }
    }
}

/// Lock the board and report whether the key is usable, for `initialize`.
pub async fn check(ctx: &RouteContext<Context>, topic: &str, board: Board) -> std::result::Result<(), String> {
    Sealed::new(ctx, topic, board).await?.secure().await
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOPIC: &str = "board-0123456789abcdef";

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    #[test]
    fn pbkdf2_matches_published_sha256_vectors() {
        // RFC 6070's inputs with SHA-256 (as published in RFC 7914 §11 style
        // test suites and reproduced by every WebCrypto implementation).
        assert_eq!(hex(&pbkdf2_sha256(b"password", b"salt", 1)), "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b");
        assert_eq!(hex(&pbkdf2_sha256(b"password", b"salt", 2)), "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43");
        assert_eq!(hex(&pbkdf2_sha256(b"password", b"salt", 4096)), "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a");
        // A secret longer than the 64-byte block is hashed first, as HMAC does.
        let long = [b'p'; 100];
        assert_eq!(pbkdf2_sha256(&long, b"salt", 3), pbkdf2_sha256(&Sha256::digest(long), b"salt", 3));
        // A board's real cost, checked against Node's crypto.pbkdf2Sync.
        let board = pbkdf2_sha256("correct horse battery staple".as_bytes(), b"pigeon-token:agents", 600_000);
        assert_eq!(hex(&board), "0ab61b64431a8f4dea82f45f49397a3b777a6f3f0072fa6f5745ebc0f3c3d4ff");
    }

    #[test]
    fn keys_parse_from_a_link_a_fragment_or_bare_fields() {
        let frag = "topic=board-0123456789abcdef&k=pass%20phrase%2B&s=c2FsdHNhbHRzYWx0&i=600000";
        for raw in [
            format!("https://pigeon.example/#{frag}"),
            format!("#{frag}"),
            frag.to_string(),
            "  k=pass+phrase%2B&s=c2FsdHNhbHRzYWx0&i=600000 ".to_string(),
        ] {
            let b = parse_key(&raw, TOPIC).unwrap_or_else(|e| panic!("{raw}: {e}"));
            assert_eq!(b.passphrase, "pass phrase+");
            assert_eq!(b.salt, b"saltsaltsalt");
            assert_eq!(b.iter, 600_000);
        }
    }

    #[test]
    fn a_bare_passphrase_is_a_key() {
        let a = parse_key("  correct horse battery staple ", TOPIC).unwrap();
        assert_eq!(a.passphrase, "correct horse battery staple");
        assert_eq!(a.iter, 600_000);
        assert_eq!(a.salt.len(), 16);
        // The default salt depends on the topic only, so all clients agree.
        let b = parse_key("another one", TOPIC).unwrap();
        assert_eq!(a.salt, b.salt);
        assert_ne!(a.salt, parse_key("x", "board-other").unwrap().salt);
        // Passphrases are taken literally: `=`, `&`, `+` and `%` are theirs.
        assert_eq!(parse_key("a=b&c+d%20e", TOPIC).unwrap().passphrase, "a=b&c+d%20e");
        // A link that names only the passphrase works the same way.
        let c = parse_key("k=p%20q", TOPIC).unwrap();
        assert_eq!((c.passphrase.as_str(), c.iter), ("p q", 600_000));
        assert_eq!(c.salt, a.salt);
    }

    #[test]
    fn unusable_keys_are_refused() {
        assert!(parse_key("k=p&s=c2FsdA&i=600000", TOPIC).is_ok());
        for bad in [
            "",
            "   ",
            "k=p&s=c2FsdA&i=5",                   // too few iterations
            "k=p&s=c2FsdA&i=99999999",            // too many
            "k=p&s=c2FsdA&i=lots",                // not a number
            "s=c2FsdA&i=600000",                  // no passphrase
            "k=p&s=!!&i=600000",                  // salt is not base64url
            "topic=other&k=p&s=c2FsdA&i=600000",  // someone else's board
            "https://pigeon.example/#topic=board-0123456789abcdef&s=c2FsdA", // a link with no passphrase
        ] {
            assert!(parse_key(bad, TOPIC).is_err(), "{bad}");
        }
    }

    #[test]
    fn hmac_matches_the_published_test_vectors() {
        // RFC 4231, test case 2.
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        // A key longer than the block size is hashed first (RFC 4231, case 6).
        let mac = hmac_sha256(&[0xaa; 131], b"Test Using Larger Than Block-Size Key - Hash Key First");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54");
    }

    #[test]
    fn seals_open_and_only_with_the_right_key() {
        let board = Board { passphrase: "p".into(), salt_b64: "c2FsdA".into(), salt: b"salt".to_vec(), iter: 600_000 };
        let key = [7u8; 32];
        let fields = json!({ "title": "t", "message": "secret plans", "tags": "a,b", "author": "worker-alpha" });
        let env = seal_with(&key, &fields, &board).unwrap();
        assert!(!env.contains("secret plans"));
        let v = envelope_value(&env).expect("the web app's envelope shape");
        assert_eq!(v["kdf"]["iter"], 600_000);
        assert_eq!(open_with(&key, &v), Some(fields));
        assert_eq!(open_with(&[8u8; 32], &v), None);
        // Two seals of the same text differ (random IV).
        assert_ne!(env, seal_with(&key, &json!({ "title": "t", "message": "secret plans", "tags": "a,b", "author": "worker-alpha" }), &board).unwrap());
    }

    #[test]
    fn tokens_are_23_chars_and_stable_per_key_and_value() {
        let key = [3u8; 32];
        let t = token_for(&key, "worker-alpha");
        assert_eq!(t.len(), 23);
        assert!(t.starts_with('~'));
        assert!(token_at(t.as_bytes(), 0));
        assert_eq!(t, token_for(&key, "worker-alpha"));
        assert_ne!(t, token_for(&key, "worker-bravo"));
        assert_ne!(t, token_for(&[4u8; 32], "worker-alpha"));
        // Bytes match the bridge and the web app (public/crypto.js makeToken)
        // for this key: checked in tests/e2e/sealed-mcp.spec.js against a real
        // bridge process, since PBKDF2 needs the runtime's WebCrypto.
        assert!(has_token(&format!("claimed by {t}.")));
        assert!(!has_token("~short"));
    }
}
