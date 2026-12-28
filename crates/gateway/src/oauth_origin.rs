//! The OAuth-protected MCP origin: resource server (`/mcp`) plus the authorization server endpoints, on one loopback
//! listener that a tunnel or reverse proxy publishes under the owner's stable https name.
//!
//! Defence in depth: the listener only ever sees loopback peers behind a proxy, so network position proves nothing.
//! Every request is Host-checked against the configured public name (never `X-Forwarded-*`), `/mcp` needs a verified
//! access token minted by this issuer for this resource, and browser-facing pages carry a strict CSP.

use crate::http::{Principal, dispatch, hdr, invalid_request, json_error};
use crate::hub::Hub;
use axum::Router;
use axum::body::Body;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use codemcp_mcp::{MAX_REQUEST_BYTES, McpServer};
use codemcp_oauth::{
    AuthorizeError, AuthorizeParams, BrowserBinding, BrowserPoll, OAuthServer, TokenResult,
    VerifyError, consent_code,
};
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

/// Largest form or JSON body accepted by the authorization server endpoints.
const MAX_SMALL_BODY: usize = 8 * 1024;
/// Largest accepted authorization query string.
const MAX_QUERY: usize = 8 * 1024;
/// Prefix of the per-flow cookie that binds the waiting browser to its pending consent.
const BIND_COOKIE: &str = "cm_oauth_bind_";
/// Entries kept in the principal -> workspace cache before it is rebuilt from the next verified requests.
const MAX_BINDINGS: usize = 4096;

/// Workspace identity each live grant (by principal id) was approved for. Filled by verified requests; a missing
/// entry means "deny".
#[derive(Clone, Default)]
pub struct Bindings(Arc<Mutex<HashMap<String, String>>>);

impl Bindings {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, String>> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Records the workspace the principal's grant is bound to (`None` forgets it).
    pub fn set(&self, principal: &str, workspace: Option<&str>) {
        let mut m = self.lock();
        match workspace {
            Some(w) => {
                if m.len() >= MAX_BINDINGS && !m.contains_key(principal) {
                    m.clear();
                }
                m.insert(principal.to_owned(), w.to_owned());
            }
            None => {
                m.remove(principal);
            }
        }
    }

    /// Workspace the principal's grant is bound to.
    pub fn get(&self, principal: &str) -> Option<String> {
        self.lock().get(principal).cloned()
    }

    /// Forgets one principal.
    pub fn forget(&self, principal: &str) {
        self.lock().remove(principal);
    }

    /// Forgets everything.
    pub fn clear(&self) {
        self.lock().clear();
    }
}

/// Everything the origin needs from its owner.
pub struct OriginParams {
    /// The authorization server and token verifier.
    pub server: Arc<OAuthServer>,
    /// The shared MCP dispatcher.
    pub mcp: Arc<McpServer>,
    /// The hub (consent goes through its windows).
    pub hub: Weak<Hub>,
    /// Lowercase public host name the `Host` header must carry.
    pub public_host: String,
    /// Port the public URL spells out (compared only when present).
    pub public_port: Option<u16>,
    /// Also accept `127.0.0.1:<port>` / `localhost:<port>` (development).
    pub dev_loopback: bool,
    /// The public URL is https (cookies get `Secure`).
    pub secure: bool,
    /// Principal -> workspace cache shared with the manager.
    pub bindings: Bindings,
}

struct State_ {
    p: OriginParams,
    local_port: u16,
    alive: Arc<AtomicBool>,
    authorize_path: String,
}

/// A bound OAuth origin.
pub struct OAuthOrigin {
    /// Loopback address the tunnel or proxy must forward to.
    pub addr: SocketAddr,
    alive: Arc<AtomicBool>,
    task: JoinHandle<()>,
    router: Router,
}

impl OAuthOrigin {
    /// The origin's request handling as an in-memory service, for transports that carry requests without a socket
    /// (the native Cloudflare tunnel). It shares the origin's state and stops answering when the origin is stopped.
    pub fn router(&self) -> Router {
        self.router.clone()
    }

    /// Stops the listener; requests on connections that are still open are refused from now on.
    pub async fn stop(self) {
        self.alive.store(false, Ordering::SeqCst);
        self.task.abort();
        let _ = self.task.await;
    }
}

/// What to do when the wanted loopback port is taken.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum BusyPort {
    /// Report it: the owner's proxy points at exactly that port.
    Fail,
    /// Listen on another port: nothing outside points at it.
    PickAnother,
}

/// Binds `127.0.0.1:port` (0 = ephemeral).
pub async fn serve(p: OriginParams, port: u16, busy: BusyPort) -> std::io::Result<OAuthOrigin> {
    let bind = |port| TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)));
    let listener = match bind(port).await {
        Err(_) if port != 0 && busy == BusyPort::PickAnother => bind(0).await?,
        r => r?,
    };
    let addr = listener.local_addr()?;
    let alive = Arc::new(AtomicBool::new(true));
    let path_of = |name: &str| {
        let ep = p.server.authorization_server_metadata()[name]
            .as_str()
            .and_then(|u| url::Url::parse(u).ok())
            .map(|u| u.path().to_owned());
        ep.unwrap_or_default()
    };
    let (authorize, token, register, revoke) = (
        path_of("authorization_endpoint"),
        path_of("token_endpoint"),
        path_of("registration_endpoint"),
        path_of("revocation_endpoint"),
    );
    let mut app: Router<Arc<State_>> = Router::new();
    for path in p.server.prm_paths() {
        app = app.route(&path, get(prm));
    }
    for path in p.server.as_metadata_paths() {
        app = app.route(&path, get(as_metadata));
    }
    app = app
        .route(&authorize, get(authorize_get))
        .route(&format!("{authorize}/status"), get(status_get))
        .route(&token, post(token_post))
        .route(&revoke, post(revoke_post))
        .route("/mcp", post(mcp_post).get(mcp_get).delete(mcp_delete));
    if !register.is_empty() {
        app = app.route(&register, post(register_post));
    }
    let st = Arc::new(State_ {
        p,
        local_port: addr.port(),
        alive: Arc::clone(&alive),
        authorize_path: authorize,
    });
    let app = app
        .layer(middleware::from_fn_with_state(Arc::clone(&st), guard))
        .with_state(st);
    let router = app.clone();
    let task = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    Ok(OAuthOrigin {
        addr,
        alive,
        task,
        router,
    })
}

fn split_host(h: &str) -> (String, Option<u16>) {
    let h = h.to_ascii_lowercase();
    match h.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => {
            (name.to_owned(), port.parse().ok())
        }
        _ => (h, None),
    }
}

fn host_ok(st: &State_, host: &str) -> bool {
    let (name, port) = split_host(host);
    if name == st.p.public_host && st.p.public_port.is_none_or(|p| Some(p) == port) {
        return true;
    }
    st.p.dev_loopback
        && matches!(name.as_str(), "127.0.0.1" | "localhost")
        && port == Some(st.local_port)
}

/// Runs before routing and before any body is read: stopped origin, then the Host check. The header is never echoed.
async fn guard(State(st): State<Arc<State_>>, req: Request, next: Next) -> Response {
    if !st.alive.load(Ordering::SeqCst) {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, -32603, "unavailable");
    }
    if !hdr(req.headers(), "host").is_some_and(|h| host_ok(&st, h)) {
        return json_error(StatusCode::FORBIDDEN, -32600, "forbidden host");
    }
    next.run(req).await
}

fn no_store(mut r: Response) -> Response {
    let h = r.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    r
}

fn json_body(status: u16, v: &Value) -> Response {
    no_store(
        (
            StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            [(header::CONTENT_TYPE, "application/json")],
            v.to_string(),
        )
            .into_response(),
    )
}

async fn prm(State(st): State<Arc<State_>>) -> Response {
    (
        [(header::CONTENT_TYPE, "application/json")],
        st.p.server.protected_resource_metadata().to_string(),
    )
        .into_response()
}

async fn as_metadata(State(st): State<Arc<State_>>) -> Response {
    (
        [(header::CONTENT_TYPE, "application/json")],
        st.p.server.authorization_server_metadata().to_string(),
    )
        .into_response()
}

// ---- MCP ---------------------------------------------------------------------------------------------------

fn categories(scopes: &[String]) -> Vec<Category> {
    scopes
        .iter()
        .filter_map(|s| match s.as_str() {
            "read" => Some(Category::Read),
            "write" => Some(Category::Write),
            "execute" => Some(Category::Execute),
            "network" => Some(Category::Network),
            "control" => Some(Category::Control),
            _ => None,
        })
        .collect()
}

fn with_challenge(mut r: Response, value: &str) -> Response {
    if let Ok(v) = HeaderValue::from_str(value) {
        r.headers_mut().insert(header::WWW_AUTHENTICATE, v);
    }
    r
}

fn unauthorized(st: &State_, e: &VerifyError) -> Response {
    // Not a verdict on the token: a challenge would make the client discard a good grant.
    if *e == VerifyError::Unavailable {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            -32603,
            "the token store is unavailable",
        );
    }
    let error = match e {
        VerifyError::Missing => None,
        _ => Some("invalid_token"),
    };
    with_challenge(
        json_error(StatusCode::UNAUTHORIZED, -32600, "authentication required"),
        &st.p.server.www_authenticate_unauthorized(error),
    )
}

/// Verifies the bearer token of a request before anything else is looked at.
fn verify(st: &State_, headers: &HeaderMap) -> Result<codemcp_oauth::VerifiedToken, Response> {
    if headers.get_all(header::AUTHORIZATION).iter().count() > 1 {
        return Err(invalid_request(Some(&st.p.server.prm_url())));
    }
    let token = match headers.get(header::AUTHORIZATION) {
        None => "",
        Some(v) => v
            .to_str()
            .ok()
            .and_then(|v| v.split_once(' '))
            .filter(|(scheme, t)| scheme.eq_ignore_ascii_case("bearer") && !t.trim().is_empty())
            .map_or("\0", |(_, t)| t.trim()),
    };
    let t =
        st.p.server
            .verify_access_token(token, None)
            .map_err(|e| unauthorized(st, &e))?;
    st.p.bindings.set(
        &t.principal,
        t.workspace.as_ref().map(|w| w.identity.as_str()),
    );
    Ok(t)
}

/// The category a `tools/call` in `body` needs, when the token does not carry it.
fn missing_scope(mcp: &McpServer, body: &[u8], have: &[Category]) -> Option<Category> {
    let one = |mut m: Value| -> Option<Category> {
        if m.get("method").and_then(Value::as_str) != Some("tools/call") {
            return None;
        }
        let tool = mcp.call_target(m.get_mut("params")?.take())?;
        let category = mcp.registry().tool(&tool)?.category;
        (!have.contains(&category)).then_some(category)
    };
    match serde_json::from_slice(body).ok()? {
        Value::Array(items) => items.into_iter().find_map(one),
        message => one(message),
    }
}

async fn mcp_post(State(st): State<Arc<State_>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let token = match verify(&st, &parts.headers) {
        Ok(t) => t,
        Err(r) => {
            // What it asked for is unknown: the body of an unauthenticated request is not read.
            if let Some(hub) = st.p.hub.upgrade() {
                hub.catalogs.requested(
                    crate::client_catalogs::UNAUTHENTICATED,
                    "",
                    Some(i64::from(r.status().as_u16())),
                );
            }
            return r;
        }
    };
    let Ok(bytes) = axum::body::to_bytes(body, MAX_REQUEST_BYTES).await else {
        return json_error(StatusCode::PAYLOAD_TOO_LARGE, -32600, "request too large");
    };
    let scopes = categories(&token.scopes);
    if let Some(cat) = missing_scope(&st.p.mcp, &bytes, &scopes) {
        return with_challenge(
            json_error(StatusCode::FORBIDDEN, -32600, "insufficient scope"),
            &st.p
                .server
                .www_authenticate_insufficient_scope(&[cat.as_str()]),
        );
    }
    dispatch(
        &st.p.mcp,
        &Principal {
            id: &token.principal,
            transport: "oauth",
            scopes: Some(&scopes),
        },
        &parts.headers,
        &bytes,
    )
    .await
}

async fn mcp_get(State(st): State<Arc<State_>>, headers: HeaderMap) -> Response {
    if let Err(r) = verify(&st, &headers) {
        return r;
    }
    let mut r = json_error(StatusCode::METHOD_NOT_ALLOWED, -32600, "use POST");
    r.headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static("POST, DELETE"));
    r
}

async fn mcp_delete(State(st): State<Arc<State_>>, headers: HeaderMap) -> Response {
    let token = match verify(&st, &headers) {
        Ok(t) => t,
        Err(r) => return r,
    };
    match hdr(&headers, "mcp-session-id") {
        Some(id) if st.p.mcp.end_session(id, &token.principal) => {
            StatusCode::NO_CONTENT.into_response()
        }
        _ => json_error(StatusCode::NOT_FOUND, -32001, "unknown session"),
    }
}

// ---- browser pages -----------------------------------------------------------------------------------------

fn esc(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\'' => o.push_str("&#39;"),
            c => o.push(c),
        }
    }
    o
}

/// A static page; `code` is shown large under the message.
fn html(
    status: StatusCode,
    head: &str,
    title: &str,
    message: &str,
    code: Option<&str>,
) -> Response {
    let code = code.map_or_else(String::new, |c| {
        format!(
            "<p style=\"font:600 2rem ui-monospace,monospace;letter-spacing:.1em\">{}</p>",
            esc(c)
        )
    });
    let body = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">{head}<title>{}</title><style>body{{font:16px system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem}}</style></head><body><h1>{}</h1><p>{}</p>{code}</body></html>",
        esc(title),
        esc(title),
        esc(message)
    );
    let mut r = (
        status,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        body,
    )
        .into_response();
    let h = r.headers_mut();
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'none'",
        ),
    );
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    no_store(r)
}

fn error_page(status: StatusCode, message: &str) -> Response {
    html(status, "", "Authorization failed", message, None)
}

fn waiting_page(authorize_path: &str, id: &str) -> Response {
    let next: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
    let head = format!(
        "<meta http-equiv=\"refresh\" content=\"2;url={}/status?tx={}\">",
        esc(authorize_path),
        esc(&next)
    );
    html(
        StatusCode::OK,
        &head,
        "Waiting for approval in VS Code",
        "Approve this connection in your VS Code window, and only if it shows the same code. This page continues automatically.",
        Some(&consent_code(id)),
    )
}

fn redirect(url: &str) -> Response {
    match HeaderValue::from_str(url) {
        Ok(v) => {
            let mut r = StatusCode::FOUND.into_response();
            r.headers_mut().insert(header::LOCATION, v);
            no_store(r)
        }
        Err(_) => error_page(StatusCode::BAD_REQUEST, "The redirect target is not valid."),
    }
}

fn pairs(query: Option<&str>) -> Vec<(String, String)> {
    url::form_urlencoded::parse(query.unwrap_or("").as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

fn random_hex() -> Option<String> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).ok()?;
    Some(b.iter().map(|x| format!("{x:02x}")).collect())
}

fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|kv| kv.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.to_owned())
}

fn request_origin(headers: &HeaderMap) -> Option<String> {
    let from = |name: &str| {
        hdr(headers, name)
            .filter(|v| v.len() <= 512)
            .and_then(|v| url::Url::parse(v).ok())
            .filter(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
            .map(|u| u.origin().ascii_serialization())
    };
    from("origin").or_else(|| from("referer"))
}

async fn authorize_get(
    State(st): State<Arc<State_>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if uri.query().is_some_and(|q| q.len() > MAX_QUERY) {
        return error_page(StatusCode::URI_TOO_LONG, "The request is too large.");
    }
    let mut params = match AuthorizeParams::from_pairs(&pairs(uri.query())) {
        Ok(p) => p,
        Err(e) => return authorize_error(&e),
    };
    params.request_origin = request_origin(&headers);
    params.remote = Some(peer.ip().to_string());
    let Some(secret) = random_hex() else {
        return error_page(StatusCode::INTERNAL_SERVER_ERROR, "Please try again.");
    };
    let pending = match st
        .p
        .server
        .begin_authorization(params, BrowserBinding::from_secret(&secret))
        .await
    {
        Ok(p) => p,
        Err(e) => return authorize_error(&e),
    };
    let id = pending.id.clone();
    crate::oauth_manager::spawn_consent(st.p.hub.clone(), Arc::clone(&st.p.server), pending);
    let mut r = waiting_page(&st.authorize_path, &id);
    let cookie = format!(
        "{BIND_COOKIE}{id}={secret}; HttpOnly; SameSite=Lax; Path={}; Max-Age=300{}",
        st.authorize_path,
        if st.p.secure { "; Secure" } else { "" }
    );
    if let Ok(v) = HeaderValue::from_str(&cookie) {
        r.headers_mut().append(header::SET_COOKIE, v);
    }
    r
}

fn authorize_error(e: &AuthorizeError) -> Response {
    match e {
        AuthorizeError::Redirect { url, .. } => redirect(url),
        AuthorizeError::Page { error, description } => {
            let status = match error.as_str() {
                "temporarily_unavailable" => StatusCode::TOO_MANY_REQUESTS,
                "server_error" => StatusCode::INTERNAL_SERVER_ERROR,
                _ => StatusCode::BAD_REQUEST,
            };
            error_page(status, &format!("{error}: {description}"))
        }
    }
}

async fn status_get(State(st): State<Arc<State_>>, headers: HeaderMap, uri: Uri) -> Response {
    let invalid = || {
        error_page(
            StatusCode::BAD_REQUEST,
            "This authorization request is no longer valid. Start the connection again from the client.",
        )
    };
    let Some(tx) = pairs(uri.query())
        .into_iter()
        .find(|(k, _)| k == "tx")
        .map(|(_, v)| v)
        .filter(|v| !v.is_empty() && v.len() <= 128)
    else {
        return invalid();
    };
    let Some(secret) = cookie_value(&headers, &format!("{BIND_COOKIE}{tx}")) else {
        return invalid();
    };
    match st.p.server.poll_browser(&tx, &secret) {
        BrowserPoll::Waiting => waiting_page(&st.authorize_path, &tx),
        BrowserPoll::Redirect(u) | BrowserPoll::Denied(u) | BrowserPoll::Expired(u) => {
            let mut r = redirect(&u);
            let clear = format!(
                "{BIND_COOKIE}{tx}=; HttpOnly; SameSite=Lax; Path={}; Max-Age=0",
                st.authorize_path
            );
            if let Ok(v) = HeaderValue::from_str(&clear) {
                r.headers_mut().append(header::SET_COOKIE, v);
            }
            r
        }
        BrowserPoll::Unknown => invalid(),
    }
}

// ---- token, registration, revocation -----------------------------------------------------------------------

fn content_type_is(headers: &HeaderMap, want: &str) -> bool {
    hdr(headers, "content-type").is_some_and(|c| c.to_ascii_lowercase().starts_with(want))
}

async fn small_body(body: Body) -> Option<axum::body::Bytes> {
    axum::body::to_bytes(body, MAX_SMALL_BODY).await.ok()
}

fn oauth_error(status: u16, error: &str, description: &str) -> Response {
    json_body(
        status,
        &json!({"error": error, "error_description": description}),
    )
}

async fn form_of(req: Request) -> Result<Vec<(String, String)>, Response> {
    let (parts, body) = req.into_parts();
    if !content_type_is(&parts.headers, "application/x-www-form-urlencoded") {
        return Err(oauth_error(
            400,
            "invalid_request",
            "Content-Type must be application/x-www-form-urlencoded",
        ));
    }
    let Some(bytes) = small_body(body).await else {
        return Err(oauth_error(413, "invalid_request", "request too large"));
    };
    let mut form: Vec<(String, String)> = url::form_urlencoded::parse(&bytes)
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    apply_basic_auth(&parts.headers, &mut form)?;
    Ok(form)
}

/// RFC 6749 §2.3.1 `client_secret_basic`: folds the `Authorization: Basic` credentials into the form as
/// `client_id` and `client_secret`, so the server sees one shape. Sending credentials twice is refused.
fn apply_basic_auth(headers: &HeaderMap, form: &mut Vec<(String, String)>) -> Result<(), Response> {
    use base64::Engine as _;
    let Some(value) = hdr(headers, "authorization") else {
        return Ok(());
    };
    let Some(encoded) = value
        .split_once(' ')
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("basic"))
        .map(|(_, rest)| rest.trim())
    else {
        return Ok(());
    };
    let invalid = || oauth_error(401, "invalid_client", "malformed client credentials");
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .ok_or_else(invalid)?;
    let (id, secret) = decoded.split_once(':').ok_or_else(invalid)?;
    // Issued ids and secrets are unreserved characters only, so no percent-decoding is needed to match them.
    if form
        .iter()
        .any(|(k, _)| k == "client_id" || k == "client_secret")
    {
        return Err(oauth_error(
            400,
            "invalid_request",
            "client credentials must use one method",
        ));
    }
    form.push(("client_id".to_owned(), id.to_owned()));
    form.push(("client_secret".to_owned(), secret.to_owned()));
    Ok(())
}

async fn token_post(
    State(st): State<Arc<State_>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
) -> Response {
    let form = match form_of(req).await {
        Ok(f) => f,
        Err(r) => return r,
    };
    match st.p.server.token_with_remote(&form, &peer.ip().to_string()) {
        TokenResult::Ok(v) => json_body(200, &v),
        TokenResult::Err { status, body } => json_body(status, &body),
    }
}

async fn revoke_post(State(st): State<Arc<State_>>, req: Request) -> Response {
    let form = match form_of(req).await {
        Ok(f) => f,
        Err(r) => return r,
    };
    match st.p.server.revoke(&form) {
        Ok(revoked) => {
            // A refresh token revokes its whole grant: what that grant's principal controls must not outlive it.
            if let Some(g) = revoked {
                st.p.bindings.forget(&g.principal);
                if let Some(hub) = st.p.hub.upgrade() {
                    hub.on_principal_revoked(&g.principal);
                }
            }
            no_store(StatusCode::OK.into_response())
        }
        Err(e) => json_body(e.status(), &e.body()),
    }
}

async fn register_post(
    State(st): State<Arc<State_>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    if !content_type_is(&parts.headers, "application/json") {
        return oauth_error(
            400,
            "invalid_client_metadata",
            "Content-Type must be application/json",
        );
    }
    let Some(bytes) = small_body(body).await else {
        return oauth_error(413, "invalid_client_metadata", "request too large");
    };
    let Ok(doc) = serde_json::from_slice::<Value>(&bytes) else {
        return oauth_error(400, "invalid_client_metadata", "body must be JSON");
    };
    match st
        .p
        .server
        .register_client(doc, &peer.ip().to_string())
        .await
    {
        Ok(v) => json_body(201, &v),
        Err(e) => json_body(e.status(), &e.body()),
    }
}
