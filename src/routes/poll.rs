use worker::*;
use worker::wasm_bindgen::JsValue;

use crate::db;
use crate::models::validate_topic;

// 500 messages or 1 MB of JSON, whichever comes first. D1 is not ntfy.sh; 10 MB
// is more than a Worker should buffer for a single poll.
const MAX_JSON_BYTES: usize = 1_000_000;

pub async fn handle(_req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let topic = ctx.param("topic").unwrap();
    validate_topic(topic)?;

    let url = _req.url()?;
    // `since` is either absent (newest 500), "all"/"0" (newest 500), a unix
    // seconds timestamp (`created_at > ts`), or a message id (exclusive-by-id,
    // inclusive of same-second siblings with a higher rowid). A non-numeric
    // value that is not "all" is a message id and must not silently fall back
    // to the cache dump.
    let since = db::parse_since(
        url.query_pairs()
            .find(|(k, _)| k == "since")
            .map(|(_, v)| v)
            .as_deref(),
    );

    let d1 = ctx.env.d1("DB")?;
    let (mut messages, mut truncated) = match &since {
        None | Some(db::Since::All) => db::get_messages_since(&d1, topic, 0).await?,
        Some(db::Since::Timestamp(ts)) => db::get_messages_since(&d1, topic, *ts).await?,
        Some(db::Since::MessageId(id)) => match db::get_messages_since_id(&d1, topic, id).await? {
            Some(result) => result,
            // Unknown id or wrong topic: fail closed. A typo must not return
            // the cache and must not look like the client is caught up.
            None => return Response::error("since invalid", 400),
        },
    };

    // Enforce the 1 MB JSON cap. For since=all the list is ascending after the
    // newest-batch selection, so drop from the FRONT (the oldest) to keep the
    // newest that fit; for a forward cursor drop from the END (the later ones)
    // so a cursor-holding client never skips.
    let is_all = matches!(&since, None | Some(db::Since::All));
    while serde_json::to_vec(&messages)?.len() > MAX_JSON_BYTES && messages.len() > 1 {
        if is_all {
            messages.remove(0);
        } else {
            messages.pop();
        }
        truncated = true;
    }

    let json = serde_json::to_string(&messages)?;
    let headers = Headers::new();
    headers.set("Content-Type", "application/json")?;
    if truncated {
        headers.set("X-Messages-Truncated", "1")?;
    }
    // X-Last-Message-Id: the id a script resumes from on the next poll. On an
    // empty result, echo the id cursor it asked for (so a fresh id stays a
    // valid cursor); a timestamp/"all" poll with an empty body omits it.
    let last_id = messages
        .last()
        .map(|m| m.id.clone())
        .or_else(|| match &since {
            Some(db::Since::MessageId(id)) => Some(id.clone()),
            _ => None,
        });
    if let Some(id) = last_id {
        headers.set("X-Last-Message-Id", &id)?;
    }
    Ok(Response::ok(json)?.with_headers(headers))
}

/// Single-message fetch, used by the service worker to upgrade a thin E2EE push
/// whose `ct` was omitted for size. Same capability-URL security as the poll
/// route: knowing the topic is enough.
pub async fn get_one(_req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let topic = ctx.param("topic").unwrap().to_string();
    validate_topic(&topic)?;
    let id = ctx.param("id").unwrap().to_string();

    let d1 = ctx.env.d1("DB")?;
    match db::get_message(&d1, &topic, &id).await? {
        Some(msg) => Response::from_json(&msg),
        None => Response::error("Not found", 404),
    }
}

pub async fn delete(_req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let topic = ctx.param("topic").unwrap();
    validate_topic(topic)?;
    let d1 = ctx.env.d1("DB")?;
    db::delete_messages(&d1, topic).await?;
    db::delete_claims_for_topic(&d1, topic).await?;
    Response::ok("deleted")
}

pub async fn delete_one(_req: Request, ctx: RouteContext<Context>) -> Result<Response> {
    let topic = ctx.param("topic").unwrap().to_string();
    validate_topic(&topic)?;
    let id = ctx.param("id").unwrap().to_string();

    let d1 = ctx.env.d1("DB")?;
    db::delete_message(&d1, &topic, &id).await?;
    // A claim on this id is deliberately left alone: the UI's edit deletes
    // the old id *before* publishing the copy (X-Replaces), which moves the
    // claim. A claim on a truly deleted task is inert (list_tasks joins on
    // messages) and is pruned once it expires.

    let event = serde_json::json!({
        "deleted": true,
        "id": id,
        "topic": topic,
    });
    let event_body = event.to_string();

    let namespace = ctx.durable_object("TOPIC_ROOM")?;
    let stub = namespace.id_from_name(&topic)?.get_stub()?;
    let do_headers = Headers::new();
    do_headers.set("Content-Type", "application/json")?;
    let mut do_init = RequestInit::new();
    do_init
        .with_method(Method::Post)
        .with_headers(do_headers)
        .with_body(Some(JsValue::from_str(&event_body)));
    let do_req = Request::new_with_init("https://do/broadcast", &do_init)?;
    if let Err(e) = stub.fetch_with_request(do_req).await {
        console_log!("DO delete broadcast failed: {:?}", e);
    }

    Response::ok("deleted")
}
