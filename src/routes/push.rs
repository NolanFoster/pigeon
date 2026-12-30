use worker::*;

use crate::db;
use crate::models::{
    constant_time_eq, sha256_hex, validate_push_endpoint, validate_topic, EngagementRequest,
    PushSubscriptionRequest, PushUnsubscribeRequest, SnoozeRequest,
};

pub async fn vapid_key(_req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    // The browser must be handed the key the worker will actually sign with. The
    // key is derived from VAPID_PRIVATE_KEY whenever the secret is present; the
    // [vars] VAPID_PUBLIC_KEY is only a local-dev fallback (wrangler dev without
    // the secret). A stale var that no longer matches the secret would silently
    // kill every subscription, so log the mismatch at request time.
    if let Ok(secret) = ctx.env.secret("VAPID_PRIVATE_KEY") {
        if let Ok(derived) = crate::webpush::vapid::get_public_key_b64(&secret.to_string()) {
            if let Ok(configured) = ctx.env.var("VAPID_PUBLIC_KEY") {
                if configured.to_string() != derived {
                    console_log!(
                        "VAPID_PUBLIC_KEY var does not match the key derived from VAPID_PRIVATE_KEY; serving the derived key"
                    );
                }
            }
            return Response::ok(derived);
        }
    }
    let key = ctx.var("VAPID_PUBLIC_KEY")?.to_string();
    Response::ok(key)
}

/// Per-network, per-topic Web Push slot cap (#62). A /64 prefix (or a full
/// IPv4 address) may hold this many subscriptions on one topic; the topic-wide
/// ceiling of 1000 is the ceiling, not the fairness rule.
const MAX_PER_NETWORK: u32 = 8;
const MAX_PER_TOPIC: u32 = 1000;

/// `RateLimit-Policy` structured field (draft-ietf-httpapi-ratelimit-headers):
/// a stock of `quota` "subscriptions" items.
fn rate_limit_policy(quota: u32) -> String {
    format!("\"subscriptions\";q={};qu=\"items\"", quota)
}

/// `RateLimit` structured field: `remaining` new slots left in the stock.
fn rate_limit(remaining: u32) -> String {
    format!("\"subscriptions\";r={}", remaining)
}

pub async fn subscribe(mut req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let topic = ctx.param("topic").unwrap().to_string();
    validate_topic(&topic)?;

    let body: PushSubscriptionRequest = req.json().await?;
    // Refuse arbitrary endpoint URLs: only real push services. Without this
    // the worker turns into a generic HTTP-POST amplifier (every publish
    // triggers a signed POST to whatever URL the subscriber registered).
    if let Err(e) = validate_push_endpoint(&body.endpoint) {
        // Log the host and length, never the endpoint: the full URL is the
        // capability that delivers to this browser.
        let host = Url::parse(&body.endpoint)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_else(|| "-".into());
        console_log!(
            "push subscribe rejected: topic={} host={} len={} reason={}",
            topic,
            host,
            body.endpoint.len(),
            e
        );
        return Response::error(format!("invalid push endpoint: {}", e), 400);
    }
    let d1 = ctx.d1("DB")?;

    // The fairness bucket comes from CF-Connecting-IP only (#62, ntfy 2.38.2):
    // Cloudflare sets it, a client cannot. X-Forwarded-For / X-Real-IP /
    // True-Client-IP are deliberately not read — the first forwarded-for line
    // is attacker-controlled once anything in front of us appends instead of
    // replaces. Missing header (local `wrangler dev`) skips the per-network cap
    // but never the topic cap.
    let connecting_ip = req.headers().get("CF-Connecting-IP")?;
    let prefix_hash = connecting_ip.as_deref().and_then(crate::models::prefix_hash);

    let now = (Date::now().as_millis() / 1000) as i64;

    // A re-POST of an endpoint already on the topic is a refresh, not a new
    // slot: update the keys, keep the existing prefix_hash, and return 200 even
    // when this network is already at its cap or the topic is at 1000.
    let existing = db::get_push_subscription_prefix_hash(&d1, &topic, &body.endpoint).await?;
    if let Some(existing_hash) = existing {
        db::update_push_subscription_keys(
            &d1,
            &topic,
            &body.endpoint,
            &body.keys.p256dh,
            &body.keys.auth,
            now,
        )
        .await?;
        let resp = Response::ok("subscribed")?;
        if let Some(hash) = existing_hash {
            let net_count = db::count_push_subscriptions_by_prefix(&d1, &topic, &hash).await?;
            resp.headers()
                .set("RateLimit", &rate_limit(MAX_PER_NETWORK.saturating_sub(net_count)))?;
        }
        // A grandfathered NULL hash has no prefix to report; RateLimit is
        // omitted and does not change.
        return Ok(resp);
    }

    // New endpoint: the topic cap is the ceiling, then the per-network cap.
    let count = db::count_push_subscriptions(&d1, &topic).await?;
    if count >= MAX_PER_TOPIC {
        let resp =
            Response::error("Too Many Requests: max subscriptions reached for topic", 429)?;
        resp.headers().set("RateLimit-Policy", &rate_limit_policy(MAX_PER_TOPIC))?;
        resp.headers().set("RateLimit", &rate_limit(0))?;
        return Ok(resp);
    }
    if let Some(hash) = prefix_hash.as_deref() {
        let net_count = db::count_push_subscriptions_by_prefix(&d1, &topic, hash).await?;
        if net_count >= MAX_PER_NETWORK {
            let resp =
                Response::error("Too Many Requests: max subscriptions for this network", 429)?;
            resp.headers().set("RateLimit-Policy", &rate_limit_policy(MAX_PER_NETWORK))?;
            resp.headers().set("RateLimit", &rate_limit(0))?;
            return Ok(resp);
        }
    }

    db::insert_push_subscription(
        &d1,
        &topic,
        &body.endpoint,
        &body.keys.p256dh,
        &body.keys.auth,
        now,
        prefix_hash.as_deref(),
    )
    .await?;

    let resp = Response::ok("subscribed")?;
    if let Some(hash) = prefix_hash {
        let net_count = db::count_push_subscriptions_by_prefix(&d1, &topic, &hash).await?;
        resp.headers()
            .set("RateLimit", &rate_limit(MAX_PER_NETWORK.saturating_sub(net_count)))?;
    }
    Ok(resp)
}

pub async fn unsubscribe(mut req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let topic = ctx.param("topic").unwrap().to_string();
    validate_topic(&topic)?;

    let body: PushUnsubscribeRequest = req.json().await?;
    if body.endpoint.is_empty() || body.endpoint.len() > 512 {
        return Response::error("invalid push endpoint", 400);
    }

    let d1 = ctx.d1("DB")?;
    db::delete_push_subscription(&d1, &topic, &body.endpoint).await?;

    Response::ok("unsubscribed")
}

/// Unregister an endpoint from every topic at once. This is the reliable
/// off switch: the client doesn't have to still remember which topics it
/// registered, and one failed request can't leave a topic pushing.
pub async fn unsubscribe_all(mut req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let body: PushUnsubscribeRequest = req.json().await?;
    if body.endpoint.is_empty() || body.endpoint.len() > 512 {
        return Response::error("invalid push endpoint", 400);
    }

    let d1 = ctx.d1("DB")?;
    db::delete_push_subscriptions_by_endpoint(&d1, &body.endpoint).await?;

    Response::ok("unsubscribed")
}

/// Polled delivery receipts (§56). Same capability-URL model as GET /:topic/json:
/// knowing the topic is the credential. The rows are topic-scoped operational
/// records with a 24-hour life, not an archive.
pub async fn receipts(req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let topic = ctx.param("topic").unwrap().to_string();
    validate_topic(&topic)?;

    let url = req.url()?;
    let since_raw = url
        .query_pairs()
        .find(|(k, _)| k == "since")
        .map(|(_, v)| v);
    let id = url
        .query_pairs()
        .find(|(k, _)| k == "id")
        .map(|(_, v)| v);

    let now = (Date::now().as_millis() / 1000) as i64;
    let since = match since_raw {
        Some(v) => {
            let n = v.parse::<i64>().map_err(|_| {
                worker::Error::RustError("since must be a unix timestamp".into())
            })?;
            // Receipts are an operational signal, not an archive: reject asks
            // older than 24 hours.
            if n < now - 24 * 3600 {
                return Response::error("since is older than 24 hours", 400);
            }
            n
        }
        None => {
            // `id` lookups (the common curl case: publish, then poll that id)
            // may omit `since` and default to the full retention window.
            if id.is_none() {
                return Response::error("since is required", 400);
            }
            now - 24 * 3600
        }
    };

    let d1 = ctx.env.d1("DB")?;
    let receipts = db::get_push_receipts(&d1, &topic, since, id.as_deref()).await?;
    Response::from_json(&receipts)
}

/// GET /push/budget — the origin's Web Push day count (#61). No topic and no
/// token: the count is not a secret (it is the number Chrome is already
/// scoring per origin), and this is a counter, not a log — the response never
/// includes a topic name, an endpoint, an endpoint hash, or a message body.
pub async fn budget(_req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let d1 = ctx.env.d1("DB")?;
    let now = (Date::now().as_millis() / 1000) as i64;
    let s = crate::budget::read_budget(&d1, now).await?;
    Response::from_json(&serde_json::json!({
        "day": s.day,
        "attempted": s.attempted,
        "skipped": s.skipped,
        "throttled": s.throttled,
        "paused_until": s.paused_until,
        "warn": s.warn,
    }))
}

/// Per-topic engagement insert cap (#66). A flood of engagement reports must
/// not turn D1 into a log sink. 30 inserts/minute/topic is the ceiling; the
/// (message_id, endpoint_hash) UNIQUE key already collapses every device to one
/// row, so the cap is about report volume, not storage.
const MAX_ENGAGEMENT_PER_MINUTE: u32 = 30;
const ENGAGEMENT_BODY_MAX_BYTES: usize = 1024;

/// POST /:topic/push/engagement (#66). Unauthenticated, like publish: knowing
/// the topic is the credential. The service worker reports `opened`
/// (notificationclick) or `dismissed` (notificationclose). The endpoint is a
/// capability credential — it is hashed and dropped before any log line or row.
pub async fn engagement_post(mut req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let topic = ctx.param("topic").unwrap().to_string();
    validate_topic(&topic)?;

    // The only fields read are id, event, endpoint. Reject a body over 1 KB
    // before parsing, so an oversized POST is refused rather than discarded.
    let body = req.text().await?;
    if body.len() > ENGAGEMENT_BODY_MAX_BYTES {
        return Response::error("body too large", 400);
    }
    let engagement: EngagementRequest = serde_json::from_str(&body)
        .map_err(|_| worker::Error::RustError("invalid engagement body".into()))?;

    if engagement.event != "opened" && engagement.event != "dismissed" {
        return Response::error("event invalid", 400);
    }
    if engagement.id.is_empty() || engagement.id.len() > 128 {
        return Response::error("id invalid", 400);
    }
    // A missing/empty endpoint is a 400, not a row with an empty hash — empty
    // hashes would collapse every device into one.
    if engagement.endpoint.is_empty() || engagement.endpoint.len() > 512 {
        return Response::error("endpoint invalid", 400);
    }

    let d1 = ctx.env.d1("DB")?;
    let now = (Date::now().as_millis() / 1000) as i64;

    // `id` must be a message that exists on this topic: unknown id is 404, not
    // an insert — a topic must not become a place to write arbitrary rows.
    if db::get_message(&d1, &topic, &engagement.id)
        .await?
        .is_none()
    {
        return Response::error("not found", 404);
    }

    // Rate cap on report volume (30/minute/topic), keyed on recent rows — the
    // same 24-hour-bounded window the table already lives in.
    let recent = db::count_engagement_since(&d1, &topic, now - 60).await?;
    if recent >= MAX_ENGAGEMENT_PER_MINUTE {
        return Response::error("Too Many Requests", 429);
    }

    db::insert_engagement(
        &d1,
        &engagement.id,
        &topic,
        &sha256_hex(&engagement.endpoint),
        &engagement.event,
        now,
    )
    .await?;

    Response::from_json(&serde_json::json!({ "ok": true }))
}

/// GET /:topic/push/engagement?since=<unix>&id=<message id> (#66). Aggregate,
/// never per endpoint: opened / dismissed counts, plus `attempted` (accepted
/// delivery receipts from #56) and `pending` (attempted − opened − dismissed,
/// floored at 0) when a receipt exists. Same capability-URL model as receipts:
/// knowing the topic is the credential, and no endpoint or hash is returned.
pub async fn engagement_get(req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let topic = ctx.param("topic").unwrap().to_string();
    validate_topic(&topic)?;

    let url = req.url()?;
    let since_raw = url
        .query_pairs()
        .find(|(k, _)| k == "since")
        .map(|(_, v)| v);
    let id = url
        .query_pairs()
        .find(|(k, _)| k == "id")
        .map(|(_, v)| v);

    let now = (Date::now().as_millis() / 1000) as i64;
    let since = match since_raw {
        Some(v) => {
            let n = v.parse::<i64>().map_err(|_| {
                worker::Error::RustError("since must be a unix timestamp".into())
            })?;
            // Engagement is an operational signal, not an archive.
            if n < now - 24 * 3600 {
                return Response::error("since is older than 24 hours", 400);
            }
            n
        }
        None => return Response::error("since is required", 400),
    };

    let d1 = ctx.env.d1("DB")?;
    let messages = db::get_push_engagement(&d1, &topic, since, id.as_deref()).await?;
    Response::from_json(&serde_json::json!({ "messages": messages }))
}

/// Snooze window (#105): a wake-up may be scheduled between 5 minutes and 18
/// hours from now. 5 minutes keeps a queued retry from re-arming into the past;
/// 18 hours is the "until morning" ceiling the service worker also enforces.
const SNOOZE_MIN_SECS: i64 = 5 * 60;
const SNOOZE_MAX_SECS: i64 = 18 * 3600;
const SNOOZE_BODY_MAX_BYTES: usize = 1024;

/// POST /:topic/push/snooze (#105). The service worker defers one toast: the
/// caller proves possession of a subscription on the topic (#77) with the
/// browser's auth secret — never the bare endpoint URL — and the worker records
/// one pending snooze per (subscription, message). A second POST replaces
/// `until`; it never schedules a second wake-up. The topic room's Durable
/// Object re-arms its single alarm at the earliest pending `until`.
pub async fn snooze_post(mut req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let topic = ctx.param("topic").unwrap().to_string();
    validate_topic(&topic)?;

    let body = req.text().await?;
    if body.len() > SNOOZE_BODY_MAX_BYTES {
        return Response::error("body too large", 400);
    }
    // A malformed body is a client error, not a server fault: the Workers
    // runtime turns a RustError into a 500, so surface parse failures as 400.
    let snooze: SnoozeRequest = match serde_json::from_str(&body) {
        Ok(snooze) => snooze,
        Err(_) => return Response::error("invalid snooze body", 400),
    };

    if snooze.id.is_empty() || snooze.id.len() > 128 {
        return Response::error("id invalid", 400);
    }
    if snooze.endpoint.is_empty() || snooze.endpoint.len() > 512 {
        return Response::error("endpoint invalid", 400);
    }
    if snooze.auth.is_empty() || snooze.auth.len() > 512 {
        return Response::error("auth invalid", 400);
    }

    let d1 = ctx.env.d1("DB")?;
    let now = (Date::now().as_millis() / 1000) as i64;

    // `id` must be a message that still exists on this topic. A snooze of a
    // pruned message is a no-op; the client treats 404 as "nothing to do".
    if db::get_message(&d1, &topic, &snooze.id).await?.is_none() {
        return Response::error("not found", 404);
    }

    // `until` between 5 minutes and 18 hours from now.
    if snooze.until < now + SNOOZE_MIN_SECS || snooze.until > now + SNOOZE_MAX_SECS {
        return Response::error("until out of range", 400);
    }

    // Possession (#77): the auth secret must match the stored subscription's.
    // A topic-knower who only guessed an endpoint URL cannot schedule a wake-up
    // to someone else's phone.
    let possessed = match db::get_push_subscription_auth(&d1, &topic, &snooze.endpoint).await? {
        Some(stored) => constant_time_eq(stored.as_bytes(), snooze.auth.as_bytes()),
        None => false,
    };
    if !possessed {
        return Response::error("forbidden", 403);
    }

    let endpoint_hash = sha256_hex(&snooze.endpoint);
    db::upsert_push_snooze(&d1, &topic, &endpoint_hash, &snooze.id, snooze.until).await?;

    // Arm the topic room's single alarm at the earliest pending `until`.
    crate::durable::topic::arm_snooze_alarm(&ctx.env, &topic).await?;

    Response::from_json(&serde_json::json!({ "ok": true }))
}
