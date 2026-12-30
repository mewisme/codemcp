//! The OAuth-protected MCP origin over real HTTP: discovery, dynamic and metadata-document clients, owner consent
//! through a window, scoped calls, revocation, rotation, restarts and the ingress-mode safety rules. The editor window
//! is a labelled test double that answers `ui.oauth.consent` and `host.exec`; everything else is the product code.
#![allow(missing_docs)]

use crate::common::*;
use crate::support::{self, Double, KEY_A, Reply, enable_subagents_from};
use axum::Router;
use axum::routing::get;
use codemcp_gateway::config::Config;
use codemcp_gateway::origin::{OriginAuth, OriginConfig};
use codemcp_gateway::run::{Running, StartOptions};
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;
use url::Url;

// ---- the window double ---------------------------------------------------------------------------------------

#[derive(Clone)]
enum Act {
    Approve(Vec<&'static str>),
    Deny,
    WrongId,
    WrongToken,
    Silent,
    Gated(Arc<Mutex<mpsc::Receiver<()>>>, Box<Act>),
}

fn answer(act: &Act, p: &Value) -> Option<Value> {
    let (id, tok) = (p["consentId"].clone(), p["decisionToken"].clone());
    match act {
        Act::Approve(s) => {
            Some(json!({"consentId": id, "decisionToken": tok, "approve": true, "scopes": s}))
        }
        Act::Deny => {
            Some(json!({"consentId": id, "decisionToken": tok, "approve": false, "scopes": []}))
        }
        Act::WrongId => Some(
            json!({"consentId": "other", "decisionToken": tok, "approve": true, "scopes": ["read"]}),
        ),
        Act::WrongToken => Some(
            json!({"consentId": id, "decisionToken": "forged", "approve": true, "scopes": ["read"]}),
        ),
        Act::Silent => None,
        Act::Gated(rx, inner) => {
            let _ = rx.lock().unwrap().recv();
            answer(inner, p)
        }
    }
}

struct Script {
    default: Mutex<Act>,
    named: Mutex<HashMap<String, Act>>,
    seen: Mutex<Vec<Value>>,
    /// `ui.oauth.rebind` prompts this window received, and whether it approves them.
    rebinds: Mutex<Vec<Value>>,
    rebind_approves: std::sync::atomic::AtomicBool,
    /// Nobody looks at the rebind page.
    rebind_ignored: std::sync::atomic::AtomicBool,
    rebinds_withdrawn: std::sync::atomic::AtomicUsize,
}

impl Script {
    fn new(a: Act) -> Arc<Self> {
        Arc::new(Self {
            default: Mutex::new(a),
            named: Mutex::default(),
            seen: Mutex::default(),
            rebinds: Mutex::default(),
            rebind_approves: std::sync::atomic::AtomicBool::new(false),
            rebind_ignored: std::sync::atomic::AtomicBool::new(false),
            rebinds_withdrawn: std::sync::atomic::AtomicUsize::new(0),
        })
    }
    fn approve_rebinds(&self, yes: bool) {
        self.rebind_approves.store(yes, Ordering::SeqCst);
    }
    fn rebinds(&self) -> Vec<Value> {
        self.rebinds.lock().unwrap().clone()
    }
    fn set(&self, a: Act) {
        *self.default.lock().unwrap() = a;
    }
    fn name(&self, n: &str, a: Act) {
        self.named.lock().unwrap().insert(n.to_owned(), a);
    }
    fn seen(&self) -> Vec<Value> {
        self.seen.lock().unwrap().clone()
    }
}

fn gate(inner: Act) -> (mpsc::Sender<()>, Act) {
    let (tx, rx) = mpsc::channel();
    (tx, Act::Gated(Arc::new(Mutex::new(rx)), Box::new(inner)))
}

fn window(script: Arc<Script>) -> Responder {
    Arc::new(move |e| match e.method.as_deref() {
        Some("ui.oauth.consent") => {
            script.seen.lock().unwrap().push(e.payload.clone());
            let name = e.payload["client"]["display"].as_str().unwrap_or("");
            let act = script
                .named
                .lock()
                .unwrap()
                .get(name)
                .cloned()
                .unwrap_or_else(|| script.default.lock().unwrap().clone());
            answer(&act, &e.payload).map(Ok)
        }
        Some("ui.oauth.rebind") => {
            script.rebinds.lock().unwrap().push(e.payload.clone());
            if script.rebind_ignored.load(Ordering::SeqCst) {
                return None;
            }
            Some(Ok(json!({
                "requestId": e.payload["requestId"],
                "decisionToken": e.payload["decisionToken"],
                "approve": script.rebind_approves.load(Ordering::SeqCst),
            })))
        }
        Some("ui.oauth.rebind.withdraw") => {
            script.rebinds_withdrawn.fetch_add(1, Ordering::SeqCst);
            Some(Ok(json!({})))
        }
        Some("host.exec") => Some(Ok(json!({
            "content": [{"type": "text", "text": "ok"}],
            "structuredContent": {"tool": e.payload["tool"], "caller": e.payload["callerId"], "args": e.payload["args"]},
        }))),
        _ => None,
    })
}

// ---- the gateway under test ----------------------------------------------------------------------------------

struct Env {
    g: Running,
    dir: PathBuf,
    w: Client,
    script: Arc<Script>,
    http: reqwest::Client,
    base: String,
    issuer: String,
    mcp_url: String,
}

fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap()
}

async fn boot_with(
    cfg: Config,
    script: Arc<Script>,
    configure: Option<Value>,
    activate: bool,
) -> Env {
    let dir = cfg.state_dir.clone();
    let g = start(cfg).await.unwrap();
    boot_on(g, dir, script, configure, activate).await
}

async fn boot_on(
    g: Running,
    dir: PathBuf,
    script: Arc<Script>,
    configure: Option<Value>,
    activate: bool,
) -> Env {
    let responder = window(script.clone());
    boot_as(g, dir, script, responder, configure, activate).await
}

/// [`boot_on`] with a window that answers more than this suite's own double does.
async fn boot_as(
    g: Running,
    dir: PathBuf,
    script: Arc<Script>,
    responder: Responder,
    configure: Option<Value>,
    activate: bool,
) -> Env {
    let w = Client::connect(&dir, "wa", responder).await;
    w.register("/proj/a").await;
    if activate {
        let r = w.activate().await;
        assert!(r.error.is_none(), "{:?}", r.error);
    }
    if let Some(c) = configure {
        let r = w.request("oauth.configure", c).await;
        assert!(r.error.is_none(), "{:?}", r.error);
    }
    let st = w.request("oauth.status", json!({})).await.payload;
    Env {
        g,
        dir,
        w,
        script,
        http: http_client(),
        base: st["localOriginUrl"].as_str().unwrap_or("").to_owned(),
        issuer: st["issuer"].as_str().unwrap_or("").to_owned(),
        mcp_url: st["mcpUrl"].as_str().unwrap_or("").to_owned(),
    }
}

fn dev(scopes: &[&str]) -> Value {
    json!({"enabled": true, "devLoopback": true, "scopes": scopes})
}

async fn env(name: &str, scopes: &[&str], act: Act) -> Env {
    let dir = temp_state_dir(name);
    boot_with(cfg(&dir), Script::new(act), Some(dev(scopes)), true).await
}

impl Env {
    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    async fn get(&self, path: &str) -> reqwest::Response {
        self.http.get(self.url(path)).send().await.unwrap()
    }

    async fn post_form(&self, path: &str, form: &[(&str, &str)]) -> reqwest::Response {
        let mut s = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in form {
            s.append_pair(k, v);
        }
        self.http
            .post(self.url(path))
            .header("content-type", "application/x-www-form-urlencoded")
            .body(s.finish())
            .send()
            .await
            .unwrap()
    }

    async fn status(&self) -> Value {
        self.w.request("oauth.status", json!({})).await.payload
    }

    async fn mcp_at(
        &self,
        url: &str,
        headers: &[(&str, &str)],
        token: Option<&str>,
        method: &str,
        params: Value,
    ) -> reqwest::Response {
        let mut params = params;
        params["_meta"] = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28"});
        let mut r = self
            .http
            .post(url)
            .header("content-type", "application/json")
            .header("mcp-method", method)
            .header("mcp-protocol-version", "2026-07-28");
        if let Some(name) = params["name"].as_str() {
            r = r.header("mcp-name", name);
        }
        if let Some(t) = token {
            r = r.header("authorization", format!("Bearer {t}"));
        }
        for (k, v) in headers {
            r = r.header(*k, *v);
        }
        r.body(json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string())
            .send()
            .await
            .unwrap()
    }

    async fn mcp(&self, token: &str, method: &str, params: Value) -> reqwest::Response {
        self.mcp_at(&self.url("/mcp"), &[], Some(token), method, params)
            .await
    }

    async fn call(&self, token: &str, tool: &str, args: Value) -> reqwest::Response {
        self.mcp(
            token,
            "tools/call",
            json!({"name": tool, "arguments": args}),
        )
        .await
    }
}

// ---- an OAuth client -----------------------------------------------------------------------------------------

struct Reg {
    client_id: String,
    redirect: String,
}

struct Pkce {
    verifier: String,
    challenge: String,
}

fn pkce(seed: &str) -> Pkce {
    let verifier = format!("{seed}-{}", "v".repeat(43));
    Pkce {
        challenge: codemcp_oauth::pkce_challenge(&verifier),
        verifier,
    }
}

const CLAUDE_REDIRECT: &str = "https://claude.ai/api/mcp/auth_callback";

async fn register(e: &Env, name: &str) -> Reg {
    let r = e
        .http
        .post(e.url("/register"))
        .header("content-type", "application/json")
        .body(
            json!({"client_name": name, "redirect_uris": [CLAUDE_REDIRECT], "token_endpoint_auth_method": "none"})
                .to_string(),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 201);
    assert_eq!(r.headers()["cache-control"], "no-store");
    let v: Value = r.json().await.unwrap();
    Reg {
        client_id: v["client_id"].as_str().unwrap().to_owned(),
        redirect: CLAUDE_REDIRECT.to_owned(),
    }
}

struct Auth {
    tx: String,
    cookie: String,
}

async fn begin(
    e: &Env,
    reg: &Reg,
    scope: &str,
    pk: &Pkce,
    state: &str,
    extra: &[(&str, &str)],
) -> reqwest::Response {
    let mut s = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in [
        ("response_type", "code"),
        ("client_id", reg.client_id.as_str()),
        ("redirect_uri", reg.redirect.as_str()),
        ("code_challenge", pk.challenge.as_str()),
        ("code_challenge_method", "S256"),
        ("state", state),
        ("scope", scope),
        ("resource", e.mcp_url.as_str()),
    ] {
        s.append_pair(k, v);
    }
    for (k, v) in extra {
        s.append_pair(k, v);
    }
    e.get(&format!("/authorize?{}", s.finish())).await
}

fn auth_of(r: &reqwest::Response) -> Auth {
    let c = r.headers()[reqwest::header::SET_COOKIE].to_str().unwrap();
    let pair = c.split(';').next().unwrap().to_owned();
    let tx = pair
        .strip_prefix("cm_oauth_bind_")
        .unwrap()
        .split('=')
        .next()
        .unwrap()
        .to_owned();
    Auth { tx, cookie: pair }
}

async fn poll_with(e: &Env, tx: &str, cookie: Option<&str>) -> reqwest::Response {
    for _ in 0..400 {
        let mut r = e.http.get(e.url(&format!("/authorize/status?tx={tx}")));
        if let Some(c) = cookie {
            r = r.header("cookie", c);
        }
        let r = r.send().await.unwrap();
        if r.status() != 200 {
            return r;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("consent never resolved");
}

async fn poll(e: &Env, a: &Auth) -> reqwest::Response {
    poll_with(e, &a.tx, Some(&a.cookie)).await
}

fn loc(r: &reqwest::Response) -> Url {
    assert_eq!(r.status(), 302, "expected a redirect");
    Url::parse(r.headers()["location"].to_str().unwrap()).unwrap()
}

fn param(u: &Url, k: &str) -> Option<String> {
    u.query_pairs()
        .find(|(a, _)| a == k)
        .map(|(_, v)| v.into_owned())
}

async fn authorize(e: &Env, reg: &Reg, scope: &str, pk: &Pkce, state: &str) -> Url {
    let r = begin(e, reg, scope, pk, state, &[]).await;
    assert_eq!(r.status(), 200);
    let a = auth_of(&r);
    loc(&poll(e, &a).await)
}

async fn exchange(e: &Env, reg: &Reg, code: &str, pk: &Pkce) -> reqwest::Response {
    e.post_form(
        "/token",
        &[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", &reg.redirect),
            ("client_id", &reg.client_id),
            ("code_verifier", &pk.verifier),
            ("resource", &e.mcp_url),
        ],
    )
    .await
}

struct Tokens {
    access: String,
    refresh: String,
    reg: Reg,
}

async fn connect_client(e: &Env, name: &str, scope: &str) -> Tokens {
    let reg = register(e, name).await;
    let pk = pkce(name);
    let done = authorize(e, &reg, scope, &pk, "st").await;
    let code = param(&done, "code").unwrap_or_else(|| panic!("no code in {done}"));
    let r = exchange(e, &reg, &code, &pk).await;
    let st = r.status();
    let v: Value = r.json().await.unwrap();
    assert_eq!(st, 200, "{v}");
    Tokens {
        access: v["access_token"].as_str().unwrap().to_owned(),
        refresh: v["refresh_token"].as_str().unwrap().to_owned(),
        reg,
    }
}

async fn assert_denied(e: &Env, name: &str) {
    let reg = register(e, name).await;
    let done = authorize(e, &reg, "read", &pkce(name), "st").await;
    assert_eq!(
        param(&done, "error").as_deref(),
        Some("access_denied"),
        "{done}"
    );
    assert!(param(&done, "code").is_none());
    assert_eq!(param(&done, "state").as_deref(), Some("st"));
    assert_eq!(param(&done, "iss").as_deref(), Some(e.issuer.as_str()));
}

async fn eventually_async<F: FnMut() -> bool>(mut f: F, what: &str) {
    eventually(&mut f, what).await;
}

fn read_tools() -> Vec<String> {
    let mut v: Vec<String> = codemcp_gateway::tools::tools()
        .iter()
        .filter(|t| t.category == Category::Read)
        .map(|t| t.name.to_string())
        .collect();
    v.sort();
    v
}

// ---- discovery and unauthenticated behaviour -----------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn discovery_documents_have_the_exact_fields() {
    let e = env("oauth-disc", &["read"], Act::Deny).await;
    assert!(e.issuer.starts_with("http://127.0.0.1:"));
    assert_eq!(e.mcp_url, format!("{}/mcp", e.issuer));
    for path in [
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/oauth-protected-resource",
    ] {
        let r = e.get(path).await;
        assert_eq!(r.status(), 200);
        let v: Value = r.json().await.unwrap();
        assert_eq!(v["resource"], e.mcp_url);
        assert_eq!(v["authorization_servers"], json!([e.issuer]));
        assert_eq!(v["scopes_supported"], json!(["read"]));
        assert_eq!(v["bearer_methods_supported"], json!(["header"]));
    }
    for path in [
        "/.well-known/oauth-authorization-server",
        "/.well-known/openid-configuration",
    ] {
        let v: Value = e.get(path).await.json().await.unwrap();
        assert_eq!(v["issuer"], e.issuer);
        assert_eq!(
            v["authorization_endpoint"],
            format!("{}/authorize", e.issuer)
        );
        assert_eq!(v["token_endpoint"], format!("{}/token", e.issuer));
        assert_eq!(v["registration_endpoint"], format!("{}/register", e.issuer));
        assert_eq!(v["revocation_endpoint"], format!("{}/revoke", e.issuer));
        assert_eq!(v["code_challenge_methods_supported"], json!(["S256"]));
        assert_eq!(v["response_types_supported"], json!(["code"]));
        assert_eq!(
            v["token_endpoint_auth_methods_supported"],
            json!(["none", "client_secret_basic", "client_secret_post"])
        );
        assert_eq!(v["authorization_response_iss_parameter_supported"], true);
        assert_eq!(v["client_id_metadata_document_supported"], true);
    }
    // No CORS and no preflight answers: a browser page can never call these endpoints.
    let pre = e
        .http
        .request(reqwest::Method::OPTIONS, e.url("/mcp"))
        .header("origin", "https://evil.example")
        .header("access-control-request-method", "POST")
        .send()
        .await
        .unwrap();
    assert_ne!(pre.status(), 204);
    assert!(!pre.headers().contains_key("access-control-allow-origin"));
    assert_eq!(e.get("/token").await.status(), 405);
    assert_eq!(e.get("/nope").await.status(), 404);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_without_a_valid_oauth_token_is_401_before_any_parsing() {
    let e = env("oauth-401", &["read"], Act::Approve(vec!["read"])).await;
    let challenge =
        |r: &reqwest::Response| r.headers()["www-authenticate"].to_str().unwrap().to_owned();
    let prm = format!("{}/.well-known/oauth-protected-resource/mcp", e.issuer);
    // Garbage body, no credentials: 401 with the bare challenge, never a JSON-RPC parse error.
    let r = e
        .http
        .post(e.url("/mcp"))
        .header("content-type", "application/json")
        .body("{{{ not json")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 401);
    assert_eq!(challenge(&r), format!("Bearer resource_metadata=\"{prm}\""));
    let body: Value = r.json().await.unwrap();
    assert_eq!(body["error"]["code"], -32600);
    // Wrong content types are also answered by authentication first.
    let r = e
        .http
        .post(e.url("/mcp"))
        .header("content-type", "text/plain")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 401);

    let local: Value =
        serde_json::from_slice(&std::fs::read(e.dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let local_token = local["token"].as_str().unwrap().to_owned();
    let t = connect_client(&e, "Tokens", "read").await;
    // A cookie-less code, the local bearer token, a refresh token and garbage are all just invalid.
    for bad in [
        local_token.as_str(),
        t.refresh.as_str(),
        "cm_at_garbage",
        "x",
    ] {
        let r = e.call(bad, "workspace_info", json!({})).await;
        assert_eq!(r.status(), 401, "{bad}");
        assert!(challenge(&r).contains("error=\"invalid_token\""));
        assert!(challenge(&r).contains(&prm));
    }
    // Other schemes and malformed headers.
    let r = e
        .http
        .post(e.url("/mcp"))
        .header("authorization", "Basic abc")
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 401);
    // The valid token works, and GET/DELETE behave.
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        200
    );
    let r = e
        .http
        .get(e.url("/mcp"))
        .header("authorization", format!("Bearer {}", t.access))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 405);
    let r = e
        .http
        .delete(e.url("/mcp"))
        .header("authorization", format!("Bearer {}", t.access))
        .header("mcp-session-id", "nope")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 404);
    assert_eq!(
        e.http.delete(e.url("/mcp")).send().await.unwrap().status(),
        401
    );
    e.g.shutdown().await;
}

// ---- the full flow -------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn full_flow_scoped_calls_rotation_and_revocation() {
    let e = env("oauth-flow", &["read", "write"], Act::Approve(vec!["read"])).await;
    let reg = register(&e, "Claude").await;
    let pk = pkce("flow");

    // authorize -> waiting page with the strict headers and a cookie bound to this flow
    let r = begin(&e, &reg, "read", &pk, "xyz", &[]).await;
    assert_eq!(r.status(), 200);
    let h = r.headers().clone();
    assert_eq!(
        h["content-security-policy"],
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'none'"
    );
    assert_eq!(h["x-frame-options"], "DENY");
    assert_eq!(h["referrer-policy"], "no-referrer");
    assert_eq!(h["x-content-type-options"], "nosniff");
    assert_eq!(h["cache-control"], "no-store");
    let cookie_line = h[reqwest::header::SET_COOKIE].to_str().unwrap().to_owned();
    for part in ["HttpOnly", "SameSite=Lax", "Path=/authorize", "Max-Age=300"] {
        assert!(cookie_line.contains(part), "{cookie_line}");
    }
    assert!(!cookie_line.contains("Secure"), "plain http dev origin");
    let a = auth_of(&r);
    let page = r.text().await.unwrap();
    assert!(page.contains("Waiting for approval in VS Code"));
    assert!(page.contains(&format!(
        "http-equiv=\"refresh\" content=\"2;url=/authorize/status?tx={}\"",
        a.tx
    )));
    assert!(!page.to_lowercase().contains("<script"));

    // the fake window approves; the browser gets the redirect exactly once
    let done = loc(&poll(&e, &a).await);
    assert!(done.as_str().starts_with(&reg.redirect));
    assert_eq!(param(&done, "state").as_deref(), Some("xyz"));
    assert_eq!(param(&done, "iss").as_deref(), Some(e.issuer.as_str()));
    let code = param(&done, "code").unwrap();
    assert_eq!(poll(&e, &a).await.status(), 400, "delivered once");
    // a code is not a bearer token
    assert_eq!(
        e.call(&code, "workspace_info", json!({})).await.status(),
        401
    );

    let r = exchange(&e, &reg, &code, &pk).await;
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()["cache-control"], "no-store");
    assert!(
        r.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/json")
    );
    let tok: Value = r.json().await.unwrap();
    assert_eq!(tok["token_type"], "Bearer");
    assert_eq!(tok["scope"], "read");
    let (access, refresh) = (
        tok["access_token"].as_str().unwrap().to_owned(),
        tok["refresh_token"].as_str().unwrap().to_owned(),
    );

    // tools/list is scoped to the granted category
    let list: Value = e
        .mcp(&access, "tools/list", json!({}))
        .await
        .json()
        .await
        .unwrap();
    let mut names: Vec<String> = list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect();
    names.sort();
    assert_eq!(names, read_tools());

    // a read call reaches the fake host as the grant's own principal
    let r = e.call(&access, "read_file", json!({"path": "a.txt"})).await;
    assert_eq!(r.status(), 200);
    let v: Value = r.json().await.unwrap();
    assert_eq!(v["result"]["isError"], false, "{v}");
    let caller = v["result"]["structuredContent"]["caller"].as_str().unwrap();
    assert!(
        caller.starts_with("oauth:") && caller.len() == 22,
        "{caller}"
    );
    assert_eq!(e.w.exec_seen.load(Ordering::Relaxed), 1);

    // a write call with a read-only token never reaches dispatch
    let r = e
        .call(
            &access,
            "write_file",
            json!({"path": "a.txt", "content": "x"}),
        )
        .await;
    assert_eq!(r.status(), 403);
    let ch = r.headers()["www-authenticate"].to_str().unwrap().to_owned();
    assert!(
        ch.contains("error=\"insufficient_scope\"") && ch.contains("scope=\"write\""),
        "{ch}"
    );
    assert_eq!(
        e.w.exec_seen.load(Ordering::Relaxed),
        1,
        "nothing reached the host"
    );
    // batches cannot smuggle it either
    let r = e
        .http
        .post(e.url("/mcp"))
        .header("authorization", format!("Bearer {access}"))
        .header("content-type", "application/json")
        .body(
            json!([{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"write_file","arguments":{}}}])
                .to_string(),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 403);
    assert_eq!(e.w.exec_seen.load(Ordering::Relaxed), 1);

    // administration: no secrets anywhere
    let st = e.status().await;
    assert_eq!(st["grants"], json!({"active": 1, "total": 1}));
    let grants = e.w.request("oauth.grants", json!({})).await.payload;
    assert_eq!(grants["total"], 1);
    assert_eq!(grants["grants"][0]["clientDisplay"], "Claude");
    assert_eq!(grants["grants"][0]["scopes"], json!(["read"]));
    assert_eq!(grants["grants"][0]["status"], "active");
    assert_eq!(grants["grants"][0]["identity"], "dynamic");
    for blob in [st.to_string(), grants.to_string()] {
        for secret in [&access, &refresh, &code] {
            assert!(!blob.contains(secret.as_str()));
        }
    }

    // refresh rotation; reuse of the old refresh token revokes the grant
    let r = e
        .post_form(
            "/token",
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", &refresh),
                ("client_id", &reg.client_id),
            ],
        )
        .await;
    assert_eq!(r.status(), 200);
    let rot: Value = r.json().await.unwrap();
    let (access2, refresh2) = (
        rot["access_token"].as_str().unwrap().to_owned(),
        rot["refresh_token"].as_str().unwrap().to_owned(),
    );
    assert_ne!(refresh2, refresh);
    assert_eq!(
        e.call(&access2, "workspace_info", json!({})).await.status(),
        200
    );
    let r = e
        .post_form(
            "/token",
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", &refresh),
                ("client_id", &reg.client_id),
            ],
        )
        .await;
    assert_eq!(r.status(), 400);
    assert_eq!(r.json::<Value>().await.unwrap()["error"], "invalid_grant");
    assert_eq!(
        e.call(&access2, "workspace_info", json!({})).await.status(),
        401,
        "reuse revoked the whole grant"
    );

    // owner revocation over IPC is immediate and idempotent
    let t = connect_client(&e, "Second", "read").await;
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        200
    );
    let list =
        e.w.request("oauth.grants", json!({"limit": 1}))
            .await
            .payload;
    assert_eq!(list["grants"].as_array().unwrap().len(), 1);
    assert_eq!(list["total"], 2);
    let gid = e.w.request("oauth.grants", json!({})).await.payload["grants"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["clientDisplay"] == "Second")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // The gateway must never delete an active authorization record.
    let pre =
        e.w.request("oauth.deleteRevoked", json!({"grantId": gid}))
            .await;
    assert_eq!(pre.payload["deleted"], false);
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        200
    );
    let rv = e.w.request("oauth.revoke", json!({"grantId": gid})).await;
    assert_eq!(rv.payload["revoked"], true);
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        401
    );
    let rv = e.w.request("oauth.revoke", json!({"grantId": gid})).await;
    assert_eq!(rv.payload["revoked"], false);
    let deleted =
        e.w.request("oauth.deleteRevoked", json!({"grantId": gid}))
            .await;
    assert_eq!(deleted.payload["deleted"], true);
    assert_eq!(
        e.w.request("oauth.deleteRevoked", json!({"grantId": gid}))
            .await
            .payload["deleted"],
        false
    );
    assert!(
        !e.w.request("oauth.grants", json!({})).await.payload["grants"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["id"].as_str() == Some(gid.as_str()))
    );
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        401
    );

    // RFC 7009 revocation by the client
    let t3 = connect_client(&e, "Third", "read").await;
    let r = e
        .post_form(
            "/revoke",
            &[("token", &t3.refresh), ("client_id", &t3.reg.client_id)],
        )
        .await;
    assert_eq!(r.status(), 200);
    assert_eq!(
        e.call(&t3.access, "workspace_info", json!({}))
            .await
            .status(),
        401
    );
    // a replayed authorization code is refused and takes the grant it produced down with it
    let reg5 = register(&e, "Replay").await;
    let pk5 = pkce("replay");
    let code5 = param(&authorize(&e, &reg5, "read", &pk5, "s").await, "code").unwrap();
    let first: Value = exchange(&e, &reg5, &code5, &pk5)
        .await
        .json()
        .await
        .unwrap();
    let first = first["access_token"].as_str().unwrap().to_owned();
    assert_eq!(
        e.call(&first, "workspace_info", json!({})).await.status(),
        200
    );
    assert_eq!(exchange(&e, &reg5, &code5, &pk5).await.status(), 400);
    assert_eq!(
        e.call(&first, "workspace_info", json!({})).await.status(),
        401
    );
    // revokeAll
    let t4 = connect_client(&e, "Fourth", "read").await;
    let n = e.w.request("oauth.revokeAll", json!({})).await.payload["revoked"]
        .as_u64()
        .unwrap();
    assert!(n >= 1);
    assert_eq!(
        e.call(&t4.access, "workspace_info", json!({}))
            .await
            .status(),
        401
    );
    assert_eq!(e.status().await["grants"]["active"], 0);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_step_up_challenge_names_the_scope_of_the_tool_execute_calls() {
    let e = env(
        "oauth-execute-scope",
        &["read", "write", "execute"],
        Act::Approve(vec!["read"]),
    )
    .await;
    let reader = connect_client(&e, "Reader", "read").await.access;
    e.script.set(Act::Approve(vec!["execute"]));
    let runner = connect_client(&e, "Runner", "execute").await.access;
    let through = |tool: &str, args: Value| json!({"action": "call", "tool": tool, "args": args});
    let write = || through("write_file", json!({"path": "a.txt", "content": "x"}));
    let mut reached = 0;
    for mode in ["code", "direct"] {
        let set = e.w.request("mcp.configure", json!({"mode": mode})).await;
        assert!(set.error.is_none(), "{set:?}");

        let r = e
            .call(
                &reader,
                "execute",
                through("read_file", json!({"path": "a.txt"})),
            )
            .await;
        assert_eq!(r.status(), 200, "{mode}");
        let v: Value = r.json().await.unwrap();
        assert_eq!(
            v["result"]["structuredContent"]["tool"], "read_file",
            "{mode}: {v}"
        );
        reached += 1;

        for (token, args, scope) in [
            (&reader, write(), "write"),
            (&runner, write(), "write"),
            (
                &reader,
                json!({"action": "run", "language": "js", "code": "1"}),
                "execute",
            ),
            (&reader, json!({"language": "js", "code": "1"}), "execute"),
        ] {
            let r = e.call(token, "execute", args.clone()).await;
            assert_eq!(r.status(), 403, "{mode} {args}");
            let ch = r.headers()["www-authenticate"].to_str().unwrap();
            assert!(
                ch.contains("insufficient_scope") && ch.contains(&format!("scope=\"{scope}\"")),
                "{mode} {args}: {ch}"
            );
        }
        // A call that names nothing usable gets the reason, not a request for more access.
        let r = e.call(&reader, "execute", json!({"action": "call"})).await;
        assert_eq!(r.status(), 200, "{mode}");
        assert_eq!(e.w.exec_seen.load(Ordering::Relaxed), reached, "{mode}");
    }
    e.g.shutdown().await;
}

// ---- consent -------------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn consent_payload_labels_dynamic_clients_and_never_leaks_the_decision_token() {
    let (release, act) = gate(Act::Approve(vec!["read"]));
    let e = env("oauth-dcr", &["read"], act).await;
    let reg = register(&e, "Claude").await;
    let pk = pkce("dcr");
    let r = begin(&e, &reg, "read", &pk, "s", &[]).await;
    let a = auth_of(&r);
    eventually_async(|| !e.script.seen().is_empty(), "consent request").await;
    let seen = e.script.seen();
    let p = &seen[0];
    assert_eq!(p["client"]["identity"], "dynamic");
    assert_eq!(p["client"]["display"], "Claude");
    assert_eq!(p["client"]["id"], reg.client_id);
    assert!(p["client"]["host"].is_null());
    assert_eq!(p["redirectUri"], CLAUDE_REDIRECT);
    assert_eq!(p["redirectHost"], "claude.ai");
    assert_eq!(p["redirectLoopback"], false);
    assert_eq!(p["scopesRequested"], json!(["read"]));
    assert_eq!(p["scopesAllowed"], json!(["read"]));
    assert_eq!(p["resource"], e.mcp_url);
    assert_eq!(p["issuer"], e.issuer);
    assert!(
        p["workspaceIdentity"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );
    assert!(p["generation"].as_u64().is_some());
    assert!(p["expiresAtUnixMs"].as_u64().is_some());
    let token = p["decisionToken"].as_str().unwrap().to_owned();

    // pending is visible, but never with the decision token
    let st = e.status().await;
    assert_eq!(st["pendingConsents"], 1);
    assert_eq!(st["state"], "awaiting_approval");
    assert!(!st.to_string().contains(&token));
    let info = e.w.request("gateway.info", json!({})).await.payload;
    assert!(!info.to_string().contains(&token));
    release.send(()).unwrap();
    let done = loc(&poll(&e, &a).await);
    assert!(param(&done, "code").is_some());
    assert_eq!(e.status().await["state"], "ready");
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_waiting_page_and_the_approval_request_show_the_same_code() {
    let e = env("oauth-code", &["read"], Act::Silent).await;
    let mut codes = Vec::new();
    for name in ["Mine", "Theirs"] {
        let reg = register(&e, name).await;
        let r = begin(&e, &reg, "read", &pkce(name), "s", &[]).await;
        let page = r.text().await.unwrap();
        eventually_async(|| e.script.seen().len() > codes.len(), "consent request").await;
        let seen = e.script.seen().pop().unwrap();
        assert_eq!(seen["client"]["display"], name);
        let code = seen["code"].as_str().unwrap().to_owned();
        assert!(page.contains(&code), "{code} is not on {page}");
        assert!(seen["startedAtUnixMs"].is_i64(), "{seen}");
        codes.push(code);
    }
    assert_ne!(codes[0], codes[1]);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_revocation_that_cannot_be_saved_is_an_error_and_still_cuts_the_client_off() {
    let e = env("oauth-revoke-full", &["read"], Act::Approve(vec!["read"])).await;
    let t = connect_client(&e, "Client", "read").await;
    let grants = e.w.request("oauth.grants", json!({})).await.payload;
    let id = grants["grants"][0]["id"].clone();
    // The same file as read-only pages of a full disk: the database refuses the write.
    let db = rusqlite::Connection::open(e.dir.join("oauth/oauth.db")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER full BEFORE UPDATE OF revoked_ms ON grants
         BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
    )
    .unwrap();
    for (method, payload) in [
        ("oauth.revoke", json!({"grantId": id})),
        ("oauth.revokeAll", json!({})),
    ] {
        let r = e.w.request(method, payload).await;
        assert!(
            r.error.expect(method).message.starts_with("storage:"),
            "{method}"
        );
        let r = e.call(&t.access, "workspace_info", json!({})).await;
        assert_eq!(r.status(), 401, "{method}");
    }
    assert_eq!(e.status().await["grants"]["active"], 0);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cimd_clients_are_labelled_with_their_verified_host() {
    let e = env("oauth-cimd", &["read"], Act::Approve(vec!["read"])).await;
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let cid = format!("http://127.0.0.1:{port}/client.json");
    let redirect = "http://127.0.0.1:55123/cb";
    let doc = json!({"client_id": cid, "client_name": "Local CIMD", "redirect_uris": [redirect], "token_endpoint_auth_method": "none"});
    let app = Router::new().route(
        "/client.json",
        get(move || {
            let d = doc.clone();
            async move { axum::Json(d) }
        }),
    );
    tokio::spawn(async move {
        let _ = axum::serve(l, app).await;
    });
    let reg = Reg {
        client_id: cid,
        redirect: redirect.to_owned(),
    };
    let done = authorize(&e, &reg, "read", &pkce("cimd"), "s").await;
    assert!(done.as_str().starts_with(redirect));
    assert!(param(&done, "code").is_some(), "{done}");
    let p = &e.script.seen()[0];
    assert_eq!(p["client"]["identity"], "cimd");
    assert_eq!(p["client"]["host"], "127.0.0.1");
    assert_eq!(p["client"]["display"], "Local CIMD");
    assert_eq!(p["redirectLoopback"], true);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forged_wrong_or_denied_consents_never_produce_a_grant() {
    let e = env("oauth-forged", &["read", "write"], Act::Deny).await;
    assert_denied(&e, "denied").await;
    for act in [
        Act::WrongId,
        Act::WrongToken,
        Act::Approve(vec!["admin"]), // not offered by this server
        Act::Approve(vec![]),
    ] {
        e.script.set(act);
        assert_denied(&e, "forged").await;
    }
    assert_eq!(e.status().await["grants"]["total"], 0);
    assert_eq!(
        e.w.request("oauth.grants", json!({})).await.payload["total"],
        0
    );
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn authorize_without_an_active_window_is_denied() {
    let dir = temp_state_dir("oauth-nowin");
    let e = boot_with(
        cfg(&dir),
        Script::new(Act::Approve(vec!["read"])),
        Some(dev(&["read"])),
        false,
    )
    .await;
    assert_denied(&e, "nobody home").await;
    assert!(e.script.seen().is_empty(), "no window was asked");
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn consent_after_a_workspace_switch_is_denied_and_grants_stay_bound() {
    let (release, act) = gate(Act::Approve(vec!["read"]));
    let e = env("oauth-switch", &["read"], act).await;
    let reg = register(&e, "Switcher").await;
    let r = begin(&e, &reg, "read", &pkce("sw"), "s", &[]).await;
    let a = auth_of(&r);
    eventually_async(|| !e.script.seen().is_empty(), "consent request").await;
    // another workspace takes over while the owner is still looking at the prompt
    let wb_script = Script::new(Act::Approve(vec!["read"]));
    let lease = e.g.hub.lease().unwrap();
    let r =
        e.w.request(
            "coordinator.deactivate",
            json!({"generation": lease.generation}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    let wb = Client::connect(&e.dir, "wb", window(wb_script)).await;
    wb.register("/proj/b").await;
    assert!(wb.activate().await.error.is_none());
    release.send(()).unwrap();
    let done = loc(&poll(&e, &a).await);
    assert_eq!(
        param(&done, "error").as_deref(),
        Some("access_denied"),
        "{done}"
    );
    assert!(param(&done, "code").is_none());

    // a grant approved for workspace B is refused once A is active again, and works again when B returns
    e.script.set(Act::Approve(vec!["read"]));
    let t = connect_client(&e, "Bound", "read").await;
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        200
    );
    let lease = e.g.hub.lease().unwrap();
    assert!(
        wb.request(
            "coordinator.deactivate",
            json!({"generation": lease.generation})
        )
        .await
        .error
        .is_none()
    );
    assert!(e.w.activate().await.error.is_none());
    let (before, before_b) = (
        e.w.exec_seen.load(Ordering::Relaxed),
        wb.exec_seen.load(Ordering::Relaxed),
    );
    let r = e
        .call(&t.access, "read_file", json!({"path": "a.txt"}))
        .await;
    let v: Value = r.json().await.unwrap();
    assert_eq!(
        v["result"]["structuredContent"]["error"]["code"], "WorkspaceChanged",
        "{v}"
    );
    assert_eq!(
        e.w.exec_seen.load(Ordering::Relaxed),
        before,
        "A never saw the call"
    );
    assert_eq!(
        wb.exec_seen.load(Ordering::Relaxed),
        before_b,
        "B never saw it either"
    );
    // back to B: allowed again
    let lease = e.g.hub.lease().unwrap();
    assert!(
        e.w.request(
            "coordinator.deactivate",
            json!({"generation": lease.generation})
        )
        .await
        .error
        .is_none()
    );
    assert!(wb.activate().await.error.is_none());
    let r = e
        .call(&t.access, "read_file", json!({"path": "a.txt"}))
        .await;
    let v: Value = r.json().await.unwrap();
    assert_eq!(v["result"]["isError"], false, "{v}");
    e.g.shutdown().await;
}

/// Moves the active workspace from the env's window to a second window on another folder.
async fn switch_to_b(e: &Env, script: Arc<Script>) -> Client {
    let lease = e.g.hub.lease().unwrap();
    let r =
        e.w.request(
            "coordinator.deactivate",
            json!({"generation": lease.generation}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    let wb = Client::connect(&e.dir, "wb", window(script)).await;
    wb.register("/proj/b").await;
    assert!(wb.activate().await.error.is_none());
    wb
}

async fn read_code(e: &Env, access: &str) -> Value {
    let r = e.call(access, "read_file", json!({"path": "a.txt"})).await;
    let v: Value = r.json().await.unwrap();
    v
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_grant_follows_the_owner_to_another_workspace_only_after_the_owner_approves() {
    let e = env("oauth-rebind-yes", &["read"], Act::Approve(vec!["read"])).await;
    let t = connect_client(&e, "Mover", "read").await;
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        200
    );
    let wb_script = Script::new(Act::Approve(vec!["read"]));
    wb_script.approve_rebinds(true);
    let wb = switch_to_b(&e, wb_script.clone()).await;
    let a_before = e.w.exec_seen.load(Ordering::Relaxed);
    // The call that finds the grant bound elsewhere is refused, and says what to do.
    let v = read_code(&e, &t.access).await;
    assert_eq!(
        v["result"]["structuredContent"]["error"]["code"], "WorkspaceChanged",
        "{v}"
    );
    assert!(
        v["result"]["structuredContent"]["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("approve moving it"),
        "{v}"
    );
    // The owner's window is asked once, with what the owner needs to decide and no way to widen the grant.
    eventually_async(|| !wb_script.rebinds().is_empty(), "rebind prompt").await;
    let asked = wb_script.rebinds();
    assert_eq!(asked.len(), 1, "{asked:?}");
    let p = &asked[0];
    assert_eq!(p["client"]["display"], "Mover");
    assert_eq!(p["scopes"], json!(["read"]));
    assert_ne!(p["fromWorkspace"], p["workspaceIdentity"], "{p}");
    assert!(p["generation"].as_i64().unwrap_or(0) > 0);
    // Once approved the same grant works on B (its scopes and token are unchanged), and A saw nothing.
    let mut ok = false;
    for _ in 0..50 {
        let v = read_code(&e, &t.access).await;
        if v["result"]["isError"] == false {
            ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(ok, "the grant never followed the owner");
    assert!(wb.exec_seen.load(Ordering::Relaxed) >= 1);
    assert_eq!(e.w.exec_seen.load(Ordering::Relaxed), a_before);
    // It is not asked about again, and a write the grant never had is still refused.
    assert_eq!(wb_script.rebinds().len(), 1);
    let w = e
        .call(
            &t.access,
            "write_file",
            json!({"path": "a.txt", "content": "x"}),
        )
        .await;
    assert!(w.status() == 403 || w.json::<Value>().await.unwrap()["result"]["isError"] == true);
    e.g.shutdown().await;
}

async fn sc(e: &Env, access: &str, tool: &str, args: Value) -> Value {
    let v: Value = e.call(access, tool, args).await.json().await.unwrap();
    v["result"]["structuredContent"].clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_client_waits_for_the_owner_to_move_it_and_learns_the_answer() {
    let e = env("oauth-rebind-wait", &["read"], Act::Approve(vec!["read"])).await;
    let t = connect_client(&e, "Waiter", "read").await;
    e.mcp(&t.access, "tools/list", json!({})).await;
    let wb_script = Script::new(Act::Approve(vec!["read"]));
    wb_script.approve_rebinds(false);
    let _wb = switch_to_b(&e, wb_script.clone()).await;
    let read = json!({"path": "a.txt"});
    let v = sc(&e, &t.access, "read_file", read.clone()).await;
    assert_eq!(v["status"], "pending_approval", "{v}");
    assert_eq!(v["kind"], "workspace");
    let v = sc(
        &e,
        &t.access,
        "wait",
        json!({"action": "approval", "approvalId": v["approvalId"]}),
    )
    .await;
    assert_eq!(v["status"], "denied", "{v}");
    // Right after a denial the owner is not asked again: the plain refusal comes back.
    let v = sc(&e, &t.access, "read_file", read).await;
    assert_eq!(v["error"]["code"], "WorkspaceChanged", "{v}");
    assert_eq!(wb_script.rebinds().len(), 1);
    e.g.shutdown().await;
}

/// An owner on Telegram (a labelled FAKE of the Bot API) with every right this test needs.
struct Phone {
    fake: codemcp_telegram::fake::FakeTelegram,
    presses: std::sync::atomic::AtomicUsize,
}

const OWNER: i64 = 111;

impl Phone {
    async fn pair(&self, w: &Client, capabilities: &[&str]) {
        let ok = |m: &'static str, p: Value| async move {
            let r = w.request(m, p).await;
            assert!(r.error.is_none(), "{m}: {:?}", r.error);
            r.payload
        };
        ok(
            "telegram.setCredential",
            json!({"token": "123456:TEST_fake"}),
        )
        .await;
        ok("telegram.configure", json!({"enabled": true})).await;
        eventually_async_poll(|| async {
            ok("telegram.status", json!({})).await["state"] == "connected"
        })
        .await;
        let code = ok("telegram.pairing.regenerate", json!({})).await["code"]
            .as_str()
            .unwrap()
            .to_owned();
        self.fake
            .push_private_message(OWNER, &format!("/start {code}"));
        eventually_async_poll(|| async {
            ok("telegram.pairing.pending", json!({})).await["requests"]
                .as_array()
                .is_some_and(|r| r.len() == 1)
        })
        .await;
        let id =
            ok("telegram.pairing.pending", json!({})).await["requests"][0]["requestId"].clone();
        let review = ok("telegram.pairing.review", json!({"requestId": id})).await;
        ok(
            "telegram.pairing.decide",
            json!({"requestId": id, "decisionToken": review["decisionToken"], "approve": true}),
        )
        .await;
        let mut overrides = json!({});
        for c in capabilities {
            overrides[*c] = json!(true);
            ok(
                "telegram.features.set",
                json!({"id": c, "enabled": true, "confirm": true}),
            )
            .await;
        }
        ok(
            "telegram.accounts.update",
            json!({"userId": OWNER.to_string(), "role": "owner", "overrides": overrides}),
        )
        .await;
    }

    /// Waits for a message whose text contains `text` and that has a button containing `label`, and presses it.
    async fn press(&self, text: &str, label: &str) -> String {
        let find = || {
            self.fake
                .sent_messages()
                .into_iter()
                .rev()
                .filter(|m| m.chat_id == OWNER && m.text.contains(text))
                .find_map(|m| {
                    let rows = m.reply_markup.as_ref()?["inline_keyboard"]
                        .as_array()?
                        .clone();
                    rows.iter()
                        .filter_map(Value::as_array)
                        .flatten()
                        .find(|b| b["text"].as_str().is_some_and(|t| t.contains(label)))
                        .and_then(|b| b["callback_data"].as_str().map(str::to_owned))
                        .map(|d| (m.message_id, m.text.clone(), d))
                })
        };
        eventually_async_poll(|| async { find().is_some() }).await;
        let (id, shown, data) = find().unwrap();
        let n = self.presses.fetch_add(1, Ordering::SeqCst);
        self.fake
            .push_callback_on(OWNER, &format!("cb-{n}"), &data, id);
        shown
    }

    async fn says(&self, text: &str) {
        eventually_async_poll(|| async {
            self.fake
                .sent_messages()
                .iter()
                .any(|m| m.chat_id == OWNER && m.text.contains(text))
        })
        .await;
    }
}

async fn eventually_async_poll<F, Fut>(mut f: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    for _ in 0..600 {
        if f().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    panic!("timed out");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_owner_moves_a_connection_and_switches_the_workspace_from_telegram() {
    let dir = temp_state_dir("oauth-telegram");
    let phone = Phone {
        fake: codemcp_telegram::fake::FakeTelegram::start(
            "123456:TEST_fake",
            123_456,
            "codemcp_test_bot",
        )
        .await,
        presses: std::sync::atomic::AtomicUsize::new(0),
    };
    let g = start_with(
        cfg(&dir),
        StartOptions {
            telegram: codemcp_gateway::telegram::TelegramSeams {
                base_url: Some(phone.fake.base_url()),
                long_poll_secs: Some(1),
                supervise_ms: Some(150),
                watch_ms: Some(100),
                backoff_ms: Some((50, 200)),
                rate_max: Some(200),
                live_ms: Some(200),
            },
            ..StartOptions::default()
        },
    )
    .await
    .unwrap();
    let scopes = ["read", "write"];
    let script = Script::new(Act::Approve(scopes.to_vec()));
    let e = boot_on(g, dir, script, Some(dev(&scopes)), true).await;
    // Full Control on A: a write runs without a prompt, so nothing but the switch itself can hold it back.
    let r =
        e.w.request(
            "policy.set",
            json!({"mode": "full_control", "confirmed": true}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    phone
        .pair(&e.w, &["approvals.decide", "workspace.activate"])
        .await;
    let t = connect_client(&e, "Mover", "read write").await;
    e.mcp(&t.access, "tools/list", json!({})).await;
    let read = json!({"path": "a.txt"});
    let write = json!({"path": "a.txt", "content": "x"});

    // Moving a connection: nobody is at the window, the phone decides.
    let b_script = Script::new(Act::Approve(scopes.to_vec()));
    b_script.rebind_ignored.store(true, Ordering::SeqCst);
    let wb = switch_to_b(&e, b_script.clone()).await;
    // Waiting for the workspace tells a connection of the earlier one that it changed, and nothing about the new one.
    let change = json!({"action": "workspace", "generation": 1});
    let v = sc(&e, &t.access, "wait", change.clone()).await;
    assert_eq!(v["status"], "changed", "{v}");
    assert!(v.get("generation").is_none(), "{v}");
    let v = sc(&e, &t.access, "read_file", read.clone()).await;
    assert_eq!(v["kind"], "workspace", "{v}");
    let id = v["approvalId"].clone();
    phone.says("Client: <b>Mover</b>").await;
    phone
        .press("Move a connection to the active workspace", "Move it")
        .await;
    let v = sc(
        &e,
        &t.access,
        "wait",
        json!({"action": "approval", "approvalId": id}),
    )
    .await;
    assert_eq!(v["status"], "done", "{v}");
    assert_eq!(v["result"]["workspace"], "wb");
    assert!(sc(&e, &t.access, "wait", change).await["generation"].is_i64());
    assert_eq!(
        sc(&e, &t.access, "read_file", read.clone()).await["tool"],
        "read_file"
    );
    eventually(
        || b_script.rebinds_withdrawn.load(Ordering::SeqCst) == 1,
        "the page in the window to be withdrawn",
    )
    .await;

    // Switching: the connection follows without a prompt, and the client is told once.
    let ran = |w: &Client| w.exec_seen.load(Ordering::Relaxed);
    phone.fake.push_private_message(OWNER, "/workspace");
    phone.press("Open workspaces", "Switch to wa").await;
    phone.press("Switch to wa?", "Yes, do it").await;
    phone.says("The active workspace is now: wa").await;
    let v = sc(&e, &t.access, "read_file", read.clone()).await;
    assert_eq!(v["tool"], "read_file", "{v}");
    assert!(
        v["notice"].as_str().is_some_and(|n| n.contains("\"wa\"")),
        "{v}"
    );
    let before = ran(&e.w);
    let v = sc(&e, &t.access, "write_file", write.clone()).await;
    assert_eq!(v["error"]["code"], "WorkspaceChanged", "{v}");
    assert_eq!(ran(&e.w), before, "the first write did not run");
    let v = sc(&e, &t.access, "write_file", write).await;
    assert_eq!(v["tool"], "write_file", "{v}");
    let v = sc(&e, &t.access, "read_file", read).await;
    assert!(v["notice"].is_null(), "{v}");
    assert!(e.script.rebinds().is_empty(), "nobody was asked");
    wb.close();
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_denied_or_repeated_rebind_prompt_keeps_the_grant_on_its_workspace() {
    let e = env("oauth-rebind-no", &["read"], Act::Approve(vec!["read"])).await;
    let t = connect_client(&e, "Stayer", "read").await;
    let wb_script = Script::new(Act::Approve(vec!["read"]));
    wb_script.approve_rebinds(false);
    let wb = switch_to_b(&e, wb_script.clone()).await;
    for _ in 0..3 {
        let v = read_code(&e, &t.access).await;
        assert_eq!(
            v["result"]["structuredContent"]["error"]["code"], "WorkspaceChanged",
            "{v}"
        );
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    eventually_async(|| !wb_script.rebinds().is_empty(), "rebind prompt").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        wb_script.rebinds().len(),
        1,
        "a denied grant is not asked about again at once"
    );
    assert_eq!(
        wb.exec_seen.load(Ordering::Relaxed),
        0,
        "B never saw a call"
    );
    // Back on A the grant still works: nothing about it changed.
    let lease = e.g.hub.lease().unwrap();
    assert!(
        wb.request(
            "coordinator.deactivate",
            json!({"generation": lease.generation})
        )
        .await
        .error
        .is_none()
    );
    assert!(e.w.activate().await.error.is_none());
    let v = read_code(&e, &t.access).await;
    assert_eq!(v["result"]["isError"], false, "{v}");
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn consent_given_for_an_earlier_activation_is_denied_when_the_same_workspace_is_reopened() {
    let (release, act) = gate(Act::Approve(vec!["read"]));
    let e = env("oauth-regen", &["read"], act).await;
    let reg = register(&e, "Reopened").await;
    let r = begin(&e, &reg, "read", &pkce("rg"), "s", &[]).await;
    let a = auth_of(&r);
    eventually_async(|| !e.script.seen().is_empty(), "consent request").await;
    let first = e.g.hub.lease().unwrap();
    // The same window closes the workspace and opens it again while the owner is still looking at the prompt.
    let r =
        e.w.request(
            "coordinator.deactivate",
            json!({"generation": first.generation}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    assert!(e.w.activate().await.error.is_none());
    let second = e.g.hub.lease().unwrap();
    assert_eq!(second.workspace_identity, first.workspace_identity);
    assert_ne!(second.generation, first.generation, "a new activation");
    release.send(()).unwrap();
    let done = loc(&poll(&e, &a).await);
    assert_eq!(
        param(&done, "error").as_deref(),
        Some("access_denied"),
        "{done}"
    );
    assert!(param(&done, "code").is_none());
    assert_eq!(
        e.status().await["grants"]["total"],
        0,
        "nothing was granted"
    );
    // Asking again under the current activation is the ordinary approval, and it works.
    e.script.set(Act::Approve(vec!["read"]));
    let t = connect_client(&e, "Reopened2", "read").await;
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        200
    );
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_change_that_cannot_start_leaves_the_running_origin_and_its_grants_alone() {
    let e = env("oauth-busy", &["read"], Act::Approve(vec!["read"])).await;
    let t = connect_client(&e, "Steady", "read").await;
    let before = e.status().await;
    // The new origin cannot bind its port; an issuer change was confirmed, but nothing may be revoked for it.
    let busy = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = busy.local_addr().unwrap().port();
    let r =
        e.w.request(
            "oauth.configure",
            json!({"enabled": true, "publicUrl": "https://mcp.example.com", "devLoopback": false, "port": port, "confirmIssuerChange": true}),
        )
        .await;
    assert!(r.error.is_some(), "the change cannot start");
    let after = e.status().await;
    assert_eq!(
        (
            after["issuer"].clone(),
            after["state"].clone(),
            after["port"].clone()
        ),
        (
            before["issuer"].clone(),
            json!("ready"),
            before["port"].clone()
        ),
        "{after}"
    );
    assert_eq!(after["grants"]["active"], 1, "the grant was not revoked");
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        200,
        "the old origin kept serving"
    );
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_change_that_cannot_be_saved_is_rolled_back_and_nothing_is_revoked() {
    let e = env("oauth-nosave", &["read"], Act::Approve(vec!["read"])).await;
    let t = connect_client(&e, "Persistent", "read").await;
    let before = e.status().await;
    let file = e.dir.join("oauth").join("config.json");
    let saved = std::fs::read(&file).unwrap();
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    let r =
        e.w.request(
            "oauth.configure",
            json!({"enabled": true, "publicUrl": "https://mcp.example.com", "devLoopback": false, "confirmIssuerChange": true}),
        )
        .await;
    assert!(r.error.is_some(), "saving failed, so the change is refused");
    let after = e.status().await;
    assert_eq!(
        (after["issuer"].clone(), after["state"].clone()),
        (before["issuer"].clone(), json!("ready")),
        "status tells what is really running: {after}"
    );
    assert_eq!(after["grants"]["active"], 1, "the grant was not revoked");
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        200
    );
    // Once the file can be written again, a restart comes back with exactly what was acknowledged.
    std::fs::remove_dir(&file).unwrap();
    std::fs::write(&file, &saved).unwrap();
    let r = e
        .w
        .request(
            "oauth.configure",
            json!({"enabled": true, "publicUrl": "https://mcp.example.com", "devLoopback": false, "confirmIssuerChange": true}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(e.status().await["issuer"], "https://mcp.example.com");
    assert_eq!(
        e.status().await["grants"]["active"],
        0,
        "confirmed change revokes the old grants"
    );
    let on_disk: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(on_disk["publicUrl"], "https://mcp.example.com");
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn simultaneous_pending_consents_are_isolated() {
    let e = env("oauth-two", &["read"], Act::Deny).await;
    let (rel_a, act_a) = gate(Act::Approve(vec!["read"]));
    let (rel_b, act_b) = gate(Act::Deny);
    e.script.name("Alpha", act_a);
    e.script.name("Beta", act_b);
    let (ra, rb) = (register(&e, "Alpha").await, register(&e, "Beta").await);
    let (pa, pb) = (pkce("a"), pkce("b"));
    let (xa, xb) = (
        begin(&e, &ra, "read", &pa, "sa", &[]).await,
        begin(&e, &rb, "read", &pb, "sb", &[]).await,
    );
    let (aa, ab) = (auth_of(&xa), auth_of(&xb));
    assert_ne!(aa.tx, ab.tx);
    eventually_async(|| e.script.seen().len() == 2, "both prompts").await;
    let st = e.status().await;
    assert_eq!(st["pendingConsents"], 2);
    // a cookie of one flow opens nothing of the other
    assert_eq!(poll_with(&e, &aa.tx, Some(&ab.cookie)).await.status(), 400);
    assert_eq!(poll_with(&e, &ab.tx, None).await.status(), 400);
    rel_b.send(()).unwrap();
    let done_b = loc(&poll(&e, &ab).await);
    assert_eq!(param(&done_b, "error").as_deref(), Some("access_denied"));
    assert_eq!(param(&done_b, "state").as_deref(), Some("sb"));
    rel_a.send(()).unwrap();
    let done_a = loc(&poll(&e, &aa).await);
    assert_eq!(param(&done_a, "state").as_deref(), Some("sa"));
    let code = param(&done_a, "code").unwrap();
    assert_eq!(exchange(&e, &ra, &code, &pa).await.status(), 200);
    // Alpha's code is useless to Beta
    assert_ne!(exchange(&e, &rb, &code, &pb).await.status(), 200);
    e.g.shutdown().await;
}

// ---- hostile requests ----------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn authorize_errors_are_static_pages_and_never_redirect_or_reflect() {
    let e = env("oauth-pages", &["read"], Act::Deny).await;
    let reg = register(&e, "Pages").await;
    let pk = pkce("pg");
    let page = |r: reqwest::Response| async move {
        let status = r.status();
        assert!(!r.headers().contains_key("location"), "never a redirect");
        assert!(r.headers().contains_key("content-security-policy"));
        (status, r.text().await.unwrap())
    };
    let (s, body) = page(e.get("/authorize").await).await;
    assert_eq!(s, 400);
    assert!(body.contains("invalid_request"));
    let evil = "<script>alert(1)</script>";
    let (s, body) = page(
        begin(
            &e,
            &Reg {
                client_id: evil.to_owned(),
                redirect: reg.redirect.clone(),
            },
            "read",
            &pk,
            "s",
            &[],
        )
        .await,
    )
    .await;
    assert_eq!(s, 400);
    assert!(
        !body.contains("<script>alert"),
        "nothing reflected raw: {body}"
    );
    let (s, _) = page(
        begin(
            &e,
            &Reg {
                client_id: reg.client_id.clone(),
                redirect: "https://evil.example/cb".to_owned(),
            },
            "read",
            &pk,
            "s",
            &[],
        )
        .await,
    )
    .await;
    assert_eq!(
        s, 400,
        "an unregistered redirect URI is a page, not a redirect"
    );
    let (s, _) = page(begin(&e, &reg, "read", &pk, "s", &[("state", "again")]).await).await;
    assert_eq!(s, 400, "repeated parameters");
    // later errors go back to the validated redirect URI
    let r = e
        .get(&format!(
            "/authorize?response_type=token&client_id={}&redirect_uri={}&state=q",
            reg.client_id, CLAUDE_REDIRECT
        ))
        .await;
    let to = loc(&r);
    assert_eq!(
        param(&to, "error").as_deref(),
        Some("unsupported_response_type")
    );
    assert_eq!(param(&to, "state").as_deref(), Some("q"));
    // status endpoint without a cookie
    assert_eq!(poll_with(&e, "whatever", None).await.status(), 400);
    // body limits and content types on the form endpoints
    let big = e
        .http
        .post(e.url("/token"))
        .header("content-type", "application/x-www-form-urlencoded")
        .body(vec![b'a'; 9000])
        .send()
        .await
        .unwrap();
    assert_eq!(big.status(), 413);
    let r = e
        .http
        .post(e.url("/token"))
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 400);
    let r = e
        .http
        .post(e.url("/register"))
        .header("content-type", "text/plain")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 400);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn host_header_is_enforced_and_forwarded_headers_are_ignored() {
    let dir = temp_state_dir("oauth-host");
    let e = boot_with(
        cfg(&dir),
        Script::new(Act::Deny),
        Some(json!({"enabled": true, "publicUrl": "https://mcp.example.com/mcp", "devLoopback": true})),
        true,
    )
    .await;
    let st = e.status().await;
    assert_eq!(st["issuer"], "https://mcp.example.com");
    assert_eq!(st["mcpUrl"], "https://mcp.example.com/mcp");
    assert_eq!(st["publicHost"], "mcp.example.com");
    let prm_path = "/.well-known/oauth-protected-resource/mcp";
    let with_host = |h: &str, extra: &[(&str, &str)]| {
        let mut r = e.http.get(e.url(prm_path)).header("host", h.to_owned());
        for (k, v) in extra {
            r = r.header(*k, *v);
        }
        r.send()
    };
    let ok = with_host("mcp.example.com", &[]).await.unwrap();
    assert_eq!(ok.status(), 200);
    let v: Value = ok.json().await.unwrap();
    assert_eq!(v["resource"], "https://mcp.example.com/mcp");
    assert_eq!(
        with_host("MCP.Example.COM", &[]).await.unwrap().status(),
        200
    );
    let local = e.base.trim_start_matches("http://").to_owned();
    assert_eq!(
        with_host(&local, &[]).await.unwrap().status(),
        200,
        "devLoopback allows the local name"
    );
    for bad in [
        "evil.example",
        "mcp.example.com.evil.example",
        "evilmcp.example.com",
        "127.0.0.1:1",
    ] {
        let r = with_host(bad, &[]).await.unwrap();
        assert_eq!(r.status(), 403, "{bad}");
        assert!(
            !r.text().await.unwrap().contains("evil"),
            "the header is not echoed"
        );
    }
    let r = with_host(
        "evil.example",
        &[
            ("x-forwarded-host", "mcp.example.com"),
            ("forwarded", "host=mcp.example.com;proto=https"),
            ("x-forwarded-proto", "https"),
        ],
    )
    .await
    .unwrap();
    assert_eq!(r.status(), 403, "forwarded headers never count");
    // every route is guarded, not only the metadata
    for (m, p) in [
        ("POST", "/mcp"),
        ("GET", "/authorize"),
        ("POST", "/token"),
        ("POST", "/register"),
    ] {
        let r = e
            .http
            .request(m.parse().unwrap(), e.url(p))
            .header("host", "evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403, "{m} {p}");
    }
    // behind https the binding cookie is Secure; X-Forwarded-Proto cannot change that either way
    let reg = {
        let r = e
            .http
            .post(e.url("/register"))
            .header("host", "mcp.example.com")
            .header("content-type", "application/json")
            .body(json!({"redirect_uris": [CLAUDE_REDIRECT]}).to_string())
            .send()
            .await
            .unwrap();
        r.json::<Value>().await.unwrap()["client_id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let q = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs([
            ("response_type", "code"),
            ("client_id", reg.as_str()),
            ("redirect_uri", CLAUDE_REDIRECT),
            ("code_challenge", pkce("h").challenge.as_str()),
            ("code_challenge_method", "S256"),
        ])
        .finish();
    let r = e
        .http
        .get(e.url(&format!("/authorize?{q}")))
        .header("host", "mcp.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    assert!(
        r.headers()[reqwest::header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("; Secure")
    );

    // without devLoopback only the public name works
    let r =
        e.w.request(
            "oauth.configure",
            json!({"enabled": true, "devLoopback": false}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(
        with_host("mcp.example.com", &[]).await.unwrap().status(),
        200
    );
    assert_eq!(with_host(&local, &[]).await.unwrap().status(), 403);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tokens_do_not_cross_ingresses_or_gateways() {
    let e = env("oauth-cross", &["read"], Act::Approve(vec!["read"])).await;
    let t = connect_client(&e, "Cross", "read").await;
    // the local loopback listener does not know OAuth tokens
    let local: Value =
        serde_json::from_slice(&std::fs::read(e.dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let local_url = local["url"].as_str().unwrap().to_owned();
    let r = e
        .mcp_at(&local_url, &[], Some(&t.access), "tools/list", json!({}))
        .await;
    assert_eq!(r.status(), 401);
    // nor does a Cloudflare Quick route (served in memory by the tunnel, here called directly)
    let assigned = Arc::new(std::sync::OnceLock::new());
    let _ = assigned.set("abc.trycloudflare.com".to_owned());
    let quick = codemcp_gateway::origin::router(
        Arc::clone(&e.g.mcp),
        OriginConfig {
            auth: OriginAuth::QuickToken {
                tokens: std::sync::Arc::new(codemcp_gateway::tokens::TokenStore::open(
                    temp_state_dir("oauth-quick-tokens").join("tokens.json"),
                )),
                token: Some("quick-secret".to_owned()),
                hostname: assigned,
            },
            scopes: vec![Category::Read],
            allowed_origins: Vec::new(),
            transport: "cloudflare-quick",
        },
    );
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}});
    let req = http::Request::builder()
        .method("POST")
        .uri("/mcp")
        .header("host", "abc.trycloudflare.com")
        .header("content-type", "application/json")
        .header("mcp-method", "tools/list")
        .header("mcp-protocol-version", "2026-07-28")
        .header("authorization", format!("Bearer {}", t.access))
        .body(bytes::Bytes::from(body.to_string()))
        .unwrap();
    let r = codemcp_gateway::tunnel_http::call(quick, req).await;
    assert_eq!(r.status(), 401);
    // and a token minted by another gateway (another issuer and resource) is unknown here
    let other = env("oauth-cross-other", &["read"], Act::Approve(vec!["read"])).await;
    assert_ne!(other.issuer, e.issuer);
    let foreign = connect_client(&other, "Foreign", "read").await;
    assert_eq!(
        other
            .call(&foreign.access, "workspace_info", json!({}))
            .await
            .status(),
        200
    );
    assert_eq!(
        e.call(&foreign.access, "workspace_info", json!({}))
            .await
            .status(),
        401
    );
    other.g.shutdown().await;
    e.g.shutdown().await;
}

// ---- lifecycle -----------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_keeps_grants_and_revocations_but_loses_pending_consents() {
    let script = Script::new(Act::Approve(vec!["read"]));
    let dir = temp_state_dir("oauth-restart");
    let e = boot_with(cfg(&dir), script.clone(), Some(dev(&["read"])), true).await;
    let (issuer, base) = (e.issuer.clone(), e.base.clone());
    let keep = connect_client(&e, "Keeper", "read").await;
    let gone = connect_client(&e, "Gone", "read").await;
    let gid = e.w.request("oauth.grants", json!({})).await.payload["grants"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["clientDisplay"] == "Gone")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        e.w.request("oauth.revoke", json!({"grantId": gid}))
            .await
            .payload["revoked"],
        true
    );
    // a prompt nobody answers, then the gateway goes away
    script.set(Act::Silent);
    let pend = register(&e, "Pending").await;
    let r = begin(&e, &pend, "read", &pkce("p"), "s", &[]).await;
    let pending_auth = auth_of(&r);
    eventually_async(|| !script.seen().is_empty(), "prompt").await;
    e.w.close();
    e.g.shutdown().await;

    script.set(Act::Approve(vec!["read"]));
    let e2 = boot_with(cfg(&dir), script.clone(), None, true).await;
    assert_eq!(e2.issuer, issuer, "same issuer");
    assert_eq!(
        e2.base, base,
        "same port, so the tunnel route keeps working"
    );
    assert_eq!(e2.status().await["state"], "ready");
    assert_eq!(
        e2.call(&keep.access, "workspace_info", json!({}))
            .await
            .status(),
        200
    );
    assert_eq!(
        e2.call(&gone.access, "workspace_info", json!({}))
            .await
            .status(),
        401
    );
    assert_eq!(
        poll(&e2, &pending_auth).await.status(),
        400,
        "pending consents do not survive"
    );
    // the keeper can still refresh after the restart
    let r = e2
        .post_form(
            "/token",
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", &keep.refresh),
                ("client_id", &keep.reg.client_id),
            ],
        )
        .await;
    assert_eq!(r.status(), 200);
    e2.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn configure_validates_the_public_url_and_guards_issuer_changes() {
    let e = env("oauth-config", &["read"], Act::Approve(vec!["read"])).await;
    let t = connect_client(&e, "Old", "read").await;
    // invalid public URLs are refused and change nothing
    for url in [
        "http://mcp.example.com",
        "https://127.0.0.1",
        "https://[::1]",
        "https://user@mcp.example.com",
        "https://mcp.example.com/other",
        "https://mcp.example.com/?a=1",
        "https://mcp.example.com/#f",
        "https://localhost",
        "https://quiet-fake-tunnel.trycloudflare.com",
        "ftp://mcp.example.com",
        "not a url",
    ] {
        let r =
            e.w.request(
                "oauth.configure",
                json!({"enabled": true, "publicUrl": url, "devLoopback": false}),
            )
            .await;
        assert!(r.error.is_some(), "{url} must be refused");
    }
    assert!(
        e.w.request(
            "oauth.configure",
            json!({"enabled": true, "scopes": ["admin"]})
        )
        .await
        .error
        .is_some()
    );
    assert!(
        e.w.request("oauth.configure", json!({"enabled": true, "scopes": []}))
            .await
            .error
            .is_some()
    );
    assert!(
        e.w.request("oauth.configure", json!({}))
            .await
            .error
            .is_some()
    );
    assert_eq!(e.status().await["issuer"], e.issuer, "unchanged");
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        200
    );

    // a different public URL means a different issuer: refused until the owner confirms the effect
    let r =
        e.w.request(
            "oauth.configure",
            json!({"enabled": true, "publicUrl": "https://mcp.example.com", "devLoopback": false}),
        )
        .await;
    let msg = r.error.expect("issuer change needs confirmation").message;
    assert!(msg.contains("confirmIssuerChange"), "{msg}");
    assert_eq!(
        e.status().await["issuer"],
        e.issuer,
        "the old origin is still up"
    );
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        200
    );
    let r = e
        .w
        .request(
            "oauth.configure",
            json!({"enabled": true, "publicUrl": "https://mcp.example.com", "devLoopback": false, "confirmIssuerChange": true}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(r.payload["issuer"], "https://mcp.example.com");
    assert_eq!(r.payload["grants"]["active"], 0, "old grants were revoked");
    // the old origin is gone for good, and disabling stops everything
    assert_eq!(
        e.get("/.well-known/oauth-protected-resource")
            .await
            .status(),
        403,
        "the local name is refused now"
    );
    let r =
        e.w.request("oauth.configure", json!({"enabled": false}))
            .await;
    assert_eq!(r.payload["state"], "not_configured");
    assert_eq!(r.payload["enabled"], false);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_damaged_database_is_set_aside_and_reported() {
    let dir = temp_state_dir("oauth-corrupt");
    std::fs::create_dir_all(dir.join("oauth")).unwrap();
    std::fs::write(dir.join("oauth/oauth.db"), vec![0x5au8; 4096]).unwrap();
    std::fs::write(
        dir.join("oauth/config.json"),
        json!({"enabled": true, "devLoopback": true, "port": 0, "scopes": ["read"]}).to_string(),
    )
    .unwrap();
    // no port persisted: pick one the way configure would, but keep the damaged database
    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    std::fs::write(
        dir.join("oauth/config.json"),
        json!({"enabled": true, "devLoopback": true, "port": port, "scopes": ["read"]}).to_string(),
    )
    .unwrap();
    let e = boot_with(cfg(&dir), Script::new(Act::Deny), None, true).await;
    let st = e.status().await;
    assert_eq!(st["error"]["code"], "storage_reset", "{st}");
    assert_eq!(st["state"], "ready");
    assert_eq!(
        e.get("/.well-known/oauth-protected-resource")
            .await
            .status(),
        200
    );
    let quarantined = std::fs::read_dir(dir.join("oauth"))
        .unwrap()
        .filter_map(Result::ok)
        .any(|f| {
            f.file_name()
                .to_string_lossy()
                .starts_with("oauth.db.corrupt-")
        });
    assert!(quarantined);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn self_test_checks_the_public_urls_without_leaking() {
    let e = env("oauth-selftest", &["read"], Act::Deny).await;
    let r = e.w.request("oauth.test", json!({})).await;
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(r.payload["ok"], true, "{}", r.payload);
    let ids: Vec<&str> = r.payload["checks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap())
        .collect();
    for want in [
        "reachable",
        "resource",
        "authorizationServer",
        "issuer",
        "pkce",
        "unauthenticated",
    ] {
        assert!(ids.contains(&want), "{ids:?}");
    }
    assert!(
        r.payload["checks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c["ok"] == true)
    );
    let text = r.payload.to_string();
    assert!(!text.contains(&e.dir.to_string_lossy().to_string()));
    let st = e.status().await;
    assert_eq!(st["lastSelfTest"]["ok"], true);
    assert!(st["lastSelfTest"]["at"].as_i64().unwrap() > 0);
    e.g.shutdown().await;
}

// ---- ingress modes -------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_auth_loopback_is_explicit_runtime_only_and_exclusive_with_public_ingresses() {
    let dir = temp_state_dir("oauth-none");
    let mut c = cfg(&dir);
    c.openai_base_url = "http://127.0.0.1:9".to_owned(); // nothing listens: the tunnel just keeps retrying
    let e = boot_with(c, Script::new(Act::Deny), None, true).await;
    let local: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let local_url = local["url"].as_str().unwrap().to_owned();
    let list = |headers: &'static [(&'static str, &'static str)], token: Option<String>| {
        let (e, url) = (&e, local_url.clone());
        async move {
            e.mcp_at(&url, headers, token.as_deref(), "tools/list", json!({}))
                .await
                .status()
        }
    };
    assert_eq!(list(&[], None).await, 401);
    assert_eq!(
        e.w.request("gateway.info", json!({})).await.payload["localAuth"],
        "bearer"
    );

    // explicit acknowledgement, known modes only
    assert!(
        e.w.request("ingress.setLocalAuth", json!({"mode": "none"}))
            .await
            .error
            .is_some()
    );
    assert!(
        e.w.request(
            "ingress.setLocalAuth",
            json!({"mode": "none", "acknowledge": false})
        )
        .await
        .error
        .is_some()
    );
    assert!(
        e.w.request("ingress.setLocalAuth", json!({"mode": "open"}))
            .await
            .error
            .is_some()
    );
    assert_eq!(list(&[], None).await, 401, "still protected");

    // refused while any public ingress exists: an OpenAI tunnel ...
    let r =
        e.w.request(
            "tunnel.openai.configure",
            json!({"tunnelId": "t1", "apiKey": "sk-test"}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    let r =
        e.w.request(
            "ingress.setLocalAuth",
            json!({"mode": "none", "acknowledge": true}),
        )
        .await;
    assert!(
        r.error.expect("refused").message.contains("OpenAI"),
        "tunnel"
    );
    e.w.request("tunnel.openai.clear", json!({})).await;
    // ... or the OAuth origin
    let r = e.w.request("oauth.configure", dev(&["read"])).await;
    assert!(r.error.is_none(), "{:?}", r.error);
    let r =
        e.w.request(
            "ingress.setLocalAuth",
            json!({"mode": "none", "acknowledge": true}),
        )
        .await;
    assert!(r.error.expect("refused").message.contains("OAuth"));
    assert_eq!(list(&[], None).await, 401);
    let r =
        e.w.request("oauth.configure", json!({"enabled": false}))
            .await;
    assert!(r.error.is_none());

    // now allowed
    let r =
        e.w.request(
            "ingress.setLocalAuth",
            json!({"mode": "none", "acknowledge": true}),
        )
        .await;
    assert_eq!(r.payload["mode"], "none", "{r:?}");
    assert_eq!(
        e.w.request("gateway.info", json!({})).await.payload["localAuth"],
        "none"
    );
    assert_eq!(list(&[], None).await, 200);
    assert_eq!(
        list(&[("origin", "https://evil.example")], None).await,
        403,
        "origin guard still applies"
    );
    assert_eq!(
        list(&[], Some("wrong".to_owned())).await,
        401,
        "a wrong credential is never downgraded"
    );
    assert_eq!(
        list(&[("host", "evil.example")], None).await,
        403,
        "host guard still applies"
    );
    let r = e.call_at(&local_url, "workspace_info").await;
    assert_eq!(r["result"]["structuredContent"]["caller"], "local-none");
    // ... and starting a public ingress is refused while it is on
    let r = e.w.request("oauth.configure", dev(&["read"])).await;
    assert!(
        r.error
            .expect("refused")
            .message
            .contains("without a token")
    );
    let r =
        e.w.request(
            "tunnel.openai.configure",
            json!({"tunnelId": "t1", "apiKey": "sk-test"}),
        )
        .await;
    assert!(
        r.error
            .expect("refused")
            .message
            .contains("without a token")
    );
    let r =
        e.w.request(
            "tunnel.cloudflare.quick.start",
            json!({"acknowledge": true, "binary": "/nonexistent/cloudflared"}),
        )
        .await;
    assert!(
        r.error
            .expect("refused")
            .message
            .contains("without a token")
    );
    let r = e
        .w
        .request(
            "tunnel.cloudflare.configure",
            json!({"token": "t", "hostname": "mcp.example.com", "teamDomain": "x.cloudflareaccess.com", "audience": "aud", "allowed": ["a@b.c"], "originPort": 40123, "binary": "/nonexistent/cloudflared"}),
        )
        .await;
    assert!(
        r.error
            .expect("refused")
            .message
            .contains("without a token")
    );

    // it is runtime-only: a restart is back to the token
    e.w.close();
    e.g.shutdown().await;
    let e2 = boot_with(cfg(&dir), Script::new(Act::Deny), None, true).await;
    let local: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let r = e2
        .mcp_at(
            local["url"].as_str().unwrap(),
            &[],
            None,
            "tools/list",
            json!({}),
        )
        .await;
    assert_eq!(r.status(), 401);
    assert_eq!(
        e2.w.request("gateway.info", json!({})).await.payload["localAuth"],
        "bearer"
    );
    // explicit switch back also works
    let r =
        e2.w.request(
            "ingress.setLocalAuth",
            json!({"mode": "none", "acknowledge": true}),
        )
        .await;
    assert_eq!(r.payload["mode"], "none");
    let r =
        e2.w.request("ingress.setLocalAuth", json!({"mode": "bearer"}))
            .await;
    assert_eq!(r.payload["mode"], "bearer");
    let r = e2
        .mcp_at(
            local["url"].as_str().unwrap(),
            &[],
            None,
            "tools/list",
            json!({}),
        )
        .await;
    assert_eq!(r.status(), 401);
    e2.g.shutdown().await;
}

impl Env {
    async fn call_at(&self, url: &str, tool: &str) -> Value {
        self.mcp_at(
            url,
            &[],
            None,
            "tools/call",
            json!({"name": tool, "arguments": {}}),
        )
        .await
        .json()
        .await
        .unwrap()
    }
}

// ---- subagent runs started through an OAuth grant -----------------------------------------------------------

const ALL_SCOPES: [&str; 5] = ["read", "write", "execute", "network", "control"];

/// A gateway with an OAuth origin and subagents on; the scripted model never finishes, so a run goes on until something
/// ends it. The window double answers consent, approvals and `host.exec`.
async fn subagent_env(name: &str) -> (Env, Double) {
    let dir = temp_state_dir(name);
    let g = start(cfg(&dir)).await.unwrap();
    let script = Script::new(Act::Approve(ALL_SCOPES.to_vec()));
    let (editor, _log) = support::window(Arc::new(std::sync::atomic::AtomicBool::new(true)));
    let oauth = window(script.clone());
    let both: Responder = Arc::new(move |e| match e.method.as_deref() {
        Some(m) if m.starts_with("ui.oauth.") => oauth(e),
        _ => editor(e),
    });
    let e = boot_as(g, dir, script, both, Some(dev(&ALL_SCOPES)), true).await;
    let api = Double::start(vec![Reply::Hang, Reply::Hang]).await;
    enable_subagents_from(&e.w, &[("alpha", &api, KEY_A)], &["read"]).await;
    (e, api)
}

/// Starts a run through the grant and returns its id once the model was asked.
async fn start_through_grant(e: &Env, api: &Double, access: &str) -> String {
    let v = sc(e, access, "subagent_start", json!({"task": "Review src"})).await;
    let id = v["runId"]
        .as_str()
        .unwrap_or_else(|| panic!("no run in {v}"))
        .to_owned();
    eventually(|| !api.chats().is_empty(), "the model was asked").await;
    assert_eq!(owner_run(e, &id).await["state"], "running");
    id
}

async fn owner_run(e: &Env, id: &str) -> Value {
    e.w.request("subagent.run", json!({"runId": id}))
        .await
        .payload
}

async fn wait_ended(e: &Env, api: &Double, id: &str, state: &str, reason: &str) {
    for _ in 0..400 {
        let v = owner_run(e, id).await;
        if v["state"] != "running" {
            assert_eq!(
                (v["state"].as_str(), v["reason"].as_str()),
                (Some(state), Some(reason)),
                "{v}"
            );
            eventually(
                || api.gone.load(Ordering::SeqCst),
                "the request to the model to be closed",
            )
            .await;
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("run {id} was never ended");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_client_revoking_its_refresh_token_ends_the_runs_of_its_grant_only() {
    let (e, api) = subagent_env("oauth-run-revoke").await;
    let t = connect_client(&e, "Controller", "read write execute network control").await;
    let other = connect_client(&e, "Other", "read control").await;
    let id = start_through_grant(&e, &api, &t.access).await;
    let v = sc(&e, &other.access, "subagent_start", json!({"task": "Mine"})).await;
    let kept = v["runId"].as_str().unwrap().to_owned();
    // The run of another grant looks like one that does not exist.
    let foreign = sc(&e, &other.access, "subagent_get", json!({"runId": id})).await;
    assert_eq!(
        foreign["error"]["message"], "unknown subagent run",
        "{foreign}"
    );
    let r = e
        .post_form(
            "/revoke",
            &[("token", &t.refresh), ("client_id", &t.reg.client_id)],
        )
        .await;
    assert_eq!(r.status(), 200);
    wait_ended(&e, &api, &id, "cancelled", "access_ended").await;
    assert_eq!(owner_run(&e, &kept).await["state"], "running");
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_issuer_change_ends_the_runs_of_every_revoked_grant() {
    let (e, api) = subagent_env("oauth-run-issuer").await;
    let t = connect_client(&e, "Controller", "read write execute network control").await;
    let id = start_through_grant(&e, &api, &t.access).await;
    let r = e
        .w
        .request(
            "oauth.configure",
            json!({"enabled": true, "publicUrl": "https://mcp.example.com", "devLoopback": false, "confirmIssuerChange": true}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    wait_ended(&e, &api, &id, "cancelled", "access_ended").await;
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_replayed_refresh_token_ends_the_runs_of_its_grant() {
    let (e, api) = subagent_env("oauth-run-replay").await;
    let t = connect_client(&e, "Controller", "read write execute network control").await;
    let id = start_through_grant(&e, &api, &t.access).await;
    let form = [
        ("grant_type", "refresh_token"),
        ("client_id", t.reg.client_id.as_str()),
        ("refresh_token", t.refresh.as_str()),
    ];
    assert_eq!(e.post_form("/token", &form).await.status(), 200);
    assert_eq!(owner_run(&e, &id).await["state"], "running");
    assert_eq!(
        e.post_form("/token", &form).await.status(),
        400,
        "the replay is refused and takes the grant down"
    );
    wait_ended(&e, &api, &id, "cancelled", "access_ended").await;
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_of_a_grant_ends_with_its_workspace_and_the_grant_starts_none_in_another() {
    let (e, api) = subagent_env("oauth-run-bound").await;
    let t = connect_client(&e, "Bound", "read control").await;
    let id = start_through_grant(&e, &api, &t.access).await;
    let wb_script = Script::new(Act::Approve(vec!["read"]));
    let wb = switch_to_b(&e, wb_script).await;
    wait_ended(&e, &api, &id, "interrupted", "workspace_changed").await;
    // The grant belongs to the first workspace: in the other one it starts nothing and sees nothing.
    for (tool, args) in [
        ("subagent_start", json!({"task": "Go on over there"})),
        ("subagent_get", json!({"runId": id})),
    ] {
        let v = sc(&e, &t.access, tool, args).await;
        assert_eq!(v["error"]["code"], "WorkspaceChanged", "{tool}: {v}");
    }
    let runs = wb.request("subagent.runs", json!({})).await.payload;
    assert_eq!(runs["runs"].as_array().unwrap().len(), 1, "{runs}");
    assert_eq!(api.chats().len(), 1, "no model was asked again");

    // Back in its workspace the grant works again; the run that was interrupted is not taken up.
    let lease = e.g.hub.lease().unwrap();
    let r = wb
        .request(
            "coordinator.deactivate",
            json!({"generation": lease.generation}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    assert!(e.w.activate().await.error.is_none());
    let v = sc(&e, &t.access, "subagent_get", json!({"runId": id})).await;
    assert_eq!(v["state"], "interrupted", "{v}");
    assert_eq!(api.chats().len(), 1);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn owner_created_client_authenticates_with_basic_or_post_and_dies_with_its_deletion() {
    use base64::Engine as _;
    let e = env("oauth-static", &["read"], Act::Approve(vec!["read"])).await;
    let redirect = "https://gemini.example/oauth/callback";
    let made =
        e.w.request(
            "oauth.clientCreate",
            json!({"name": "Gemini", "redirectUris": [redirect]}),
        )
        .await
        .payload;
    let id = made["client"]["clientId"].as_str().unwrap().to_owned();
    let secret = made["clientSecret"].as_str().unwrap().to_owned();
    let listed = e.w.request("oauth.clients", json!({})).await.payload;
    assert_eq!(listed["clients"][0]["clientId"], id.as_str());
    assert!(!listed.to_string().contains(&secret));

    let reg = Reg {
        client_id: id.clone(),
        redirect: redirect.to_owned(),
    };
    let code_for = |seed: &'static str| {
        let (e, reg) = (&e, &reg);
        async move {
            let pk = pkce(seed);
            let done = authorize(e, reg, "read", &pk, "st").await;
            (param(&done, "code").unwrap(), pk)
        }
    };
    let basic = |s: &str| {
        format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(format!("{id}:{s}"))
        )
    };
    let token = |code: &str, pk: &Pkce, auth: Option<String>, body_id: bool| {
        let mut form = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect),
            ("code_verifier", pk.verifier.as_str()),
            ("resource", e.mcp_url.as_str()),
        ] {
            form.append_pair(k, v);
        }
        if body_id {
            form.append_pair("client_id", &id);
        }
        let mut r = e
            .http
            .post(e.url("/token"))
            .header("content-type", "application/x-www-form-urlencoded");
        if let Some(a) = auth {
            r = r.header("authorization", a);
        }
        let body = form.finish();
        async move { r.body(body).send().await.unwrap() }
    };

    // client_secret_basic: id and secret only in the header
    let (code, pk) = code_for("basic").await;
    assert_eq!(
        token(&code, &pk, Some(basic("wrong")), false)
            .await
            .status(),
        401
    );
    let (code, pk) = code_for("basic2").await;
    assert_eq!(token(&code, &pk, None, true).await.status(), 401);
    let r = token(&code, &pk, Some(basic(&secret)), false).await;
    assert_eq!(r.status(), 200);
    let tok: Value = r.json().await.unwrap();
    assert_eq!(
        e.call(
            tok["access_token"].as_str().unwrap(),
            "workspace_info",
            json!({})
        )
        .await
        .status(),
        200
    );

    // credentials sent twice are refused
    let (code, pk) = code_for("both").await;
    assert_eq!(
        token(&code, &pk, Some(basic(&secret)), true).await.status(),
        400
    );

    // client_secret_post
    let (code, pk) = code_for("post").await;
    let r = e
        .post_form(
            "/token",
            &[
                ("grant_type", "authorization_code"),
                ("code", &code),
                ("redirect_uri", redirect),
                ("client_id", &id),
                ("client_secret", &secret),
                ("code_verifier", &pk.verifier),
                ("resource", &e.mcp_url),
            ],
        )
        .await;
    assert_eq!(r.status(), 200);

    // deleting the client revokes what it holds
    let gone =
        e.w.request("oauth.clientDelete", json!({"clientId": id}))
            .await
            .payload;
    assert_eq!(gone["deleted"], true);
    assert_eq!(gone["revoked"], 2);
    assert_eq!(
        e.call(
            tok["access_token"].as_str().unwrap(),
            "workspace_info",
            json!({})
        )
        .await
        .status(),
        401
    );
    e.g.shutdown().await;
}

// ---- an approval that is answered after the grant was revoked ------------------------------------------------------

/// The person and the workspace host of these tests: a write waits for its answer until the test lets go, an `execute`
/// cell runs until the test ends it, and every write that reached the host is counted.
#[derive(Default)]
struct Late {
    asked: std::sync::atomic::AtomicUsize,
    written: std::sync::atomic::AtomicUsize,
    cell: Mutex<Option<String>>,
    answered: (Mutex<bool>, std::sync::Condvar),
    ended: (Mutex<bool>, std::sync::Condvar),
}

impl Late {
    fn until(gate: &(Mutex<bool>, std::sync::Condvar)) {
        let open = gate.0.lock().unwrap();
        drop(
            gate.1
                .wait_timeout_while(open, Duration::from_secs(20), |open| !*open)
                .unwrap(),
        );
    }
    fn open(gate: &(Mutex<bool>, std::sync::Condvar)) {
        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
    }
    fn responder(self: &Arc<Self>, consent: Responder) -> Responder {
        let me = Arc::clone(self);
        Arc::new(move |e| match e.method.as_deref() {
            Some("ui.approve") => {
                if e.payload["tool"] == "write_file" {
                    me.asked.fetch_add(1, Ordering::SeqCst);
                    Self::until(&me.answered);
                }
                Some(Ok(json!({
                    "approvalId": e.payload["approvalId"],
                    "fingerprint": e.payload["fingerprint"],
                    "decision": "allowOnce",
                })))
            }
            Some("host.exec") if e.payload["tool"] == "execute" => {
                *me.cell.lock().unwrap() =
                    Some(e.payload["operationId"].as_str().unwrap().to_owned());
                Self::until(&me.ended);
                Some(Ok(
                    json!({"content": [], "structuredContent": {"state": "completed"}}),
                ))
            }
            Some("host.exec") if e.payload["tool"] == "write_file" => {
                me.written.fetch_add(1, Ordering::SeqCst);
                Some(Ok(json!({"content": [], "structuredContent": {}})))
            }
            Some("ui.approve.withdraw" | "host.cancel") => Some(Ok(json!({}))),
            _ => consent(e),
        })
    }
}

async fn late_env(name: &str) -> (Env, Arc<Late>, Tokens) {
    let mut c = cfg(&temp_state_dir(name));
    c.approval_timeout = Duration::from_secs(20);
    let dir = c.state_dir.clone();
    let g = start(c).await.unwrap();
    let script = Script::new(Act::Approve(ALL_SCOPES.to_vec()));
    let late = Arc::new(Late::default());
    let responder = late.responder(window(script.clone()));
    let e = boot_as(g, dir, script, responder, Some(dev(&ALL_SCOPES)), true).await;
    let t = connect_client(&e, "Late", "read write execute network control").await;
    (e, late, t)
}

/// Revokes the only grant there is.
async fn revoke_it(e: &Env) {
    let grants = e.w.request("oauth.grants", json!({})).await.payload;
    let id = grants["grants"][0]["id"].clone();
    let r = e.w.request("oauth.revoke", json!({"grantId": id})).await;
    assert_eq!(r.payload["revoked"], true, "{:?}", r.error);
}

const LATE_WRITE: fn() -> Value = || json!({"path": "a.txt", "content": "x"});

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_given_after_the_grant_was_revoked_runs_nothing() {
    // A client that never fetched the tool list knows no tickets: its call waits inside the request.
    let (e, late, t) = late_env("oauth-late-inline").await;
    let (r, ()) = tokio::join!(e.call(&t.access, "write_file", LATE_WRITE()), async {
        eventually(|| late.asked.load(Ordering::SeqCst) == 1, "the prompt").await;
        revoke_it(&e).await;
        Late::open(&late.answered);
    });
    let v: Value = r.json().await.unwrap();
    assert_eq!(v["result"]["isError"], true, "{v}");
    assert!(
        v["result"]["structuredContent"]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("revoked"),
        "{v}"
    );
    assert_eq!(late.written.load(Ordering::SeqCst), 0);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_that_became_a_ticket_ends_with_its_grant() {
    let (e, late, t) = late_env("oauth-late-ticket").await;
    e.mcp(&t.access, "tools/list", json!({})).await;
    let v = sc(&e, &t.access, "write_file", LATE_WRITE()).await;
    assert_eq!(v["status"], "pending_approval", "{v}");
    assert_eq!(e.g.hub.ops.pending_count(), 1);
    revoke_it(&e).await;
    eventually(
        || e.g.hub.ops.pending_count() == 0,
        "the prompt to be withdrawn",
    )
    .await;
    Late::open(&late.answered);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(late.written.load(Ordering::SeqCst), 0);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_for_the_code_of_a_cell_ends_with_the_grant_of_the_cell() {
    let (e, late, t) = late_env("oauth-late-cell").await;
    let cell = e.call(
        &t.access,
        "execute",
        json!({"language": "py", "code": "tool.write_file(path='a.txt', content='x')"}),
    );
    let (_, r) = tokio::join!(cell, async {
        eventually(|| late.cell.lock().unwrap().is_some(), "the cell").await;
        let parent = late.cell.lock().unwrap().clone().unwrap();
        let (r, ()) = tokio::join!(
            e.w.request(
                "eval.toolCall",
                json!({"parentOperationId": parent, "requestId": "c1", "tool": "write_file", "args": LATE_WRITE()}),
            ),
            async {
                eventually(|| late.asked.load(Ordering::SeqCst) == 1, "the prompt").await;
                revoke_it(&e).await;
                Late::open(&late.answered);
            }
        );
        Late::open(&late.ended);
        r
    });
    let refused = r.error.expect("the write is refused");
    assert!(refused.message.contains("revoked"), "{refused:?}");
    assert_eq!(late.written.load(Ordering::SeqCst), 0);
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_scope_is_offered_when_none_is_named() {
    let dir = temp_state_dir("oauth-default-scopes");
    let configure = json!({"enabled": true, "devLoopback": true});
    let e = boot_with(cfg(&dir), Script::new(Act::Deny), Some(configure), true).await;
    assert_eq!(
        e.status().await["scopesOffered"],
        json!(["read", "write", "execute", "network", "control"])
    );
    e.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn grants_are_listed_and_revoked_while_oauth_is_off() {
    let e = env("oauth-off-grants", &["read"], Act::Approve(vec!["read"])).await;
    let t = connect_client(&e, "Claude", "read").await;
    let off =
        e.w.request("oauth.configure", json!({"enabled": false}))
            .await;
    assert!(off.error.is_none(), "{off:?}");
    assert_eq!(e.status().await["grants"], json!({"active": 1, "total": 1}));
    let listed = e.w.request("oauth.grants", json!({})).await;
    assert!(listed.error.is_none(), "{listed:?}");
    let id = listed.payload["grants"][0]["id"].clone();
    let revoked = e.w.request("oauth.revoke", json!({"grantId": id})).await;
    assert_eq!(revoked.payload["revoked"], true, "{revoked:?}");
    let on = e.w.request("oauth.configure", dev(&["read"])).await;
    assert!(on.error.is_none(), "{on:?}");
    assert_eq!(
        e.call(&t.access, "workspace_info", json!({}))
            .await
            .status(),
        401
    );
    e.g.shutdown().await;
}
