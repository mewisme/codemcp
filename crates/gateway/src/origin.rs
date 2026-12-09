//! Origin listener behind a Cloudflare tunnel. It speaks the same MCP over HTTP as the local listener and calls the
//! same dispatcher; what differs is only how the caller is authenticated and which tool categories it may use.
//!
//! Defence in depth: `cloudflared` connects from loopback, so network position proves nothing. Every request must
//! carry its own proof (a verified Cloudflare Access assertion, or the Quick Tunnel bearer token), the `Host` must be
//! the tunnel's public name (misrouted or rebinding traffic is refused) and a browser `Origin` must be allow-listed.

use crate::endpoint::tokens_equal;
use crate::http::{Principal, dispatch, hdr, json_error};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use axum::routing::post;
use axum::{Router, extract::DefaultBodyLimit};
use codemcp_cloudflare::{AccessError, AccessVerifier};
use codemcp_mcp::{MAX_REQUEST_BYTES, McpServer};
use codemcp_protocol::Category;
use std::sync::Arc;

/// How callers prove who they are.
pub enum OriginAuth {
    /// Cloudflare Access: a signed assertion in `Cf-Access-Jwt-Assertion`; `hostname` is the public name.
    Access {
        /// Verifier for the team's assertions.
        verifier: Arc<AccessVerifier>,
        /// Public hostname routed to this origin.
        hostname: String,
    },
}

/// Listener settings.
pub struct OriginConfig {
    /// Authentication scheme.
    pub auth: OriginAuth,
    /// Tool categories this origin may expose.
    pub scopes: Vec<Category>,
    /// Browser origins allowed in addition to the tunnel's own hostname.
    pub allowed_origins: Vec<String>,
    /// Transport label shown to the dispatcher.
    pub transport: &'static str,
}

struct State_ {
    server: Arc<McpServer>,
    cfg: OriginConfig,
}

    let st = Arc::new(State_ { server, cfg });
        .route("/mcp", post(handle))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
}

fn host_only(h: &str) -> &str {
    h.rsplit_once(':')
        .filter(|(_, p)| p.chars().all(|c| c.is_ascii_digit()))
        .map_or(h, |(a, _)| a)
}

fn host_ok(auth: &OriginAuth, host: &str) -> bool {
    let h = host_only(host).to_ascii_lowercase();
    match auth {
        OriginAuth::Access { hostname, .. } => h == hostname.to_ascii_lowercase(),
    }
}

fn origin_ok(cfg: &OriginConfig, headers: &HeaderMap, host: &str) -> bool {
    let Some(o) = headers.get(header::ORIGIN) else {
        return true;
    };
    let Ok(o) = o.to_str() else { return false };
    o == format!("https://{}", host_only(host)) || cfg.allowed_origins.iter().any(|a| a == o)
}

fn unauthorized(msg: &str) -> Response {
    let mut r = json_error(StatusCode::UNAUTHORIZED, -32600, msg);
    r.headers_mut()
        .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    r
}

async fn handle(State(st): State<Arc<State_>>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(host) = hdr(&headers, "host") else {
        return json_error(StatusCode::FORBIDDEN, -32600, "forbidden host");
    };
    if !host_ok(&st.cfg.auth, host) {
        return json_error(StatusCode::FORBIDDEN, -32600, "forbidden host");
    }
    if !origin_ok(&st.cfg, &headers, host) {
        return json_error(StatusCode::FORBIDDEN, -32600, "forbidden origin");
    }
    let principal = match &st.cfg.auth {
        OriginAuth::Access { verifier, .. } => {
            let token = hdr(&headers, "cf-access-jwt-assertion").unwrap_or("");
            match verifier.verify(token).await {
                Ok(id) => id.principal,
                Err(AccessError::NotAllowed) => {
                    return json_error(StatusCode::FORBIDDEN, -32600, "caller is not authorized");
                }
                Err(AccessError::KeysUnavailable) => {
                    return json_error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        -32603,
                        "authentication is temporarily unavailable",
                    );
                }
                Err(_) => return unauthorized("authentication required"),
            }
        }
            let presented = hdr(&headers, "authorization").and_then(|v| v.strip_prefix("Bearer "));
            if !presented.is_some_and(|p| tokens_equal(p, expected)) {
                return unauthorized("authentication required");
            }
            "quick-tunnel".to_owned()
        }
    };
    dispatch(
        &st.server,
        &Principal {
            id: &principal,
            transport: st.cfg.transport,
            scopes: Some(&st.cfg.scopes),
        },
        &headers,
        &body,
    )
    .await
}
