//! Black-box authentication policy matrix (auth contract v1), across Local HTTP, the Cloudflare Named Tunnel (OAuth
//! and Access modes), the bearer Quick Tunnel and the OAuth Quick Tunnel. The Edge is the MOCK from
//! `codemcp_cf_tunnel::mock_edge`; nothing leaves loopback.
#![allow(missing_docs)]

use crate::common::*;
use base64::Engine;
use codemcp_cf_tunnel::mock_edge::{MockEdge, MockEdgeOptions, MockRequest};
use codemcp_cloudflare::{Jwk, JwksSource};
use codemcp_gateway::cloudflare::CloudflareSeams;
use codemcp_gateway::run::{Running, StartOptions};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use rsa::pkcs1::EncodeRsaPrivateKey;
use rsa::traits::PublicKeyParts;
use rsa::{RsaPrivateKey, RsaPublicKey};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

const HOST: &str = "mcp.example.com";
const QUICK_HOST: &str = "quiet-fake-tunnel.trycloudflare.com";
const TEAM: &str = "acme.cloudflareaccess.com";
const AUD: &str = "aud-xyz";
const TUNNEL_ID: &str = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const SECRET: &[u8] = b"connector-secret";
const REDIRECT: &str = "https://claude.ai/api/mcp/auth_callback";
const LIVE: Duration = Duration::from_secs(20);
const PRM: &str = "/.well-known/oauth-protected-resource/mcp";

// ---- Access assertions ---------------------------------------------------------------------------------------

struct Keys {
    enc: EncodingKey,
    jwk: Jwk,
}

struct Static(Jwk);
impl JwksSource for Static {
    fn fetch(&self) -> Pin<Box<dyn Future<Output = Result<Vec<Jwk>, String>> + Send + '_>> {
        let k = self.0.clone();
        Box::pin(async move { Ok(vec![k]) })
    }
}

static KEYS: LazyLock<Keys> = LazyLock::new(|| {
    let key = RsaPrivateKey::new(&mut rand08::thread_rng(), 2048).unwrap();
    let pem = key.to_pkcs1_pem(rsa::pkcs8::LineEnding::LF).unwrap();
    let p = RsaPublicKey::from(&key);
    let b64 = |b: Vec<u8>| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b);
    Keys {
        enc: EncodingKey::from_rsa_pem(pem.as_bytes()).unwrap(),
        jwk: Jwk {
            kid: "k1".into(),
            kty: "RSA".into(),
            n: b64(p.n().to_bytes_be()),
            e: b64(p.e().to_bytes_be()),
        },
    }
});

fn assertion(over: Value) -> String {
    let now = now_ms() / 1000;
    let mut c = json!({"iss": format!("https://{TEAM}"), "aud": [AUD], "sub": "u1", "email": "alice@example.com", "nbf": now - 5, "exp": now + 300});
    for (k, v) in over.as_object().unwrap() {
        c[k] = v.clone();
    }
    let mut h = Header::new(Algorithm::RS256);
    h.kid = Some("k1".into());
    encode(&h, &c, &KEYS.enc).unwrap()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

// ---- one request, over loopback HTTP or through the mock Edge -------------------------------------------------

struct Resp {
    status: u16,
    www: String,
    location: String,
    cookie: String,
    session: Option<String>,
    body: Value,
}

enum Via<'a> {
    /// A loopback base such as `http://127.0.0.1:1234`.
    Http(String),
    Edge(&'a MockEdge, &'a str),
}

impl Via<'_> {
    async fn send(
        &self,
        method: &str,
        path: &str,
        headers: &[(&str, String)],
        body: String,
    ) -> Resp {
        let (status, got, bytes): (u16, Vec<(String, String)>, Vec<u8>) = match self {
            Via::Http(base) => {
                let c = reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .no_proxy()
                    .timeout(LIVE)
                    .build()
                    .unwrap();
                let mut r = c.request(method.parse().unwrap(), format!("{base}{path}"));
                for (k, v) in headers {
                    r = r.header(*k, v);
                }
                let r = r.body(body).send().await.unwrap();
                let status = r.status().as_u16();
                let got = r
                    .headers()
                    .iter()
                    .map(|(k, v)| {
                        (
                            k.as_str().to_owned(),
                            v.to_str().unwrap_or_default().to_owned(),
                        )
                    })
                    .collect();
                (status, got, r.bytes().await.unwrap().to_vec())
            }
            Via::Edge(edge, host) => {
                let mut r = if method == "GET" {
                    MockRequest::get(host, path)
                } else {
                    MockRequest::post_json(host, path, &body)
                };
                if method != "GET" {
                    r.headers
                        .retain(|(k, _)| !k.eq_ignore_ascii_case("content-type"));
                }
                for (k, v) in headers {
                    r.headers.push(((*k).to_owned(), v.clone()));
                }
                r.headers
                    .push(("Cf-Connecting-Ip".into(), "203.0.113.9".into()));
                let r = edge.request(r).await.unwrap();
                (r.status, r.headers.clone(), r.body)
            }
        };
        let head = |name: &str| {
            got.iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.clone())
        };
        Resp {
            status,
            www: head("www-authenticate").unwrap_or_default(),
            location: head("location").unwrap_or_default(),
            cookie: head("set-cookie")
                .unwrap_or_default()
                .split(';')
                .next()
                .unwrap_or_default()
                .to_owned(),
            session: head("mcp-session-id"),
            body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        }
    }

    /// A legacy-era request (the era with sessions) carrying exactly the given headers.
    async fn rpc(
        &self,
        headers: &[(&str, String)],
        session: Option<&str>,
        method: &str,
        params: Value,
    ) -> Resp {
        let mut all = vec![
            ("content-type", "application/json".to_owned()),
            ("accept", "application/json, text/event-stream".to_owned()),
        ];
        all.extend_from_slice(headers);
        if let Some(s) = session {
            all.push(("mcp-session-id", s.to_owned()));
        }
        let mut msg = json!({"jsonrpc": "2.0", "method": method, "params": params});
        if !method.starts_with("notifications/") {
            msg["id"] = json!(1);
        }
        self.send("POST", "/mcp", &all, msg.to_string()).await
    }

    async fn init_with(&self, headers: &[(&str, String)]) -> Resp {
        self.rpc(
            headers,
            None,
            "initialize",
            json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}),
        )
        .await
    }

    async fn init(&self, token: &str) -> Resp {
        self.init_with(&bearer(token)).await
    }

    async fn open(&self, headers: &[(&str, String)]) -> String {
        let r = self.init_with(headers).await;
        assert_eq!(r.status, 200, "initialize: {} {}", r.www, r.body);
        let s = r.session.expect("session id");
        self.rpc(headers, Some(&s), "notifications/initialized", json!({}))
            .await;
        s
    }

    async fn call(
        &self,
        headers: &[(&str, String)],
        session: &str,
        tool: &str,
        args: Value,
    ) -> Resp {
        self.rpc(
            headers,
            Some(session),
            "tools/call",
            json!({"name": tool, "arguments": args}),
        )
        .await
    }

    async fn info(&self, headers: &[(&str, String)], session: &str) -> Resp {
        self.call(headers, session, "workspace_info", json!({}))
            .await
    }
}

fn bearer(token: &str) -> Vec<(&'static str, String)> {
    vec![("authorization", format!("Bearer {token}"))]
}

fn succeeded(r: &Resp) -> bool {
    r.status == 200 && r.body.get("result").is_some() && r.body["result"]["isError"] != json!(true)
}

/// 401 that never invites a weaker identity. `resource` = the PRM URL the challenge must advertise, or none at all.
#[track_caller]
fn challenged(r: &Resp, resource: Option<&str>, what: &str) {
    assert_eq!(r.status, 401, "{what}: {} {}", r.www, r.body);
    assert!(r.www.starts_with("Bearer"), "{what}: challenge {:?}", r.www);
    match resource {
        Some(u) => assert!(
            r.www.contains(&format!("resource_metadata=\"{u}\"")),
            "{what}: challenge {:?} lacks resource_metadata {u}",
            r.www
        ),
        None => assert!(
            !r.www.contains("resource_metadata"),
            "{what}: unexpected resource_metadata in {:?}",
            r.www
        ),
    }
}

#[track_caller]
fn invalid_token(r: &Resp, what: &str) {
    assert_eq!(r.status, 401, "{what}: {} {}", r.www, r.body);
    assert!(
        r.www.contains("error=\"invalid_token\""),
        "{what}: challenge {:?}",
        r.www
    );
}

#[track_caller]
fn invalid_request(r: &Resp, what: &str) {
    assert_eq!(r.status, 400, "{what}: {} {}", r.www, r.body);
    assert!(
        r.www.contains("error=\"invalid_request\""),
        "{what}: challenge {:?}",
        r.www
    );
}

// ---- the gateway under test -----------------------------------------------------------------------------------

fn window() -> Responder {
    Arc::new(|e| match e.method.as_deref() {
        Some("ui.oauth.consent") => Some(Ok(json!({
            "consentId": e.payload["consentId"], "decisionToken": e.payload["decisionToken"],
            "approve": true, "scopes": ["read"],
        }))),
        Some("host.exec") => Some(Ok(json!({
            "content": [{"type": "text", "text": "ok"}],
            "structuredContent": {"tool": e.payload["tool"], "caller": e.payload["callerId"]},
        }))),
        _ => None,
    })
}

struct Env {
    dir: PathBuf,
    g: Running,
    edge: MockEdge,
    w: Client,
    quick_api: tokio::task::JoinHandle<()>,
}

/// Minimal fake of the public Quick Tunnel API.
async fn fake_quick_api() -> (String, tokio::task::JoinHandle<()>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let body = format!(
        r#"{{"success":true,"result":{{"id":"{TUNNEL_ID}","hostname":"{QUICK_HOST}","account_tag":"acct","secret":"{}"}},"errors":[]}}"#,
        base64::engine::general_purpose::STANDARD.encode(SECRET)
    );
    let t = tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(resp.as_bytes()).await;
        }
    });
    (url, t)
}

async fn start_gateway(dir: &std::path::Path, edge: &MockEdge, quick: String) -> (Running, Client) {
    let g = start_with(
        cfg(dir),
        StartOptions {
            cloudflare: CloudflareSeams {
                edge: Some(edge.edge_override()),
                quick_service: Some(quick),
                jwks: Some(Arc::new(|| Box::new(Static(KEYS.jwk.clone())))),
                ready_wait: Some(Duration::from_secs(10)),
            },
            ..StartOptions::default()
        },
    )
    .await
    .unwrap();
    let w = Client::connect(dir, "wa", window()).await;
    w.register("/proj/a").await;
    assert!(w.activate().await.error.is_none());
    let r = w
        .request(
            "policy.set",
            json!({"mode": "full_control", "confirmed": true}),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    (g, w)
}

/// `managed_edge`: true for a Named Tunnel (dashboard config), false for Quick Tunnels.
async fn boot(name: &str, managed_edge: bool) -> Env {
    let dir = temp_state_dir(name);
    let mut o = MockEdgeOptions::new("acct", SECRET, TUNNEL_ID.parse().unwrap());
    o.remotely_managed = managed_edge;
    let edge = MockEdge::start(o).await;
    let (api, quick_api) = fake_quick_api().await;
    let (g, w) = start_gateway(&dir, &edge, api).await;
    Env {
        dir,
        g,
        edge,
        w,
        quick_api,
    }
}

impl Env {
    async fn ok(&self, method: &str, payload: Value) -> Value {
        let r = self.w.request(method, payload).await;
        assert!(r.error.is_none(), "{method}: {r:?}");
        r.payload
    }

    async fn refused(&self, method: &str, payload: Value, key: &str) {
        let r = self.w.request(method, payload).await;
        let e = r
            .error
            .unwrap_or_else(|| panic!("{method} must fail with {key}"));
        assert!(e.message.starts_with(&format!("{key}:")), "{key}: {e:?}");
    }

    async fn auth(&self) -> Value {
        self.ok("auth.status", json!({})).await
    }

    async fn preview(&self, require: bool, oauth: bool, bearer: bool) -> Value {
        self.ok(
            "auth.preview",
            json!({"requireAuth": require, "oauth": oauth, "bearer": bearer}),
        )
        .await
    }

    async fn apply(&self, require: bool, oauth: bool, bearer: bool) -> Value {
        let p = self.preview(require, oauth, bearer).await;
        self.ok(
            "auth.apply",
            json!({"requireAuth": require, "oauth": oauth, "bearer": bearer, "revision": p["revision"], "acknowledge": !require}),
        )
        .await
    }

    /// `(secret, id)` of a new managed token.
    async fn token(&self, name: &str, connections: &[&str], scopes: &[&str]) -> (String, String) {
        let v = self
            .ok(
                "tokens.create",
                json!({"name": name, "connections": connections, "scopes": scopes}),
            )
            .await;
        (
            v["secret"].as_str().unwrap().to_owned(),
            v["token"]["id"].as_str().unwrap().to_owned(),
        )
    }

    /// Local `/mcp`: (transport, system token).
    fn local(&self) -> (Via<'static>, String) {
        let v: Value =
            serde_json::from_slice(&std::fs::read(self.dir.join("mcp-endpoint.json")).unwrap())
                .unwrap();
        let url = v["url"].as_str().unwrap();
        (
            Via::Http(url.strip_suffix("/mcp").unwrap().to_owned()),
            v["token"].as_str().unwrap_or_default().to_owned(),
        )
    }

    fn named(&self) -> Via<'_> {
        Via::Edge(&self.edge, HOST)
    }

    fn quick(&self) -> Via<'_> {
        Via::Edge(&self.edge, QUICK_HOST)
    }

    async fn publish_named(&self, params: Value) {
        let e = base64::engine::general_purpose::STANDARD;
        let connector = e.encode(format!(
            r#"{{"a":"acct","s":"{}","t":"{TUNNEL_ID}"}}"#,
            e.encode(SECRET)
        ));
        let mut p = json!({"token": connector, "hostname": HOST});
        for (k, v) in params.as_object().unwrap() {
            p[k] = v.clone();
        }
        self.ok("tunnel.cloudflare.configure", p).await;
        assert!(self.edge.wait_registrations(1, LIVE).await);
        self.edge
            .push_config(1, r#"{"ingress":[{"service":"http://localhost:1"}]}"#)
            .await
            .unwrap();
        for _ in 0..200 {
            if self.ok("tunnel.cloudflare.status", json!({})).await["named"]["state"] == "ready" {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("named tunnel never ready");
    }

    /// The Named Tunnel in `oauth` mode (the route that takes both methods).
    async fn named_oauth(name: &str) -> Env {
        let e = boot(name, true).await;
        e.ok(
            "oauth.configure",
            json!({"enabled": true, "publicUrl": format!("https://{HOST}"), "scopes": ["read"]}),
        )
        .await;
        e.publish_named(json!({"authMode": "oauth"})).await;
        e
    }

    async fn end(self) {
        self.w.close();
        self.g.shutdown().await;
        self.edge.shutdown();
        self.quick_api.abort();
    }
}

fn route(snapshot: &Value, id: &str) -> Value {
    snapshot["routes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == id)
        .unwrap_or_else(|| panic!("no route {id} in {snapshot}"))
        .clone()
}

fn keys_of(v: &Value) -> Vec<&str> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|i| i["key"].as_str().unwrap())
        .collect()
}

fn form(pairs: &[(&str, &str)]) -> String {
    let mut s = url::form_urlencoded::Serializer::new(String::new());
    s.extend_pairs(pairs);
    s.finish()
}

/// Registration, consent and code exchange against `resource` (scope `read`); returns the access token.
async fn oauth_token(via: &Via<'_>, resource: &str) -> String {
    let json_type = [("content-type", "application/json".to_owned())];
    let reg = via
        .send(
            "POST",
            "/register",
            &json_type,
            json!({"client_name": "Matrix", "redirect_uris": [REDIRECT], "token_endpoint_auth_method": "none"}).to_string(),
        )
        .await;
    assert_eq!(reg.status, 201, "register: {}", reg.body);
    let client = reg.body["client_id"].as_str().unwrap().to_owned();
    let verifier = format!("matrix-{}", "v".repeat(43));
    let challenge = codemcp_oauth::pkce_challenge(&verifier);
    let q = form(&[
        ("response_type", "code"),
        ("client_id", &client),
        ("redirect_uri", REDIRECT),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        ("state", "st"),
        ("scope", "read"),
        ("resource", resource),
    ]);
    let begin = via
        .send("GET", &format!("/authorize?{q}"), &[], String::new())
        .await;
    assert_eq!(begin.status, 200, "authorize: {}", begin.body);
    let tx = begin
        .cookie
        .strip_prefix("cm_oauth_bind_")
        .and_then(|c| c.split('=').next())
        .expect("binding cookie");
    let cookie = [("cookie", begin.cookie.clone())];
    let mut location = String::new();
    for _ in 0..400 {
        let r = via
            .send(
                "GET",
                &format!("/authorize/status?tx={tx}"),
                &cookie,
                String::new(),
            )
            .await;
        if r.status == 302 {
            location = r.location;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let code = Url::parse(&location)
        .expect("consent resolved")
        .query_pairs()
        .find(|(k, _)| k == "code")
        .map(|(_, v)| v.into_owned())
        .expect("authorization code");
    let r = via
        .send(
            "POST",
            "/token",
            &[(
                "content-type",
                "application/x-www-form-urlencoded".to_owned(),
            )],
            form(&[
                ("grant_type", "authorization_code"),
                ("code", &code),
                ("redirect_uri", REDIRECT),
                ("client_id", &client),
                ("code_verifier", &verifier),
                ("resource", resource),
            ]),
        )
        .await;
    assert_eq!(r.status, 200, "token: {}", r.body);
    r.body["access_token"].as_str().unwrap().to_owned()
}

// ---- Local HTTP -----------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn local_missing_invalid_and_conflicting_credentials() {
    let e = boot("mx-local-creds", false).await;
    let (l, system) = e.local();
    challenged(&l.init_with(&[]).await, None, "no credential");
    invalid_token(&l.init("garbage").await, "unknown token");
    assert_eq!(l.init(&system).await.status, 200, "system token");

    let basic = [("authorization", "Basic Zm9vOmJhcg==".to_owned())];
    challenged(&l.init_with(&basic).await, None, "unsupported scheme");
    for bad in ["Bearer a b", "Bearer "] {
        let h = [("authorization", bad.to_owned())];
        invalid_request(&l.init_with(&h).await, &format!("malformed {bad:?}"));
    }
    let mut two = bearer(&system);
    two.extend(bearer("garbage"));
    invalid_request(&l.init_with(&two).await, "valid + invalid Authorization");
    two.reverse();
    invalid_request(&l.init_with(&two).await, "invalid + valid Authorization");

    // A token is only good for the connections it names.
    for connection in ["remote", "named"] {
        let (t, _) = e.token(connection, &[connection], &["read"]).await;
        invalid_token(
            &l.init(&t).await,
            &format!("{connection}-only token on local"),
        );
    }
    e.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn local_expired_and_revoked_tokens_stop_open_sessions() {
    let e = boot("mx-local-expiry", false).await;
    let (l, _) = e.local();
    let at = now_ms() + 2500;
    let v = e
        .ok(
            "tokens.create",
            json!({"name": "short", "expiry": {"atUnixMs": at}}),
        )
        .await;
    let short = v["secret"].as_str().unwrap().to_owned();
    let (gone, gone_id) = e.token("gone", &["local"], &["read"]).await;
    let s1 = l.open(&bearer(&short)).await;
    let s2 = l.open(&bearer(&gone)).await;
    e.ok("tokens.revoke", json!({"id": gone_id})).await;
    invalid_token(&l.info(&bearer(&gone), &s2).await, "revoked, open session");
    invalid_token(&l.init(&gone).await, "revoked, new session");
    tokio::time::sleep(Duration::from_millis(at.saturating_sub(now_ms()) + 200)).await;
    invalid_token(&l.info(&bearer(&short), &s1).await, "expired, open session");
    invalid_token(&l.init(&short).await, "expired, new session");
    e.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn local_sessions_are_bound_to_their_principal_and_follow_scope_reductions() {
    let e = boot("mx-local-session", false).await;
    let (l, system) = e.local();
    let (a, a_id) = e.token("a", &["local"], &["read", "write"]).await;
    let (b, _) = e.token("b", &["local"], &["read", "write"]).await;
    let session = l.open(&bearer(&a)).await;
    let write = json!({"path": "a.txt", "content": "x"});
    assert!(succeeded(
        &l.call(&bearer(&a), &session, "write_file", write.clone())
            .await
    ));

    for (other, what) in [
        (b.as_str(), "another token"),
        (system.as_str(), "system token"),
    ] {
        let r = l.info(&bearer(other), &session).await;
        assert!(!succeeded(&r), "{what} used A's session: {}", r.body);
        assert!((400..500).contains(&r.status), "{what}: {}", r.status);
    }
    let r = l.info(&[], &session).await;
    assert_eq!(r.status, 401, "session id is not a credential");
    assert!(
        succeeded(&l.info(&bearer(&a), &session).await),
        "owner keeps it"
    );

    e.ok("tokens.update", json!({"id": a_id, "scopes": ["read"]}))
        .await;
    let before = e.w.exec_seen.load(std::sync::atomic::Ordering::Relaxed);
    let r = l.call(&bearer(&a), &session, "write_file", write).await;
    assert!(!succeeded(&r), "write after reduction: {}", r.body);
    assert_eq!(
        e.w.exec_seen.load(std::sync::atomic::Ordering::Relaxed),
        before,
        "nothing reached the workspace"
    );
    e.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_token_granted_write_can_use_it_over_the_quick_tunnel() {
    let e = boot("mx-route-scope", false).await;
    e.ok(
        "tunnel.cloudflare.quick.start",
        json!({"acknowledge": true}),
    )
    .await;
    assert!(e.edge.wait_registrations(1, LIVE).await);
    let (t, _) = e.token("writer", &["local", "remote"], &["write"]).await;
    let quick = e.quick();
    let session = quick.open(&bearer(&t)).await;
    let r = quick
        .call(
            &bearer(&t),
            &session,
            "write_file",
            json!({"path": "a.txt", "content": "x"}),
        )
        .await;
    assert!(succeeded(&r), "{}", r.body);
    // Workspace policy is a per-call denial, not an authentication failure.
    e.ok(
        "policy.set",
        json!({"mode": "read_only", "confirmed": true}),
    )
    .await;
    let (l, _) = e.local();
    let session = l.open(&bearer(&t)).await;
    let r = l
        .call(
            &bearer(&t),
            &session,
            "write_file",
            json!({"path": "a.txt", "content": "x"}),
        )
        .await;
    assert!(!succeeded(&r), "{}", r.body);
    e.end().await;
}

// ---- switches, preview and restrictions -----------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn preview_changes_nothing_and_apply_is_guarded() {
    let e = boot("mx-apply", false).await;
    let (l, system) = e.local();
    let before = e.auth().await;
    assert_eq!(before["requireAuth"], true);
    assert_eq!(before["methods"], json!({"oauth": false, "bearer": true}));
    assert_eq!(route(&before, "local")["supported"], json!(["bearer"]));
    assert_eq!(route(&before, "local")["effective"], json!(["bearer"]));

    let p = e.preview(true, false, false).await;
    assert!(keys_of(&p["blockers"]).contains(&"method_required"), "{p}");
    e.refused(
        "auth.apply",
        json!({"requireAuth": true, "oauth": false, "bearer": false, "revision": p["revision"]}),
        "method_required",
    )
    .await;
    let p = e.preview(false, false, true).await;
    assert_eq!(
        p["reduces"], false,
        "dropping auth takes nothing from anyone: {p}"
    );
    e.refused(
        "auth.apply",
        json!({"requireAuth": false, "oauth": false, "bearer": true, "revision": p["revision"]}),
        "confirmation_required",
    )
    .await;
    assert_eq!(e.auth().await, before, "nothing changed");
    challenged(&l.init_with(&[]).await, None, "still protected");
    assert_eq!(l.init(&system).await.status, 200);

    // A revision the user no longer sees cannot be applied.
    let stale = e.preview(false, false, true).await["revision"].clone();
    e.ok(
        "oauth.configure",
        json!({"enabled": true, "devLoopback": true}),
    )
    .await;
    e.refused(
        "auth.apply",
        json!({"requireAuth": false, "oauth": false, "bearer": true, "revision": stale, "acknowledge": true}),
        "stale_revision",
    )
    .await;
    challenged(&l.init_with(&[]).await, None, "stale apply changed nothing");

    // The method switches cannot be reached by MCP callers.
    for method in ["auth_apply", "auth.apply"] {
        let s = l.open(&bearer(&system)).await;
        let r = l
            .call(
                &bearer(&system),
                &s,
                method,
                json!({"requireAuth": false, "oauth": false, "bearer": false, "acknowledge": true}),
            )
            .await;
        assert!(!succeeded(&r), "{method}: {}", r.body);
    }
    assert_eq!(e.auth().await["requireAuth"], true);
    e.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_descriptor_write_failure_does_not_fail_an_applied_policy() {
    let e = boot("mx-descriptor-failure", false).await;
    e.ok(
        "oauth.configure",
        json!({"enabled": true, "devLoopback": true, "scopes": ["read"]}),
    )
    .await;
    // A directory where the file belongs: every rewrite fails.
    let descriptor = e.dir.join("mcp-endpoint.json");
    std::fs::remove_file(&descriptor).unwrap();
    std::fs::create_dir(&descriptor).unwrap();

    let s = e.apply(true, true, false).await;
    assert_eq!(s["methods"], json!({"oauth": true, "bearer": false}));
    assert_eq!(e.auth().await["revision"], s["revision"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn disabling_bearer_ends_its_sessions_and_keeps_oauth() {
    let e = boot("mx-disable-bearer", false).await;
    e.ok(
        "oauth.configure",
        json!({"enabled": true, "devLoopback": true, "scopes": ["read"]}),
    )
    .await;
    let st = e.ok("oauth.status", json!({})).await;
    let oauth_origin = Via::Http(st["localOriginUrl"].as_str().unwrap().to_owned());
    let access = oauth_token(&oauth_origin, st["mcpUrl"].as_str().unwrap()).await;
    let (l, system) = e.local();
    let (t, _) = e.token("t", &["local"], &["read"]).await;
    let session = l.open(&bearer(&t)).await;

    // An OAuth access token has a different audience: it is no credential for Local HTTP.
    invalid_token(&l.init(&access).await, "oauth token on local /mcp");
    // And a managed or system token is none for the OAuth origin.
    for wrong in [&t, &system] {
        invalid_token(
            &oauth_origin.init(wrong).await,
            "bearer token on oauth origin",
        );
    }

    let p = e.preview(true, true, false).await;
    assert_eq!(p["reduces"], true, "{p}");
    assert!(p["sessions"]["bearer"].as_u64().unwrap() >= 1, "{p}");
    assert!(
        succeeded(&l.info(&bearer(&t), &session).await),
        "preview only"
    );

    let s = e.apply(true, true, false).await;
    assert_eq!(s["methods"], json!({"oauth": true, "bearer": false}));
    assert_eq!(route(&s, "local")["effective"], json!([]));
    assert!(
        keys_of(&route(&s, "local")["issues"]).contains(&"method_disabled"),
        "{s}"
    );
    invalid_token(
        &l.info(&bearer(&t), &session).await,
        "disabled, open session",
    );
    invalid_token(&l.init(&t).await, "disabled, managed token");
    invalid_token(&l.init(&system).await, "disabled, system token");
    challenged(
        &l.init_with(&[]).await,
        None,
        "local never advertises OAuth",
    );
    assert_eq!(
        oauth_origin.init(&access).await.status,
        200,
        "oauth unaffected"
    );
    // The only remaining method cannot be switched off through OAuth's own settings.
    e.refused(
        "oauth.configure",
        json!({"enabled": false}),
        "method_required",
    )
    .await;
    assert_eq!(oauth_origin.init(&access).await.status, 200, "still on");

    e.apply(true, true, true).await;
    assert_eq!(l.init(&t).await.status, 200, "re-enabled");
    let r = l.info(&bearer(&t), &session).await;
    assert!(
        !succeeded(&r),
        "the ended session does not come back: {}",
        r.body
    );
    e.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn off_is_loopback_only_runtime_only_and_ends_with_its_sessions() {
    let e = boot("mx-off", false).await;
    let s = e.apply(false, false, true).await;
    assert_eq!(s["requireAuth"], false);
    let (l, _) = e.local();
    let session = l.open(&[]).await;
    assert!(succeeded(&l.info(&[], &session).await));
    for (name, value) in [
        ("host", "evil.example.com"),
        ("origin", "https://evil.example.com"),
    ] {
        let r = l.init_with(&[(name, value.to_owned())]).await;
        assert_eq!(r.status, 403, "anonymous with foreign {name}: {}", r.body);
    }

    // Exposing the endpoint is refused while authentication is off, or turns it back on: never anonymous exposure.
    let r =
        e.w.request(
            "tunnel.cloudflare.quick.start",
            json!({"acknowledge": true}),
        )
        .await;
    if r.error.is_none() {
        assert_eq!(e.auth().await["requireAuth"], true);
        e.ok("tunnel.cloudflare.stop", json!({"mode": "quick"}))
            .await;
        e.apply(false, false, true).await;
    }

    e.apply(true, false, true).await;
    let r = l.info(&[], &session).await;
    assert!(!succeeded(&r), "anonymous session survived: {}", r.body);
    assert_eq!(r.status, 401);

    // Runtime only: a restart requires authentication again.
    e.apply(false, false, true).await;
    let Env {
        dir,
        g,
        edge,
        w,
        quick_api,
    } = e;
    w.close();
    g.shutdown().await;
    let (api, api2) = fake_quick_api().await;
    let (g, w) = start_gateway(&dir, &edge, api).await;
    let e = Env {
        dir,
        g,
        edge,
        w,
        quick_api: api2,
    };
    quick_api.abort();
    assert_eq!(e.auth().await["requireAuth"], true);
    challenged(&e.local().0.init_with(&[]).await, None, "after restart");
    e.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn off_is_refused_while_a_public_ingress_exists() {
    let e = boot("mx-off-blocked", false).await;
    for (configure, params, blocker, undo, undo_params) in [
        (
            "tunnel.openai.configure",
            json!({"tunnelId": "t1", "apiKey": "sk-test"}),
            "openai_tunnel_configured",
            "tunnel.openai.clear",
            json!({}),
        ),
        (
            "tunnel.cloudflare.quick.start",
            json!({"acknowledge": true}),
            "quick_tunnel_configured",
            "tunnel.cloudflare.stop",
            json!({"mode": "quick"}),
        ),
    ] {
        e.ok(configure, params).await;
        let s = e.auth().await;
        assert!(keys_of(&s["offBlockers"]).contains(&blocker), "{s}");
        let p = e.preview(false, false, true).await;
        assert!(keys_of(&p["blockers"]).contains(&blocker), "{p}");
        e.refused(
            "auth.apply",
            json!({"requireAuth": false, "oauth": false, "bearer": true, "revision": p["revision"], "acknowledge": true}),
            blocker,
        )
        .await;
        assert_eq!(e.auth().await["requireAuth"], true);
        let r =
            e.w.request(
                "ingress.setLocalAuth",
                json!({"mode": "none", "acknowledge": true}),
            )
            .await;
        assert!(r.error.is_some(), "setLocalAuth bypassed {blocker}");
        e.ok(undo, undo_params).await;
    }

    // An active OAuth origin blocks too; the apply never changes a method on its own.
    e.ok(
        "oauth.configure",
        json!({"enabled": true, "devLoopback": true}),
    )
    .await;
    let p = e.preview(false, true, true).await;
    assert!(keys_of(&p["blockers"]).contains(&"oauth_enabled"), "{p}");
    e.refused(
        "auth.apply",
        json!({"requireAuth": false, "oauth": true, "bearer": true, "revision": p["revision"], "acknowledge": true}),
        "oauth_enabled",
    )
    .await;
    assert_eq!(e.ok("oauth.status", json!({})).await["enabled"], true);
    e.ok("oauth.configure", json!({"enabled": false})).await;
    assert_eq!(e.apply(false, false, true).await["requireAuth"], false);
    e.end().await;
}

// ---- upgrade --------------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upgraded_state_keeps_its_access_without_new_methods_or_grants() {
    for oauth_was_on in [false, true] {
        let e = boot("mx-upgrade", false).await;
        if oauth_was_on {
            e.ok(
                "oauth.configure",
                json!({"enabled": true, "devLoopback": true}),
            )
            .await;
        }
        let (old, _) = e.token("old", &["local", "remote"], &["read"]).await;
        let Env {
            dir,
            g,
            edge,
            w,
            quick_api,
        } = e;
        w.close();
        g.shutdown().await;
        quick_api.abort();
        // What a previous version wrote: no auth policy file.
        let _ = std::fs::remove_file(dir.join("auth").join("policy.json"));

        let (api, quick_api) = fake_quick_api().await;
        let (g, w) = start_gateway(&dir, &edge, api).await;
        let e = Env {
            dir,
            g,
            edge,
            w,
            quick_api,
        };
        let s = e.auth().await;
        assert_eq!(s["requireAuth"], true);
        assert_eq!(s["methods"], json!({"oauth": oauth_was_on, "bearer": true}));
        let (l, _) = e.local();
        assert_eq!(l.init(&old).await.status, 200, "managed token");
        let system = e.local().1;
        assert_eq!(l.init(&system).await.status, 200, "system token");
        let list = e.ok("tokens.list", json!({})).await;
        assert_eq!(list["tokens"][0]["connections"], json!(["local", "remote"]));
        assert_eq!(list["tokens"][0]["scopes"], json!(["read"]));
        assert_eq!(list["tokens"][0]["effective"]["named"], json!([]), "{list}");

        // The bearer switch survives a restart.
        if oauth_was_on {
            e.apply(true, true, false).await;
            let Env {
                dir,
                g,
                edge,
                w,
                quick_api,
            } = e;
            w.close();
            g.shutdown().await;
            quick_api.abort();
            let (api, quick_api) = fake_quick_api().await;
            let (g, w) = start_gateway(&dir, &edge, api).await;
            let e = Env {
                dir,
                g,
                edge,
                w,
                quick_api,
            };
            assert_eq!(
                e.auth().await["methods"],
                json!({"oauth": true, "bearer": false})
            );
            invalid_token(&e.local().0.init(&old).await, "bearer off after restart");
            e.end().await;
        } else {
            e.end().await;
        }
    }
}

// ---- Named Tunnel, oauth mode ---------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_takes_oauth_and_explicitly_granted_tokens_only() {
    let e = Env::named_oauth("mx-named").await;
    let n = e.named();
    let prm = format!("https://{HOST}{PRM}");
    challenged(&n.init_with(&[]).await, Some(&prm), "no credential");
    let m = n.send("GET", PRM, &[], String::new()).await;
    assert_eq!(m.status, 200);
    assert_eq!(m.body["resource"], format!("https://{HOST}/mcp"));
    invalid_token(&n.init("garbage").await, "unknown token");
    let assertion_only = [("cf-access-jwt-assertion", assertion(json!({})))];
    assert_eq!(n.init_with(&assertion_only).await.status, 401);

    let (_, system) = e.local();
    invalid_token(&n.init(&system).await, "system token");
    let (local, _) = e.token("local", &["local"], &["read"]).await;
    let (remote, _) = e.token("remote", &["remote"], &["read"]).await;
    invalid_token(&n.init(&local).await, "local token");
    invalid_token(&n.init(&remote).await, "quick-tunnel token");

    let (named, named_id) = e.token("named", &["named"], &["read"]).await;
    let access = oauth_token(&n, &format!("https://{HOST}/mcp")).await;
    let s = e.auth().await;
    assert_eq!(route(&s, "named")["supported"], json!(["oauth", "bearer"]));
    assert_eq!(route(&s, "named")["effective"], json!(["oauth", "bearer"]));

    let token_session = n.open(&bearer(&named)).await;
    let oauth_session = n.open(&bearer(&access)).await;
    let r = n.info(&bearer(&named), &token_session).await;
    assert!(succeeded(&r), "{}", r.body);
    let who = r.body["result"]["structuredContent"]["caller"].to_string();
    assert!(
        !who.contains("oauth"),
        "token keeps its own identity: {who}"
    );
    let r = n.info(&bearer(&access), &oauth_session).await;
    let who = r.body["result"]["structuredContent"]["caller"].to_string();
    assert!(who.contains("oauth"), "oauth keeps its identity: {who}");

    // Sessions do not move between principals.
    let r = n.info(&bearer(&access), &token_session).await;
    assert!(
        !succeeded(&r),
        "oauth principal took a token session: {}",
        r.body
    );
    let r = n.info(&bearer(&named), &oauth_session).await;
    assert!(!succeeded(&r), "token took an oauth session: {}", r.body);

    // Two credentials are never combined.
    let mut two = bearer(&named);
    two.extend(bearer(&access));
    invalid_request(&n.init_with(&two).await, "two Authorization headers");

    // Valid identity, scope not granted.
    let r = n
        .call(
            &bearer(&access),
            &oauth_session,
            "run_command",
            json!({"command": "echo hi"}),
        )
        .await;
    assert!(!succeeded(&r), "{}", r.body);

    // The audience is the Named resource: neither Local HTTP nor an unknown resource accepts it.
    invalid_token(&e.local().0.init(&access).await, "oauth token on local");

    e.ok("tokens.revoke", json!({"id": named_id})).await;
    invalid_token(
        &n.info(&bearer(&named), &token_session).await,
        "revoked token",
    );
    let grants = e.ok("oauth.grants", json!({})).await;
    let list = grants["grants"]
        .as_array()
        .or(grants.as_array())
        .cloned()
        .unwrap_or_default();
    assert!(!list.is_empty(), "{grants}");
    for g in list {
        e.ok("oauth.revoke", json!({"grantId": g["id"]})).await;
    }
    invalid_token(
        &n.info(&bearer(&access), &oauth_session).await,
        "revoked grant",
    );
    e.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_method_switches_never_fall_back_to_the_other_method() {
    let e = Env::named_oauth("mx-named-switch").await;
    let n = e.named();
    let (named, _) = e.token("named", &["named"], &["read"]).await;
    let access = oauth_token(&n, &format!("https://{HOST}/mcp")).await;
    let token_session = n.open(&bearer(&named)).await;
    let oauth_session = n.open(&bearer(&access)).await;

    let s = e.apply(true, true, false).await;
    assert_eq!(route(&s, "named")["effective"], json!(["oauth"]));
    invalid_token(
        &n.info(&bearer(&named), &token_session).await,
        "bearer off, open session",
    );
    invalid_token(&n.init(&named).await, "bearer off");
    assert!(succeeded(&n.info(&bearer(&access), &oauth_session).await));
    let prm = format!("https://{HOST}{PRM}");
    challenged(&n.init_with(&[]).await, Some(&prm), "oauth only");

    let s = e.apply(true, false, true).await;
    assert_eq!(route(&s, "named")["effective"], json!(["bearer"]), "{s}");
    let r = n.info(&bearer(&access), &oauth_session).await;
    assert_eq!(
        r.status, 401,
        "oauth off, open session: {} {}",
        r.www, r.body
    );
    invalid_token(&n.init(&access).await, "oauth off");
    assert_eq!(n.init(&named).await.status, 200, "bearer only still works");
    challenged(&n.init_with(&[]).await, None, "bearer only");
    assert_ne!(n.send("GET", PRM, &[], String::new()).await.status, 200);
    e.end().await;
}

// ---- Cloudflare Access ----------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_access_mode_is_its_own_layer() {
    let e = boot("mx-access", true).await;
    e.publish_named(json!({"teamDomain": TEAM, "audience": AUD, "allowed": ["alice@example.com"], "scopes": ["read"]}))
        .await;
    let n = e.named();
    let jwt = |v: Value| vec![("cf-access-jwt-assertion", assertion(v))];
    let (named, _) = e.token("named", &["named"], &["read"]).await;
    let (_, system) = e.local();
    assert_eq!(n.init_with(&[]).await.status, 401, "no assertion");
    for t in [&named, &system] {
        assert_eq!(
            n.init(t).await.status,
            401,
            "a bearer token never satisfies Access"
        );
    }
    let now = now_ms() / 1000;
    for (over, what) in [
        (json!({"aud": ["other"]}), "wrong audience"),
        (
            json!({"iss": "https://evil.cloudflareaccess.com"}),
            "wrong issuer",
        ),
        (json!({"exp": now - 600, "nbf": now - 900}), "expired"),
    ] {
        assert_eq!(n.init_with(&jwt(over)).await.status, 401, "{what}");
    }
    let r = n
        .init_with(&jwt(json!({"email": "mallory@example.com"})))
        .await;
    assert!(
        r.status == 401 || r.status == 403,
        "not allowed: {}",
        r.status
    );

    let session = n.open(&jwt(json!({}))).await;
    assert!(succeeded(&n.info(&jwt(json!({})), &session).await));
    assert_eq!(n.info(&[], &session).await.status, 401);

    let s = e.auth().await;
    let named_route = route(&s, "named");
    assert_eq!(named_route["layer"], "access");
    assert_eq!(named_route["supported"], json!([]));
    assert!(
        keys_of(&s["offBlockers"]).contains(&"named_tunnel_configured"),
        "{s}"
    );
    // The method switches do not alter Access.
    e.ok(
        "oauth.configure",
        json!({"enabled": true, "devLoopback": true}),
    )
    .await;
    e.apply(true, true, false).await;
    assert!(succeeded(&n.info(&jwt(json!({})), &session).await));
    assert_eq!(n.init(&named).await.status, 401);
    e.end().await;
}

// ---- Quick Tunnels --------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn quick_tunnel_takes_only_its_grants_and_follows_the_bearer_switch() {
    let e = boot("mx-quick", false).await;
    let started = e
        .ok(
            "tunnel.cloudflare.quick.start",
            json!({"acknowledge": true}),
        )
        .await;
    let quick_token = started["quick"]["token"].as_str().unwrap().to_owned();
    let q = e.quick();
    challenged(&q.init_with(&[]).await, None, "no credential");
    invalid_token(&q.init("garbage").await, "unknown token");
    let (_, system) = e.local();
    invalid_token(&q.init(&system).await, "system token");
    let (local, _) = e.token("local", &["local"], &["read"]).await;
    let (named, _) = e.token("named", &["named"], &["read"]).await;
    invalid_token(&q.init(&local).await, "local token");
    invalid_token(&q.init(&named).await, "named token");
    let (remote, _) = e.token("remote", &["remote"], &["read"]).await;
    let session = q.open(&bearer(&remote)).await;
    assert!(succeeded(&q.info(&bearer(&remote), &session).await));
    assert_eq!(
        q.init(&quick_token).await.status,
        200,
        "one-off quick token"
    );
    invalid_token(
        &e.local().0.init(&quick_token).await,
        "quick token on local",
    );
    let r = q.info(&bearer(&quick_token), &session).await;
    assert!(
        !succeeded(&r),
        "quick token took another principal's session: {}",
        r.body
    );

    let s = e.auth().await;
    assert_eq!(route(&s, "quick")["effective"], json!(["bearer"]));
    e.ok(
        "oauth.configure",
        json!({"enabled": true, "devLoopback": true}),
    )
    .await;
    let s = e.apply(true, true, false).await;
    assert_eq!(route(&s, "quick")["effective"], json!([]));
    invalid_token(
        &q.info(&bearer(&remote), &session).await,
        "bearer off, open session",
    );
    invalid_token(&q.init(&remote).await, "bearer off, managed");
    invalid_token(&q.init(&quick_token).await, "bearer off, quick token");
    challenged(
        &q.init_with(&[]).await,
        None,
        "quick never advertises OAuth",
    );
    e.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn oauth_quick_tunnel_challenges_and_takes_only_managed_tokens_allowed_on_quick() {
    let e = boot("mx-oauth-quick", false).await;
    e.ok(
        "oauth.configure",
        json!({"enabled": true, "scopes": ["read"]}),
    )
    .await;
    assert!(e.edge.wait_registrations(1, LIVE).await);
    let q = e.quick();
    let st = e.ok("oauth.status", json!({})).await;
    assert_eq!(st["mcpUrl"], format!("https://{QUICK_HOST}/mcp"));
    let prm = format!("https://{QUICK_HOST}{PRM}");
    challenged(&q.init_with(&[]).await, Some(&prm), "no credential");
    let m = q.send("GET", PRM, &[], String::new()).await;
    assert_eq!(m.body["resource"], format!("https://{QUICK_HOST}/mcp"));

    let (_, system) = e.local();
    let (every, _) = e
        .token("every", &["local", "remote", "named"], &["read"])
        .await;
    let (here, _) = e.token("here", &["local"], &["read"]).await;
    for t in ["garbage", &system, &here] {
        invalid_token(&q.init(t).await, "bearer token on the OAuth origin");
    }
    assert_eq!(q.init(&every).await.status, 200, "as on a Named Tunnel");
    let s = e.auth().await;
    assert_eq!(route(&s, "oauth")["supported"], json!(["oauth", "bearer"]));
    assert_eq!(route(&s, "oauth")["effective"], json!(["oauth", "bearer"]));

    let access = oauth_token(&q, &format!("https://{QUICK_HOST}/mcp")).await;
    let session = q.open(&bearer(&access)).await;
    assert!(succeeded(&q.info(&bearer(&access), &session).await));
    invalid_token(&e.local().0.init(&access).await, "oauth token on local");

    let s = e.apply(true, false, true).await;
    assert_eq!(route(&s, "oauth")["effective"], json!([]), "{s}");
    // Turning OAuth off takes its Quick Tunnel down with it: nothing is left to present the token to.
    eventually(|| e.edge.unregistered(), "oauth quick tunnel stops").await;
    e.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_bearer_scheme_is_case_insensitive_on_every_route() {
    let e = Env::named_oauth("mx-scheme-case").await;
    let lower = |t: &str| [("authorization", format!("bearer {t}"))];
    let (local, system) = e.local();
    assert_eq!(local.init_with(&lower(&system)).await.status, 200, "local");
    let (named, _) = e.token("named", &["named"], &["read"]).await;
    assert_eq!(
        e.named().init_with(&lower(&named)).await.status,
        200,
        "named"
    );
    e.ok(
        "tunnel.cloudflare.quick.start",
        json!({"acknowledge": true}),
    )
    .await;
    let (remote, _) = e.token("remote", &["remote"], &["read"]).await;
    assert_eq!(
        e.quick().init_with(&lower(&remote)).await.status,
        200,
        "quick"
    );
    e.end().await;
}
