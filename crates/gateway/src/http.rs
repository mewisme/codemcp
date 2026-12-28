//! Local Streamable HTTP ingress: loopback only, bearer-authenticated, DNS-rebinding protected.
//!
//! The listener is deliberately not configurable to a non-loopback address: exposing the gateway beyond this machine
//! is the job of the tunnel ingresses, which authenticate their own principal and use the same dispatcher.

use crate::endpoint::tokens_equal;
use crate::tokens::{Connection, SECRET_PREFIX, TokenStore};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Router, extract::DefaultBodyLimit};
use codemcp_mcp::{HeaderView, Ingress, MAX_REQUEST_BYTES, McpServer};
use codemcp_protocol::Category;
use std::borrow::Cow;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

/// Principal id of the holder of the local MCP token.
pub const LOCAL_PRINCIPAL: &str = "local-token";

/// Principal id of an unauthenticated loopback caller while the owner has switched the local endpoint to no-auth.
pub const LOCAL_NONE_PRINCIPAL: &str = "local-none";

#[derive(Clone)]
struct AppState {
    server: Arc<McpServer>,
    /// The rotating system token of this listener.
    token: Arc<String>,
    tokens: Arc<TokenStore>,
    port: u16,
    no_auth: Arc<AtomicBool>,
    /// Cleared when the listener is stopped: connections that outlive it (keep-alive) are refused from then on.
    alive: Arc<AtomicBool>,
}

impl AppState {
    /// Who the request is and what it may use: a managed token, the system token while it is accepted, or (only in
    /// no-auth mode and only without any credential) the anonymous local caller.
    fn caller(&self, headers: &HeaderMap) -> Result<Caller, Response> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                -32603,
                "unavailable",
            ));
        }
        if self.no_auth.load(Ordering::SeqCst) && !headers.contains_key(header::AUTHORIZATION) {
            return Ok(Caller::full(LOCAL_NONE_PRINCIPAL));
        }
        let presented = match credential(headers) {
            Credential::Bearer(p) => p,
            Credential::Missing => return Err(unauthenticated(None, None)),
            Credential::Invalid => return Err(invalid_request(None)),
        };
        let caller = if presented.starts_with(SECRET_PREFIX) {
            self.tokens
                .authenticate(presented, Connection::Local)
                .map(|g| Caller {
                    id: g.principal.into(),
                    scopes: Some(g.scopes),
                })
        } else {
            (tokens_equal(presented, &self.token) && self.tokens.legacy_accepted()).then(|| {
                self.tokens.legacy_used();
                Caller::full(LOCAL_PRINCIPAL)
            })
        };
        caller.ok_or_else(|| unauthenticated(Some("invalid_token"), None))
    }
}

/// An authenticated request of the loopback listener.
struct Caller {
    id: Cow<'static, str>,
    scopes: Option<Vec<Category>>,
}

impl Caller {
    fn full(id: &'static str) -> Self {
        Self {
            id: id.into(),
            scopes: None,
        }
    }
}

/// A running listener.
pub struct HttpIngress {
    /// Address actually bound (always loopback).
    pub addr: SocketAddr,
    alive: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

impl HttpIngress {
    /// Stops accepting connections and refuses requests on connections that are still open.
    pub fn stop(&self) {
        self.alive.store(false, Ordering::SeqCst);
        self.task.abort();
    }

    /// Stops and waits until the listener socket is closed.
    pub async fn stop_and_wait(self) {
        self.alive.store(false, Ordering::SeqCst);
        self.task.abort();
        let _ = self.task.await;
    }

    /// URL of the MCP endpoint.
    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/mcp", self.addr.port())
    }
}

/// Binds `127.0.0.1:port` (0 = ephemeral) and serves `/mcp`. While `no_auth` is set (the owner's explicit,
/// runtime-only choice) a request without any `Authorization` header is accepted as [`LOCAL_NONE_PRINCIPAL`].
pub async fn serve(
    server: Arc<McpServer>,
    token: String,
    tokens: Arc<TokenStore>,
    port: u16,
    no_auth: Arc<AtomicBool>,
) -> std::io::Result<HttpIngress> {
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).await?;
    let addr = listener.local_addr()?;
    let alive = Arc::new(AtomicBool::new(true));
    let state = AppState {
        server,
        token: Arc::new(token),
        tokens,
        port: addr.port(),
        no_auth,
        alive: Arc::clone(&alive),
    };
    let app = Router::new()
        .route(
            "/mcp",
            post(post_mcp)
                .get(method_not_allowed)
                .delete(delete_session),
        )
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .with_state(state);
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Ok(HttpIngress { addr, alive, task })
}

pub(crate) fn json_error(status: StatusCode, code: i64, message: &str) -> Response {
    let body = serde_json::json!({"jsonrpc": "2.0", "id": null, "error": {"code": code, "message": message}});
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

/// `Host` must be a loopback name on our port and `Origin`, when sent, a loopback name on any port; anything else
/// is a DNS-rebinding attempt.
fn guard_origin(headers: &HeaderMap, port: u16) -> Result<(), Response> {
    let forbidden = || json_error(StatusCode::FORBIDDEN, -32600, "forbidden origin");
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(forbidden)?;
    let allowed_hosts = [
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
    ];
    if !allowed_hosts.iter().any(|h| h.eq_ignore_ascii_case(host)) {
        return Err(forbidden());
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        let origin = origin.to_str().map_err(|_| forbidden())?;
        let rest = origin
            .strip_prefix("http://")
            .or_else(|| origin.strip_prefix("https://"))
            .ok_or_else(forbidden)?;
        let host_only = rest
            .rsplit_once(':')
            .filter(|(_, p)| p.chars().all(|c| c.is_ascii_digit()))
            .map_or(rest, |(h, _)| h);
        if !matches!(
            host_only.to_ascii_lowercase().as_str(),
            "127.0.0.1" | "localhost" | "[::1]"
        ) {
            return Err(forbidden());
        }
    }
    Ok(())
}

/// What a request presents in `Authorization`.
pub(crate) enum Credential<'a> {
    /// No bearer credential (no header, or another scheme).
    Missing,
    /// One well-formed bearer credential; its type is decided by verifying it.
    Bearer(&'a str),
    /// More than one credential, or a malformed one: refused before anything is verified.
    Invalid,
}

pub(crate) fn credential(headers: &HeaderMap) -> Credential<'_> {
    let mut all = headers.get_all(header::AUTHORIZATION).iter();
    let Some(first) = all.next() else {
        return Credential::Missing;
    };
    if all.next().is_some() {
        return Credential::Invalid;
    }
    let Ok(value) = first.to_str() else {
        return Credential::Invalid;
    };
    let (scheme, token) = value.split_once(' ').unwrap_or((value, ""));
    // The scheme name is case-insensitive (RFC 9110 §11.1).
    if !scheme.eq_ignore_ascii_case("bearer") {
        return Credential::Missing;
    }
    let token = token.trim();
    if token.is_empty() || token.contains(char::is_whitespace) {
        return Credential::Invalid;
    }
    Credential::Bearer(token)
}

fn challenge(mut r: Response, value: &str) -> Response {
    if let Ok(v) = HeaderValue::from_str(value) {
        r.headers_mut().insert(header::WWW_AUTHENTICATE, v);
    }
    r
}

/// The `WWW-Authenticate` value: `error` when a credential was judged, `metadata` when OAuth can be discovered.
fn bearer_challenge(error: Option<&str>, metadata: Option<&str>) -> String {
    let mut params = Vec::new();
    if let Some(e) = error {
        params.push(format!("error=\"{e}\""));
    }
    if let Some(m) = metadata {
        params.push(format!("resource_metadata=\"{m}\""));
    }
    if params.is_empty() {
        "Bearer".to_owned()
    } else {
        format!("Bearer {}", params.join(", "))
    }
}

/// 401: no credential (`error` is `None`) or one that was rejected.
pub(crate) fn unauthenticated(error: Option<&str>, metadata: Option<&str>) -> Response {
    challenge(
        json_error(StatusCode::UNAUTHORIZED, -32600, "authentication required"),
        &bearer_challenge(error, metadata),
    )
}

/// 400: the request itself is wrong, whatever its credential would have been.
pub(crate) fn invalid_request(metadata: Option<&str>) -> Response {
    challenge(
        json_error(StatusCode::BAD_REQUEST, -32600, "invalid authorization"),
        &bearer_challenge(Some("invalid_request"), metadata),
    )
}

/// 403: a valid credential that may use nothing here.
pub(crate) fn insufficient_scope() -> Response {
    challenge(
        json_error(StatusCode::FORBIDDEN, -32600, "insufficient scope"),
        &bearer_challenge(Some("insufficient_scope"), None),
    )
}

pub(crate) fn hdr<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

async fn method_not_allowed() -> Response {
    let mut r = json_error(StatusCode::METHOD_NOT_ALLOWED, -32600, "use POST");
    r.headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static("POST, DELETE"));
    r
}

async fn delete_session(State(st): State<AppState>, headers: HeaderMap) -> Response {
    let caller = match guard_origin(&headers, st.port).and_then(|()| st.caller(&headers)) {
        Ok(p) => p,
        Err(r) => return r,
    };
    match hdr(&headers, "mcp-session-id") {
        Some(id) if st.server.end_session(id, &caller.id) => StatusCode::NO_CONTENT.into_response(),
        _ => json_error(StatusCode::NOT_FOUND, -32001, "unknown session"),
    }
}

async fn post_mcp(State(st): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    // Origin first (cheap, unauthenticated), then the bearer token, then anything that parses the body.
    let caller = match guard_origin(&headers, st.port).and_then(|()| st.caller(&headers)) {
        Ok(p) => p,
        Err(r) => return r,
    };
    dispatch(
        &st.server,
        &Principal {
            id: &caller.id,
            transport: "local-http",
            scopes: caller.scopes.as_deref(),
        },
        &headers,
        &body,
    )
    .await
}

/// Who is calling and what they may use; produced by an ingress after it authenticated the request.
pub struct Principal<'a> {
    /// Stable principal id.
    pub id: &'a str,
    /// Ingress name (metadata only).
    pub transport: &'a str,
    /// Allowed tool categories (`None` = all).
    pub scopes: Option<&'a [codemcp_protocol::Category]>,
}

/// Shared tail of every HTTP ingress: framing checks, then the one MCP dispatcher, then the reply mapping.
pub async fn dispatch(
    server: &McpServer,
    who: &Principal<'_>,
    headers: &HeaderMap,
    body: &[u8],
) -> Response {
    let ct_ok = hdr(headers, "content-type")
        .is_some_and(|c| c.to_ascii_lowercase().starts_with("application/json"));
    if !ct_ok {
        return json_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            -32600,
            "Content-Type must be application/json",
        );
    }
    let ing = Ingress {
        caller: who.id,
        transport: who.transport,
        session: hdr(headers, "mcp-session-id"),
        headers: HeaderView {
            protocol_version: hdr(headers, "mcp-protocol-version"),
            method: hdr(headers, "mcp-method"),
            name: hdr(headers, "mcp-name"),
        },
        require_mirrored_headers: true,
        scopes: who.scopes,
    };
    let reply = server.handle(&ing, body).await;
    let status = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut resp = match reply.body {
        Some(b) => (
            status,
            [(header::CONTENT_TYPE, "application/json")],
            b.to_string(),
        )
            .into_response(),
        None => status.into_response(),
    };
    if let Some(sid) = reply.session_id
        && let Ok(v) = HeaderValue::from_str(&sid)
    {
        resp.headers_mut().insert("mcp-session-id", v);
    }
    resp
}
