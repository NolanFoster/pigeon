use worker::*;

mod budget;
mod db;
mod durable;
mod models;
mod routes;
mod webpush;

// Embed static files directly in the binary
const INDEX_HTML: &str = include_str!("../public/index.html");
const APP_JS: &str = include_str!("../public/app.js");
const CRYPTO_JS: &str = include_str!("../public/crypto.js");
const KEYSTORE_JS: &str = include_str!("../public/keystore.js");
const THEME_JS: &str = include_str!("../public/theme.js");
const STYLE_CSS: &str = include_str!("../public/style.css");
const SW_JS: &str = include_str!("../public/sw.js");
const MANIFEST_JSON: &str = include_str!("../public/manifest.json");
// The local MCP server that connects agents to encrypted boards (Node, no deps).
const BRIDGE_JS: &str = include_str!("../bridge/pigeon-bridge.mjs");
// Pinned, self-hosted third-party JS/CSS. Self-hosting eliminates CDN-compromise
// XSS, allows a strict `script-src 'self'` CSP, and avoids leaking visitor IPs
// to third parties. Pinned versions: marked 11.1.1, DOMPurify 3.2.4,
// SortableJS 1.15.2, Toast UI Editor 3.2.2.
const MARKED_JS: &str = include_str!("../public/vendor/marked.min.js");
const DOMPURIFY_JS: &str = include_str!("../public/vendor/purify.min.js");
const SORTABLE_JS: &str = include_str!("../public/vendor/Sortable.min.js");
const TOASTUI_EDITOR_JS: &str = include_str!("../public/vendor/toastui-editor-all.min.js");
const TOASTUI_EDITOR_CSS: &str = include_str!("../public/vendor/toastui-editor.min.css");
const TOASTUI_EDITOR_DARK_CSS: &str =
    include_str!("../public/vendor/toastui-editor-dark.min.css");
const ICON_192: &[u8] = include_bytes!("../public/icon-192.png");
const ICON_512: &[u8] = include_bytes!("../public/icon-512.png");
const APPLE_TOUCH_ICON: &[u8] = include_bytes!("../public/apple-touch-icon.png");
const ICON_MASKABLE_192: &[u8] = include_bytes!("../public/icon-maskable-192.png");
const ICON_MASKABLE_512: &[u8] = include_bytes!("../public/icon-maskable-512.png");
const SCREENSHOT_WIDE: &[u8] = include_bytes!("../public/screenshot-wide.png");
const SCREENSHOT_NARROW: &[u8] = include_bytes!("../public/screenshot-narrow.png");
const FAVICON: &[u8] = include_bytes!("../public/favicon.png");
const LOGO: &[u8] = include_bytes!("../public/logo.png");
const BADGE: &[u8] = include_bytes!("../public/badge.png");
const ICON_WARNING: &[u8] = include_bytes!("../public/icons/warning.png");
const ICON_SUCCESS: &[u8] = include_bytes!("../public/icons/success.png");
const ICON_FAILURE: &[u8] = include_bytes!("../public/icons/failure.png");
const ICON_INFO: &[u8] = include_bytes!("../public/icons/info.png");
const ICON_LOCK: &[u8] = include_bytes!("../public/icons/lock.png");
const ICON_BELL: &[u8] = include_bytes!("../public/icons/bell.png");

// CSP: scripts and styles all come from self. Inline styles are allowed
// because Toast UI Editor injects them at runtime; nothing in our own code
// requires 'unsafe-inline' for scripts.
const CSP: &str = "default-src 'self'; \
script-src 'self'; \
style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; \
font-src 'self' https://fonts.gstatic.com data:; \
img-src 'self' data: https:; \
connect-src 'self' wss: https:; \
worker-src 'self'; \
manifest-src 'self'; \
frame-ancestors 'none'; \
base-uri 'none'; \
object-src 'none'; \
form-action 'self'";

fn apply_security_headers(headers: &Headers) -> Result<()> {
    headers.set("Content-Security-Policy", CSP)?;
    headers.set("X-Content-Type-Options", "nosniff")?;
    headers.set("Referrer-Policy", "no-referrer")?;
    headers.set(
        "Permissions-Policy",
        "geolocation=(), microphone=(), camera=(), payment=()",
    )?;
    headers.set(
        "Strict-Transport-Security",
        "max-age=63072000; includeSubDomains",
    )?;
    Ok(())
}

fn serve_static_with_cache(
    content: &str,
    content_type: &str,
    cache_control: &str,
) -> Result<Response> {
    let headers = Headers::new();
    headers.set("Content-Type", content_type)?;
    headers.set("Cache-Control", cache_control)?;
    apply_security_headers(&headers)?;
    Ok(Response::ok(content)?.with_headers(headers))
}

fn serve_static(content: &str, content_type: &str) -> Result<Response> {
    serve_static_with_cache(content, content_type, "public, max-age=3600")
}

// Fingerprint of public/ (see build.rs). Changes with every deploy that
// touches the app's own files.
const BUILD_ID: &str = env!("PIGEON_BUILD_ID");

fn build_etag() -> String {
    format!("\"{}\"", BUILD_ID)
}

// The app's own files (the HTML shell, app.js, style.css, the crypto helpers,
// the manifest) must never be served stale after a deploy: an hour-long
// max-age kept old code in browsers until someone cleared site data. They are
// revalidated on every load instead, and the ETag makes that a cheap 304 when
// nothing changed.
fn serve_app_file(req: &Request, content: &str, content_type: &str) -> Result<Response> {
    let etag = build_etag();
    let headers = Headers::new();
    headers.set("Cache-Control", "no-cache")?;
    headers.set("ETag", &etag)?;
    apply_security_headers(&headers)?;
    let matches = req
        .headers()
        .get("If-None-Match")?
        .map(|v| v.split(',').any(|t| t.trim().trim_start_matches("W/") == etag))
        .unwrap_or(false);
    if matches {
        return Ok(Response::empty()?.with_status(304).with_headers(headers));
    }
    headers.set("Content-Type", content_type)?;
    Ok(Response::ok(content)?.with_headers(headers))
}

#[event(fetch, respond_with_errors)]
async fn fetch(req: Request, env: Env, ctx: Context) -> Result<Response> {
    console_error_panic_hook::set_once();

    let path = req.path();

    // Serve static files
    match path.as_str() {
        // The HTML shell drives version pinning of every other asset; serving
        // it from a stale cache hides post-incident asset rotations from
        // already-warmed browsers. Everything else can be cached normally.
        "/" | "/index.html" => {
            return serve_app_file(&req, INDEX_HTML, "text/html; charset=utf-8")
        }
        "/app.js" => return serve_app_file(&req, APP_JS, "application/javascript; charset=utf-8"),
        "/crypto.js" => {
            return serve_app_file(&req, CRYPTO_JS, "application/javascript; charset=utf-8")
        }
        "/keystore.js" => {
            return serve_app_file(&req, KEYSTORE_JS, "application/javascript; charset=utf-8")
        }
        "/theme.js" => {
            return serve_app_file(&req, THEME_JS, "application/javascript; charset=utf-8")
        }
        "/style.css" => return serve_app_file(&req, STYLE_CSS, "text/css; charset=utf-8"),
        "/sw.js" => {
            // The worker names its cache after the build, so every deploy
            // changes sw.js byte-for-byte: the browser installs the new worker,
            // which drops the old cache, instead of serving old files forever.
            let headers = Headers::new();
            headers.set("Content-Type", "application/javascript; charset=utf-8")?;
            headers.set("Service-Worker-Allowed", "/")?;
            headers.set("Cache-Control", "no-cache")?;
            apply_security_headers(&headers)?;
            return Ok(Response::ok(SW_JS.replace("__PIGEON_BUILD__", BUILD_ID))?.with_headers(headers));
        }
        "/manifest.json" => return serve_app_file(&req, MANIFEST_JSON, "application/json"),
        // The MCP board guides as installable Claude Code skills:
        // curl --create-dirs -o ~/.claude/skills/pigeon-message-board/SKILL.md <origin>/skills/pigeon-message-board/SKILL.md
        "/skills/pigeon-message-board/SKILL.md" => {
            return serve_static(routes::mcp::AGENT_GUIDE, "text/markdown; charset=utf-8")
        }
        "/skills/pigeon-human-communication/SKILL.md" => {
            return serve_static(routes::mcp::HUMAN_GUIDE, "text/markdown; charset=utf-8")
        }
        "/skills/pigeon-coordinator/SKILL.md" => {
            return serve_static(routes::mcp::COORDINATOR_GUIDE, "text/markdown; charset=utf-8")
        }
        "/skills/pigeon-setup/SKILL.md" => {
            return serve_static(routes::mcp::SETUP_GUIDE, "text/markdown; charset=utf-8")
        }
        "/bridge/pigeon-bridge.mjs" => {
            return serve_static(BRIDGE_JS, "text/javascript; charset=utf-8")
        }
        "/vendor/marked.min.js" => return serve_static(MARKED_JS, "application/javascript; charset=utf-8"),
        "/vendor/purify.min.js" => return serve_static(DOMPURIFY_JS, "application/javascript; charset=utf-8"),
        "/vendor/Sortable.min.js" => return serve_static(SORTABLE_JS, "application/javascript; charset=utf-8"),
        "/vendor/toastui-editor-all.min.js" => {
            return serve_static(TOASTUI_EDITOR_JS, "application/javascript; charset=utf-8")
        }
        "/vendor/toastui-editor.min.css" => {
            return serve_static(TOASTUI_EDITOR_CSS, "text/css; charset=utf-8")
        }
        "/vendor/toastui-editor-dark.min.css" => {
            return serve_static(TOASTUI_EDITOR_DARK_CSS, "text/css; charset=utf-8")
        }
        "/favicon.ico"
        | "/favicon.png"
        | "/apple-touch-icon.png"
        | "/icon-192.png"
        | "/icon-512.png"
        | "/icon-maskable-192.png"
        | "/icon-maskable-512.png"
        | "/screenshot-wide.png"
        | "/screenshot-narrow.png"
        | "/logo.png"
        | "/badge.png"
        | "/icons/warning.png"
        | "/icons/success.png"
        | "/icons/failure.png"
        | "/icons/info.png"
        | "/icons/lock.png"
        | "/icons/bell.png" => {
            let data = match path.as_str() {
                "/favicon.ico" | "/favicon.png" => FAVICON,
                "/icon-192.png" => ICON_192,
                "/icon-512.png" => ICON_512,
                "/apple-touch-icon.png" => APPLE_TOUCH_ICON,
                "/icon-maskable-192.png" => ICON_MASKABLE_192,
                "/icon-maskable-512.png" => ICON_MASKABLE_512,
                "/screenshot-wide.png" => SCREENSHOT_WIDE,
                "/screenshot-narrow.png" => SCREENSHOT_NARROW,
                "/logo.png" => LOGO,
                "/badge.png" => BADGE,
                "/icons/warning.png" => ICON_WARNING,
                "/icons/success.png" => ICON_SUCCESS,
                "/icons/failure.png" => ICON_FAILURE,
                "/icons/info.png" => ICON_INFO,
                "/icons/lock.png" => ICON_LOCK,
                "/icons/bell.png" => ICON_BELL,
                _ => unreachable!(),
            };
            let headers = Headers::new();
            headers.set("Content-Type", "image/png")?;
            headers.set("Cache-Control", "public, max-age=86400")?;
            apply_security_headers(&headers)?;
            return Ok(Response::from_bytes(data.to_vec())?.with_headers(headers));
        }
        _ => {}
    }

    let resp = Router::with_data(ctx)
        .get_async("/vapid-key", routes::push::vapid_key)
        .post_async("/:topic", routes::publish::handle)
        .post_async("/:topic/mcp", routes::mcp::handle)
        .get_async("/:topic/mcp", routes::mcp::method_not_allowed)
        .delete_async("/:topic/mcp", routes::mcp::method_not_allowed)
        .get_async("/:topic/json", routes::poll::handle)
        .get_async("/:topic/messages/:id", routes::poll::get_one)
        .get_async("/:topic/push/receipts", routes::push::receipts)
        .post_async("/:topic/push/engagement", routes::push::engagement_post)
        .get_async("/:topic/push/engagement", routes::push::engagement_get)
        .post_async("/:topic/push/snooze", routes::push::snooze_post)
        .get_async("/push/budget", routes::push::budget)
        .get_async("/:topic/sse", routes::subscribe::handle)
        .delete_async("/:topic/messages", routes::poll::delete)
        .delete_async("/:topic/messages/:id", routes::poll::delete_one)
        .delete_async("/push/subscribe", routes::push::unsubscribe_all)
        .post_async("/:topic/push/subscribe", routes::push::subscribe)
        .delete_async("/:topic/push/subscribe", routes::push::unsubscribe)
        .run(req, env)
        .await?;
    // WebSocket upgrade responses (status 101) carry the protocol switch in
    // their headers — leave those alone. Everything else (JSON / plaintext)
    // gets the same baseline as static responses.
    if resp.status_code() != 101 {
        apply_security_headers(resp.headers())?;
    }
    Ok(resp)
}
