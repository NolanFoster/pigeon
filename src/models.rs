use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use worker::{Error, Result, Url};

pub fn validate_topic(topic: &str) -> Result<()> {
    if topic.is_empty() || topic.len() > 64 {
        return Err(Error::RustError("topic must be 1-64 chars".into()));
    }
    if !topic.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(Error::RustError("invalid topic characters".into()));
    }
    Ok(())
}

/// Validate the optional `X-Language` header: a single BCP 47 tag, at most 35
/// characters, matching `^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$`. A publisher who
/// set it meant it, so anything else is rejected (400) rather than dropped.
pub fn valid_language_tag(tag: &str) -> bool {
    if tag.is_empty() || tag.len() > 35 {
        return false;
    }
    let mut parts = tag.split('-');
    let primary = parts.next().unwrap_or("");
    if !(2..=3).contains(&primary.len()) || !primary.chars().all(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    for sub in parts {
        if sub.is_empty() || sub.len() > 8 || !sub.chars().all(|c| c.is_ascii_alphanumeric()) {
            return false;
        }
    }
    true
}

/// `X-Author` / MCP `author`: a display label of at most 64 bytes with no
/// control characters (it is rendered on every card and must not smuggle a
/// newline into a log line or a forged header-looking prefix into a body).
pub const AUTHOR_MAX_BYTES: usize = 64;

pub fn valid_author(author: &str) -> bool {
    let trimmed = author.trim();
    !trimmed.is_empty()
        && author.len() <= AUTHOR_MAX_BYTES
        && !author.chars().any(|c| c.is_control())
}

/// Canonical stored form of a tag list: each tag trimmed, empties dropped,
/// joined with a bare comma. The web UI splits on commas and trims, so it
/// renders the same tags; SQL tag matching (`',' || tags || ','`) relies on it.
pub fn normalize_tags(tags: &str) -> Option<String> {
    let list: Vec<&str> = tags.split(',').map(str::trim).filter(|t| !t.is_empty()).collect();
    (!list.is_empty()).then(|| list.join(","))
}

/// A message id as Pigeon issues them (a UUID), or anything shaped closely
/// enough to be one: 1-64 ASCII alphanumerics and dashes. Used to validate
/// `reply_to` before it is bound into a query.
pub fn valid_message_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Hosts whose suffixes we trust to be real Web Push services. Anything else
/// would let `/topic/push/subscribe` turn the worker into a generic HTTP-POST
/// amplifier (an attacker registers an arbitrary URL, then every published
/// message triggers a signed POST to it).
const PUSH_HOST_SUFFIXES: &[&str] = &[
    "fcm.googleapis.com",
    "android.googleapis.com",
    // Chrome issues endpoints on this FCM host to some Android installs
    // (Chromium's kPushMessagingStagingGcmEndpoint); seen in production.
    "jmt17.google.com",
    ".push.services.mozilla.com",
    "updates.push.services.mozilla.com",
    ".notify.windows.com",
    ".push.apple.com",
    "web.push.apple.com",
    "api.push.apple.com",
];

pub fn validate_push_endpoint(endpoint: &str) -> Result<()> {
    if endpoint.is_empty() || endpoint.len() > 512 {
        return Err(Error::RustError("push endpoint must be 1-512 chars".into()));
    }
    let url = Url::parse(endpoint)
        .map_err(|_| Error::RustError("push endpoint is not a valid URL".into()))?;
    if url.scheme() != "https" {
        return Err(Error::RustError("push endpoint must be https".into()));
    }
    // The stored row is the URL we will POST (#70). Anything that would make
    // the fan-out touch a host the subscribe-time check did not see is rejected
    // here: userinfo, an explicit non-443 port, and an IP-literal host (push
    // services are named hosts, never bare addresses).
    if !url.username().is_empty() || url.password().is_some() {
        return Err(Error::RustError(
            "push endpoint must not contain userinfo".into(),
        ));
    }
    if let Some(port) = url.port() {
        if port != 443 {
            return Err(Error::RustError(
                "push endpoint port must be 443".into(),
            ));
        }
    }
    let host = match url.host_str() {
        Some(h) => h.to_ascii_lowercase(),
        None => return Err(Error::RustError("push endpoint has no host".into())),
    };
    if host.parse::<std::net::IpAddr>().is_ok() {
        return Err(Error::RustError(
            "push endpoint host must be a name, not an address".into(),
        ));
    }
    let allowed = PUSH_HOST_SUFFIXES.iter().any(|s| {
        if let Some(stripped) = s.strip_prefix('.') {
            // Suffix match — allow any subdomain.
            host.ends_with(stripped) && host.len() > stripped.len() && host[..host.len() - stripped.len()].ends_with('.')
        } else {
            // Exact host match.
            host == *s
        }
    });
    if !allowed {
        return Err(Error::RustError(
            "push endpoint host is not a recognized push service".into(),
        ));
    }
    Ok(())
}

/// True when the endpoint host is Apple's Web Push service. Apple's push
/// service rejects a request carrying an RFC 8030 `Topic` header it does not
/// understand, so the wire must skip `Topic` for these endpoints (FCM and
/// Mozilla autopush honour it). Matches the `*.push.apple.com` suffix the
/// allowlist in `validate_push_endpoint` recognises.
pub fn is_apple_push_endpoint(endpoint: &str) -> bool {
    match Url::parse(endpoint) {
        Ok(url) => url
            .host_str()
            .map(|h| h.to_ascii_lowercase().ends_with(".push.apple.com"))
            .unwrap_or(false),
        Err(_) => false,
    }
}

/// The fairness bucket for a client address taken from `CF-Connecting-IP`
/// (#62). IPv6 is bucketed to its /64 prefix (the first four hextets,
/// zero-compressed); IPv4 is bucketed per full address — two IPv4 addresses are
/// different buckets even when they share a /24. Returns `None` when the header
/// is missing or unparseable (local `wrangler dev` has no such header): the
/// caller skips the per-network cap but still applies the topic cap.
pub fn network_prefix(ip: &str) -> Option<String> {
    match ip.trim().parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V6(v6)) => {
            let s = v6.segments();
            Some(format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3]))
        }
        Ok(std::net::IpAddr::V4(v4)) => Some(v4.to_string()),
        Err(_) => None,
    }
}

/// Constant-time byte comparison. Used for the snooze possession check (#105):
/// the subscription's auth secret is a credential, and its comparison must not
/// leak length or prefix through timing.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// sha256 of an arbitrary UTF-8 string, hex-encoded (64 chars). Used for every
/// credential hash we persist — endpoint_hash (receipts, engagement) and
/// prefix_hash (per-network slot cap) — so a raw credential never reaches D1.
pub fn sha256_hex(s: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(s.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{:02x}", b));
    }
    hex
}

/// sha256 of the network prefix, hex-encoded. Only this hash is stored in D1 —
/// never the raw address and never the endpoint — same rule as `endpoint_hash`
/// on receipts. The hash is a credential, not a log: no API returns it.
pub fn prefix_hash(ip: &str) -> Option<String> {
    network_prefix(ip).map(|p| sha256_hex(&p))
}

/// Maximum accepted `X-Icon` value, in bytes. Icons are bundled, so the only
/// thing a publisher may send is a short name or an emoji that maps to one.
pub const ICON_MAX_BYTES: usize = 32;

/// (canonical name, aliases). Aliases are the names and emoji that resolve to
/// the icon: the bundled name itself, ntfy-style emoji shortcodes, and the
/// emoji glyphs publishers already send in `X-Tags`.
const ICON_MAP: [(&str, &[&str]); 6] = [
    ("warning", &["warning", "⚠️", "skull", "💀"]),
    ("success", &["success", "white_check_mark", "✅", "tada", "🎉"]),
    ("failure", &["failure", "error", "x", "❌", "rotating_light", "🚨"]),
    ("info", &["info", "information_source", "ℹ️"]),
    ("lock", &["lock", "🔒"]),
    ("bell", &["bell", "🔔"]),
];

fn icon_alias_matches(alias: &str, value: &str) -> bool {
    if alias.is_ascii() {
        alias.eq_ignore_ascii_case(value)
    } else {
        alias == value
    }
}

/// Map a single `X-Icon` value (a bundled name or an emoji) to its canonical
/// icon name, or `None` when it does not resolve.
pub fn canonical_icon(value: &str) -> Option<&'static str> {
    let v = value.trim();
    if v.is_empty() {
        return None;
    }
    ICON_MAP
        .iter()
        .find(|(_, aliases)| aliases.iter().any(|a| icon_alias_matches(a, v)))
        .map(|(name, _)| *name)
}

/// The first tag that maps to a bundled icon, or `None`. Tags are also filters,
/// and most of them are not icons, so unknown tags are simply skipped.
pub fn icon_from_tags(tags: &str) -> Option<&'static str> {
    tags.split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .find_map(canonical_icon)
}

/// True when an `X-Icon` value is URL-shaped. A URL here would be fetched by
/// every subscriber's browser when the toast is shown (a tracking pixel and
/// the SSRF cousin of the push-endpoint redirect rule), so it is rejected
/// outright rather than half-shipped.
pub fn is_icon_url(value: &str) -> bool {
    let v = value.trim().to_ascii_lowercase();
    v.starts_with("http:")
        || v.starts_with("https:")
        || v.starts_with("data:")
        || v.starts_with("blob:")
        || v.starts_with("//")
}

/// Resolve the shade icon from the explicit `X-Icon` value and the tags. The
/// explicit value wins; an unknown explicit value falls back to the first
/// mapped tag (then to the default) and sets `ignored` so the response can
/// echo `X-Icon-Ignored: 1`.
pub fn resolve_icon(explicit: Option<&str>, tags: Option<&str>) -> (Option<String>, bool) {
    if let Some(v) = explicit {
        if let Some(name) = canonical_icon(v) {
            return (Some(name.to_string()), false);
        }
        let fallback = tags.and_then(icon_from_tags).map(str::to_string);
        return (fallback, true);
    }
    (tags.and_then(icon_from_tags).map(str::to_string), false)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    pub id: String,
    pub topic: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub message: String,
    pub priority: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub click: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    pub markdown: bool,
    // True when `message` holds an opaque client-side ciphertext envelope and
    // none of the content headers (title/tags/click/image) were honoured.
    #[serde(default, skip_serializing_if = "is_false")]
    pub encrypted: bool,
    // The publisher's BCP 47 language for this message (X-Language). Carried on
    // the thin plaintext push payload; for E2EE it lives inside the ciphertext
    // and the server never sees it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    // Resolved shade icon name (X-Icon / X-Tags), one of the six bundled names
    // or None. A short name, never a URL: the service worker maps it to a
    // same-origin /icons/<name>.png and never fetches a third party.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    // Per-topic sequence number (migration 0008): strictly increasing in the
    // order messages became visible, never reused. The cursor agents page by;
    // `created_at` is second-granular and loses same-second messages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    // Self-declared display name (X-Author / MCP `author`). A label, not an
    // identity: knowing the topic is still the only credential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    // Id of the message this one answers (X-Reply-To / MCP `reply_to`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    pub created_at: i64,
}

fn is_false(b: &bool) -> bool { !*b }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushSubscriptionRecord {
    pub id: Option<i64>,
    pub topic: String,
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub created_at: i64,
}

/// One row of `GET /:topic/push/receipts`. Deliberately has no endpoint, no
/// endpoint_hash and no p256dh — the endpoint is a capability credential and
/// must not be echoed to whoever happens to know the topic.
#[derive(Debug, Clone, Serialize)]
pub struct PushReceipt {
    pub message_id: String,
    pub topic: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<i64>,
    pub created_at: i64,
}

/// The JSON body sent by the browser when subscribing to push
#[derive(Debug, Deserialize)]
pub struct PushSubscriptionRequest {
    pub endpoint: String,
    pub keys: PushKeys,
}

#[derive(Debug, Deserialize)]
pub struct PushKeys {
    pub p256dh: String,
    pub auth: String,
}

/// The JSON body sent when unsubscribing
#[derive(Debug, Deserialize)]
pub struct PushUnsubscribeRequest {
    pub endpoint: String,
}

/// The JSON body the service worker POSTs to `/:topic/push/engagement` (#66).
/// `event` is exactly `opened` or `dismissed`; `endpoint` is the browser's
/// PushSubscription endpoint, hashed on the way in (never stored raw).
#[derive(Debug, Deserialize)]
pub struct EngagementRequest {
    pub id: String,
    pub event: String,
    pub endpoint: String,
}

/// The JSON body the service worker POSTs to `/:topic/push/snooze` (#105).
/// `id` is the message to defer; `until` is a unix-seconds wake-up time in
/// [now + 5 min, now + 18 h]. `endpoint` + `auth` prove possession of the
/// subscription (#77): the browser's auth secret, not the bare endpoint URL,
/// is what may schedule a wake-up. A topic-knower who lacks the auth secret
/// cannot schedule pushes to someone else's phone.
#[derive(Debug, Deserialize)]
pub struct SnoozeRequest {
    pub id: String,
    pub until: i64,
    pub endpoint: String,
    pub auth: String,
}

/// One message row of `GET /:topic/push/engagement`. Aggregate only — never a
/// per-endpoint breakdown, and never an endpoint or hash. `attempted`/`pending`
/// are omitted entirely when no accepted delivery receipt exists for the
/// message (zero would read as "nobody was subscribed").
#[derive(Debug, Clone, Serialize)]
pub struct EngagementMessage {
    pub id: String,
    pub opened: i64,
    pub dismissed: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempted: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_tag_accepts_bcp47_and_rejects_empty_and_url() {
        assert!(valid_language_tag("en"));
        assert!(valid_language_tag("en-GB"));
        assert!(valid_language_tag("zh-Hant-TW"));
        assert!(valid_language_tag("pt-BR"));
        // Empty tag.
        assert!(!valid_language_tag(""));
        // A URL is not a language tag.
        assert!(!valid_language_tag("https://example.com"));
        // A phrase with a space.
        assert!(!valid_language_tag("not a tag"));
        // Too short / too long primary.
        assert!(!valid_language_tag("e"));
        assert!(!valid_language_tag("abcd"));
        // Digits are not a primary subtag.
        assert!(!valid_language_tag("1234"));
        // 36 characters.
        assert!(!valid_language_tag(&"a".repeat(36)));
        // Trailing dash produces an empty subtag.
        assert!(!valid_language_tag("en-"));
        // Subtags are capped at 8 alphanumeric chars.
        assert!(!valid_language_tag("en-abcdefghi"));
        assert!(valid_language_tag("en-abcdefgh"));
    }

    #[test]
    fn author_rejects_empty_long_and_control_chars() {
        assert!(valid_author("planner-agent"));
        assert!(valid_author("Claude (reviewer) 🐦"));
        assert!(!valid_author(""));
        assert!(!valid_author("   "));
        assert!(!valid_author(&"a".repeat(65)));
        assert!(valid_author(&"a".repeat(64)));
        assert!(!valid_author("bot\nX-Title: forged"));
        assert!(!valid_author("bot\u{0}"));
    }

    #[test]
    fn normalize_tags_trims_each_tag_and_keeps_inner_spaces() {
        assert_eq!(normalize_tags(" a , b ,c").as_deref(), Some("a,b,c"));
        assert_eq!(normalize_tags("needs review, x").as_deref(), Some("needs review,x"));
        assert_eq!(normalize_tags("todo,,done,").as_deref(), Some("todo,done"));
        assert_eq!(normalize_tags(" , "), None);
        assert_eq!(normalize_tags(""), None);
    }

    #[test]
    fn message_id_accepts_uuid_and_rejects_sql_and_paths() {
        assert!(valid_message_id("6f1c2a2e-1b8e-4a65-9d3b-1f6c0a0f2b11"));
        assert!(!valid_message_id(""));
        assert!(!valid_message_id("x' OR 1=1 --"));
        assert!(!valid_message_id("../etc"));
        assert!(!valid_message_id(&"a".repeat(65)));
    }

    #[test]
    fn canonical_icon_resolves_names_and_emoji_case_insensitively() {
        assert_eq!(canonical_icon("warning"), Some("warning"));
        assert_eq!(canonical_icon("WARNING"), Some("warning"));
        assert_eq!(canonical_icon("⚠️"), Some("warning"));
        assert_eq!(canonical_icon("skull"), Some("warning"));
        assert_eq!(canonical_icon("💀"), Some("warning"));
        assert_eq!(canonical_icon("white_check_mark"), Some("success"));
        assert_eq!(canonical_icon("🎉"), Some("success"));
        assert_eq!(canonical_icon("error"), Some("failure"));
        assert_eq!(canonical_icon("x"), Some("failure"));
        assert_eq!(canonical_icon("🚨"), Some("failure"));
        assert_eq!(canonical_icon("information_source"), Some("info"));
        assert_eq!(canonical_icon("🔒"), Some("lock"));
        assert_eq!(canonical_icon("🔔"), Some("bell"));
        // Unknown names and the fire emoji from the docs example resolve to
        // nothing (🔥 is not in the closed map).
        assert_eq!(canonical_icon("🔥"), None);
        assert_eq!(canonical_icon("not-a-name"), None);
        assert_eq!(canonical_icon(""), None);
        assert_eq!(canonical_icon("   "), None);
        assert_eq!(canonical_icon("https://example.com/a.png"), None);
    }

    #[test]
    fn icon_from_tags_takes_the_first_mapped_tag_and_skips_unknowns() {
        assert_eq!(icon_from_tags("warning,skull"), Some("warning"));
        assert_eq!(icon_from_tags("failure"), Some("failure"));
        assert_eq!(icon_from_tags("random,info"), Some("info"));
        assert_eq!(icon_from_tags("a,b,c"), None);
        assert_eq!(icon_from_tags(""), None);
        assert_eq!(icon_from_tags("needs review"), None);
    }

    #[test]
    fn is_icon_url_rejects_url_shapes() {
        assert!(is_icon_url("https://example.com/a.png"));
        assert!(is_icon_url("http://example.com/a.png"));
        assert!(is_icon_url("HTTPS://example.com/a.png"));
        assert!(is_icon_url("data:image/png;base64,AAAA"));
        assert!(is_icon_url("blob:https://example.com/x"));
        assert!(is_icon_url("//example.com/a.png"));
        assert!(!is_icon_url("warning"));
        assert!(!is_icon_url("🔔"));
        assert!(!is_icon_url(""));
    }

    #[test]
    fn resolve_icon_explicit_wins_over_tags_and_unknown_falls_back() {
        // Explicit name wins over a conflicting tag.
        assert_eq!(resolve_icon(Some("warning"), Some("failure")), (Some("warning".into()), false));
        // Unknown explicit name falls back to the first mapped tag, flagged ignored.
        assert_eq!(resolve_icon(Some("nope"), Some("failure,info")), (Some("failure".into()), true));
        // Unknown explicit name with no mapped tag: default, flagged ignored.
        assert_eq!(resolve_icon(Some("nope"), None), (None, true));
        // No explicit: tag fallback, not flagged ignored.
        assert_eq!(resolve_icon(None, Some("bell")), (Some("bell".into()), false));
        assert_eq!(resolve_icon(None, None), (None, false));
    }

    #[test]
    fn network_prefix_buckets_ipv6_to_64_and_ipv4_to_full_address() {
        // Two addresses that differ only in the last 64 bits share a prefix.
        let a = network_prefix("2001:db8:1:2:1111:2222:3333:4444").unwrap();
        let b = network_prefix("2001:db8:1:2:aaaa:bbbb:cccc:dddd").unwrap();
        assert_eq!(a, b);
        assert_eq!(a, "2001:db8:1:2::/64");
        // A different /64 is a different bucket.
        let c = network_prefix("2001:db8:1:3::1").unwrap();
        assert_ne!(a, c);
        // Leading-zero compression is canonical so the same /64 hashes equal.
        assert_eq!(
            network_prefix("2001:0db8:0001:0002::5").unwrap(),
            network_prefix("2001:db8:1:2::6").unwrap()
        );
        // IPv4 is per full address — a shared /24 does NOT share a bucket.
        assert_eq!(network_prefix("192.0.2.7").unwrap(), "192.0.2.7");
        assert_ne!(
            network_prefix("192.0.2.7").unwrap(),
            network_prefix("192.0.2.8").unwrap()
        );
    }

    #[test]
    fn network_prefix_rejects_missing_or_garbage() {
        assert_eq!(network_prefix(""), None);
        assert_eq!(network_prefix("not an ip"), None);
        assert_eq!(network_prefix("999.1.1.1"), None);
        assert_eq!(network_prefix("  "), None);
    }

    #[test]
    fn prefix_hash_is_stable_sha256_hex_and_never_the_address() {
        let h = prefix_hash("2001:db8:1:2::1").unwrap();
        assert_eq!(h.len(), 64);
        assert!(h.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(h, prefix_hash("2001:db8:1:2::1").unwrap());
        assert_ne!(h, prefix_hash("2001:db8:1:3::1").unwrap());
        assert!(!h.contains("2001"), "the hash must not embed the address");
        assert_eq!(prefix_hash("garbage"), None);
    }

    #[test]
    fn sha256_hex_is_stable_hex_and_never_embeds_input() {
        let h = sha256_hex("https://fcm.googleapis.com/fcm/send/abc");
        assert_eq!(h.len(), 64);
        assert!(h.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(h, sha256_hex("https://fcm.googleapis.com/fcm/send/abc"));
        assert_ne!(h, sha256_hex("https://fcm.googleapis.com/fcm/send/abd"));
        assert!(!h.contains("fcm"), "the hash must not embed the endpoint");
    }

    #[test]
    fn apple_endpoint_detection_matches_allowlist_suffix() {
        assert!(is_apple_push_endpoint("https://web.push.apple.com/QPabcdef"));
        assert!(is_apple_push_endpoint("https://api.push.apple.com/3/device/x"));
        assert!(is_apple_push_endpoint("https://some.push.apple.com/abc"));
        assert!(!is_apple_push_endpoint("https://fcm.googleapis.com/fcm/send/abc"));
        assert!(!is_apple_push_endpoint("https://updates.push.services.mozilla.com/wpush/v2/abc"));
        assert!(!is_apple_push_endpoint("not a url"));
    }

    #[test]
    fn validate_push_endpoint_accepts_named_push_hosts() {
        assert!(validate_push_endpoint("https://fcm.googleapis.com/fcm/send/x").is_ok());
        assert!(validate_push_endpoint("https://jmt17.google.com/fcm/send/x").is_ok());
        // Exact host only: other google.com names are not push services.
        assert!(validate_push_endpoint("https://evil.google.com/fcm/send/x").is_err());
        assert!(validate_push_endpoint("https://updates.push.services.mozilla.com/wpush/v2/x").is_ok());
        assert!(validate_push_endpoint("https://web.push.apple.com/QPabcdef").is_ok());
    }

    #[test]
    fn validate_push_endpoint_rejects_userinfo_port_and_ip_literal() {
        // Userinfo turns the endpoint into a second credential we would POST.
        assert!(validate_push_endpoint("https://user@fcm.googleapis.com/fcm/send/x").is_err());
        assert!(validate_push_endpoint("https://user:pass@fcm.googleapis.com/fcm/send/x").is_err());
        // A non-443 port is not the URL the allowlist checked.
        assert!(validate_push_endpoint("https://fcm.googleapis.com:8443/fcm/send/x").is_err());
        // Explicit :443 is fine.
        assert!(validate_push_endpoint("https://fcm.googleapis.com:443/fcm/send/x").is_ok());
        // An IP literal is never on the allowlist, even if DNS later points at it.
        assert!(validate_push_endpoint("https://127.0.0.1/fcm/send/x").is_err());
        assert!(validate_push_endpoint("https://[::1]/fcm/send/x").is_err());
    }

    #[test]
    fn validate_push_endpoint_matches_parsed_host_not_substring() {
        // A query string that embeds a trusted host must not pass: the check is
        // on the parsed host, not a raw-string suffix (the bug ntfy just fixed).
        assert!(validate_push_endpoint("https://attacker.example/?x=fcm.googleapis.com").is_err());
        // The same trick against the host label itself.
        assert!(validate_push_endpoint("https://fcm.googleapis.com.attacker.example/fcm/send/x").is_err());
    }
}
