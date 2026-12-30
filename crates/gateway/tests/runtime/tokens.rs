//! Managed bearer tokens: issuance, persistence and enforcement on every request and open session.
#![allow(missing_docs)]

use crate::common::*;
use codemcp_gateway::run::Running;
use codemcp_gateway::tokens::{Connection, TokenStore};
use codemcp_protocol::{Category, ErrorCode};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn now_ms() -> u64 {
    u64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap()
}

struct Setup {
    dir: std::path::PathBuf,
    g: Running,
    w: Client,
    url: String,
    system: Option<String>,
}

fn descriptor(dir: &Path) -> (String, Option<String>) {
    let v: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    (
        v["url"].as_str().unwrap().to_owned(),
        v["token"].as_str().map(str::to_owned),
    )
}

async fn boot(dir: std::path::PathBuf, responder: Responder, mode: &str) -> Setup {
    let g = start(cfg(&dir)).await.unwrap();
    let w = Client::connect(&dir, "wa", responder).await;
    w.register("/proj/a").await;
    w.activate().await;
    let r = w
        .request("policy.set", json!({"mode": mode, "confirmed": true}))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let (url, system) = descriptor(&dir);
    Setup {
        dir,
        g,
        w,
        url,
        system,
    }
}

async fn setup(name: &str) -> Setup {
    boot(temp_state_dir(name), ok_responder(), "full_control").await
}

impl Setup {
    async fn ok(&self, method: &str, payload: Value) -> Value {
        let r = self.w.request(method, payload).await;
        assert!(r.error.is_none(), "{method}: {r:?}");
        r.payload
    }

    async fn refused(&self, method: &str, payload: Value, slug: &str) {
        let r = self.w.request(method, payload).await;
        let e = r.error.unwrap_or_else(|| panic!("{method} must fail"));
        assert!(e.message.starts_with(&format!("{slug}:")), "{slug}: {e:?}");
    }

    /// Creates a token; returns `(id, secret)`.
    async fn token(&self, payload: Value) -> (String, String) {
        let v = self.ok("tokens.create", payload).await;
        (
            v["token"]["id"].as_str().unwrap().to_owned(),
            v["secret"].as_str().unwrap().to_owned(),
        )
    }

    async fn restart(self) -> Setup {
        let Setup { dir, g, w, .. } = self;
        w.close();
        g.shutdown().await;
        boot(dir, ok_responder(), "full_control").await
    }
}

struct Reply {
    status: u16,
    body: Value,
    session: Option<String>,
}

impl Reply {
    fn tool_error(&self) -> bool {
        self.body["result"]["isError"] == json!(true)
    }

    fn tools(&self) -> Vec<&str> {
        self.body["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect()
    }
}

/// One legacy-era request (the era that has sessions).
async fn rpc(
    url: &str,
    token: Option<&str>,
    session: Option<&str>,
    method: &str,
    params: Value,
) -> Reply {
    let mut r = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap()
        .post(url)
        .header("content-type", "application/json");
    if let Some(t) = token {
        r = r.bearer_auth(t);
    }
    if let Some(s) = session {
        r = r.header("mcp-session-id", s);
    }
    let mut msg = json!({"jsonrpc": "2.0", "method": method, "params": params});
    if !method.starts_with("notifications/") {
        msg["id"] = json!(1);
    }
    let resp = r.body(msg.to_string()).send().await.unwrap();
    let status = resp.status().as_u16();
    let session = resp
        .headers()
        .get("mcp-session-id")
        .map(|v| v.to_str().unwrap().to_owned());
    let body = serde_json::from_str(&resp.text().await.unwrap()).unwrap_or(Value::Null);
    Reply {
        status,
        body,
        session,
    }
}

async fn open_session(url: &str, token: &str) -> String {
    let init = rpc(
        url,
        Some(token),
        None,
        "initialize",
        json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}),
    )
    .await;
    assert_eq!(init.status, 200, "{}", init.body);
    let session = init.session.unwrap();
    rpc(
        url,
        Some(token),
        Some(&session),
        "notifications/initialized",
        json!({}),
    )
    .await;
    session
}

async fn write(url: &str, token: &str, session: &str) -> Reply {
    rpc(
        url,
        Some(token),
        Some(session),
        "tools/call",
        json!({"name": "write_file", "arguments": {"path": "a.txt", "content": "x"}}),
    )
    .await
}

async fn status_of(url: &str, token: &str) -> u16 {
    rpc(
        url,
        Some(token),
        None,
        "initialize",
        json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}),
    )
    .await
    .status
}

/// Every file below the state directory, as text.
fn state_files(dir: &Path) -> String {
    let mut all = String::new();
    let mut todo = vec![dir.to_path_buf()];
    while let Some(d) = todo.pop() {
        for e in std::fs::read_dir(d).unwrap().flatten() {
            if e.path().is_dir() {
                todo.push(e.path());
            } else if let Ok(b) = std::fs::read(e.path()) {
                all.push_str(&String::from_utf8_lossy(&b));
            }
        }
    }
    all
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn defaults_are_read_only_for_a_day_and_the_secret_exists_once() {
    let s = setup("tok-defaults").await;
    let v = s.ok("tokens.create", json!({"name": "CI review"})).await;
    let (token, secret) = (v["token"].clone(), v["secret"].as_str().unwrap().to_owned());
    assert_eq!(token["scopes"], json!(["read"]));
    assert_eq!(token["connections"], json!(["local"]));
    assert_eq!(token["status"], "active");
    let life =
        token["expiresAtUnixMs"].as_u64().unwrap() - token["createdAtUnixMs"].as_u64().unwrap();
    assert_eq!(life, 24 * 3_600_000);
    // Creating a token changes nothing about how the endpoint authenticates.
    let list = s.ok("tokens.list", json!({})).await;
    assert_eq!(list["localHttp"]["auth"], "bearer");
    assert_eq!(list["legacy"]["accepted"], true);

    let session = open_session(&s.url, &secret).await;
    let listed = rpc(
        &s.url,
        Some(&secret),
        Some(&session),
        "tools/list",
        json!({}),
    )
    .await;
    assert!(listed.tools().contains(&"read_file"));
    assert!(!listed.tools().contains(&"write_file"));
    assert!(write(&s.url, &secret, &session).await.tool_error());
    let read = rpc(
        &s.url,
        Some(&secret),
        Some(&session),
        "tools/call",
        json!({"name": "read_file", "arguments": {"path": "a.txt"}}),
    )
    .await;
    assert!(!read.tool_error(), "{}", read.body);

    // Its own principal in the audit trail; the secret is nowhere it could be read back.
    let audit = s.ok("audit.list", json!({})).await;
    let principal = format!("token:{}", token["id"].as_str().unwrap());
    assert!(
        audit["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["principal"] == json!(principal) && e["tool"] == "read_file"),
        "{audit}"
    );
    let hex = secret.rsplit('_').next().unwrap();
    for view in [
        audit,
        s.ok("tokens.list", json!({})).await,
        s.ok("gateway.info", json!({})).await,
        s.ok("trace.list", json!({"scope": "all"})).await,
    ] {
        assert!(!view.to_string().contains(hex), "{view}");
    }
    assert!(!state_files(&s.dir).contains(hex));
    s.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tokens_live_across_restarts_and_their_lifecycle_is_enforced() {
    let s = setup("tok-restart").await;
    let (id, secret) = s
        .token(json!({"name": "a", "expiry": {"preset": "30d"}}))
        .await;
    let s = s.restart().await;
    assert_eq!(status_of(&s.url, &secret).await, 200);
    s.refused("tokens.delete", json!({"id": id}), "still_active")
        .await;
    s.ok("tokens.revoke", json!({"id": id})).await;
    assert_eq!(status_of(&s.url, &secret).await, 401);
    s.refused("tokens.update", json!({"id": id, "name": "b"}), "revoked")
        .await;
    let s = s.restart().await;
    assert_eq!(status_of(&s.url, &secret).await, 401);
    assert_eq!(
        s.ok("tokens.list", json!({})).await["tokens"][0]["status"],
        "revoked"
    );
    s.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn invalid_requests_are_refused() {
    let s = setup("tok-invalid").await;
    for (payload, slug) in [
        (json!({"name": " "}), "invalid_name"),
        (json!({"name": "a", "scopes": []}), "invalid_scopes"),
        (json!({"name": "a", "scopes": ["root"]}), "invalid_scopes"),
        (
            json!({"name": "a", "connections": []}),
            "invalid_connections",
        ),
        (
            json!({"name": "a", "expiry": {"atUnixMs": now_ms() - 1}}),
            "invalid_expiry",
        ),
        (
            json!({"name": "a", "expiry": {"preset": "1y"}}),
            "invalid_expiry",
        ),
    ] {
        s.refused("tokens.create", payload, slug).await;
    }
    s.ok(
        "policy.set",
        json!({"mode": "read_only", "confirmed": true}),
    )
    .await;
    s.refused(
        "tokens.create",
        json!({"name": "a", "scopes": ["write"]}),
        "no_effective_scope",
    )
    .await;
    assert_eq!(s.ok("tokens.list", json!({})).await["tokens"], json!([]));
    s.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reductions_and_revocation_reach_open_sessions_and_widening_needs_confirmation() {
    let s = setup("tok-live").await;
    let (id, secret) = s
        .token(json!({"name": "a", "scopes": ["read", "write"]}))
        .await;
    let session = open_session(&s.url, &secret).await;
    let ok = write(&s.url, &secret, &session).await;
    assert!(!ok.tool_error(), "{}", ok.body);

    s.ok("tokens.update", json!({"id": id, "scopes": ["read"]}))
        .await;
    assert!(write(&s.url, &secret, &session).await.tool_error());

    s.refused(
        "tokens.update",
        json!({"id": id, "scopes": ["read", "write"]}),
        "confirmation_required",
    )
    .await;
    s.refused(
        "tokens.update",
        json!({"id": id, "expiry": {"preset": "30d"}}),
        "confirmation_required",
    )
    .await;
    s.ok(
        "tokens.update",
        json!({"id": id, "scopes": ["read", "write"], "confirmExpansion": true}),
    )
    .await;
    assert!(!write(&s.url, &secret, &session).await.tool_error());

    // Another token can never use this one's session.
    let (_, other) = s.token(json!({"name": "b"})).await;
    let stolen = rpc(
        &s.url,
        Some(&other),
        Some(&session),
        "tools/list",
        json!({}),
    )
    .await;
    assert_eq!(stolen.status, 404);

    s.ok("tokens.revoke", json!({"id": id})).await;
    assert_eq!(write(&s.url, &secret, &session).await.status, 401);
    s.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_given_after_revocation_runs_nothing() {
    let asked = Arc::new(AtomicBool::new(false));
    // The person's answer: held back until the token is revoked.
    let (answer, held) = std::sync::mpsc::channel::<()>();
    let held = Mutex::new(held);
    let executed = Arc::new(AtomicBool::new(false));
    let responder: Responder = {
        let (asked, executed) = (asked.clone(), executed.clone());
        Arc::new(move |e| match e.method.as_deref() {
            Some("ui.approve") => {
                asked.store(true, Ordering::SeqCst);
                held.lock().unwrap().recv().unwrap();
                Some(Ok(json!({
                    "approvalId": e.payload["approvalId"],
                    "fingerprint": e.payload["fingerprint"],
                    "decision": "allowOnce",
                })))
            }
            // Ending what the caller has running is the gateway's own request.
            Some("host.exec") if e.payload["tool"] != "operations_end" => {
                executed.store(true, Ordering::SeqCst);
                Some(Ok(json!({})))
            }
            _ => Some(Ok(json!({}))),
        })
    };
    let dir = temp_state_dir("tok-approval");
    let mut c = cfg(&dir);
    c.approval_timeout = Duration::from_secs(20);
    let g = start(c).await.unwrap();
    let w = Client::connect(&dir, "wa", responder).await;
    w.register("/proj/a").await;
    w.activate().await;
    let (url, _) = descriptor(&dir);
    let v = w
        .request(
            "tokens.create",
            json!({"name": "a", "scopes": ["read", "write"]}),
        )
        .await
        .payload;
    let (id, secret) = (
        v["token"]["id"].clone(),
        v["secret"].as_str().unwrap().to_owned(),
    );
    let session = open_session(&url, &secret).await;
    let call = {
        let (url, secret, session) = (url.clone(), secret.clone(), session.clone());
        tokio::spawn(async move { write(&url, &secret, &session).await })
    };
    eventually(|| asked.load(Ordering::SeqCst), "the approval prompt").await;
    w.request("tokens.revoke", json!({"id": id})).await;
    answer.send(()).unwrap();
    assert!(call.await.unwrap().tool_error());
    assert!(!executed.load(Ordering::SeqCst), "nothing reached the host");
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn revocation_withdraws_a_detached_approval() {
    // Nobody answers the prompt.
    let responder: Responder = Arc::new(|e| match e.method.as_deref() {
        Some("ui.approve") => None,
        _ => Some(Ok(json!({}))),
    });
    let s = boot(temp_state_dir("tok-withdraw"), responder, "ask").await;
    let (id, secret) = s
        .token(json!({"name": "a", "scopes": ["read", "write"]}))
        .await;
    let session = open_session(&s.url, &secret).await;
    // A client that knows `wait` gets a ticket; the prompt outlives its request.
    rpc(
        &s.url,
        Some(&secret),
        Some(&session),
        "tools/list",
        json!({}),
    )
    .await;
    let r = write(&s.url, &secret, &session).await;
    assert_eq!(
        r.body["result"]["structuredContent"]["status"], "pending_approval",
        "{}",
        r.body
    );
    assert_eq!(s.g.hub.ops.pending_count(), 1);
    s.ok("tokens.revoke", json!({"id": id})).await;
    eventually(
        || s.g.hub.ops.pending_count() == 0,
        "the prompt to be withdrawn",
    )
    .await;
    s.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn leaving_no_auth_ends_what_anonymous_callers_started() {
    let asked = Arc::new(AtomicBool::new(false));
    let (answer, held) = std::sync::mpsc::channel::<()>();
    let held = Mutex::new(held);
    let executed = Arc::new(AtomicBool::new(false));
    let responder: Responder = {
        let (asked, executed) = (asked.clone(), executed.clone());
        Arc::new(move |e| match e.method.as_deref() {
            Some("ui.approve") => {
                asked.store(true, Ordering::SeqCst);
                held.lock().unwrap().recv().unwrap();
                Some(Ok(json!({
                    "approvalId": e.payload["approvalId"],
                    "fingerprint": e.payload["fingerprint"],
                    "decision": "allowOnce",
                })))
            }
            // Ending what the caller has running is the gateway's own request.
            Some("host.exec") if e.payload["tool"] != "operations_end" => {
                executed.store(true, Ordering::SeqCst);
                Some(Ok(json!({})))
            }
            _ => Some(Ok(json!({}))),
        })
    };
    let dir = temp_state_dir("tok-none");
    let mut c = cfg(&dir);
    c.approval_timeout = Duration::from_secs(20);
    let g = start(c).await.unwrap();
    let w = Client::connect(&dir, "wa", responder).await;
    w.register("/proj/a").await;
    w.activate().await;
    let (url, _) = descriptor(&dir);
    let r = w
        .request(
            "ingress.setLocalAuth",
            json!({"mode": "none", "acknowledge": true}),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let init = rpc(
        &url,
        None,
        None,
        "initialize",
        json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}),
    )
    .await;
    let session = init.session.unwrap();
    rpc(
        &url,
        None,
        Some(&session),
        "notifications/initialized",
        json!({}),
    )
    .await;
    let call = {
        let (url, session) = (url.clone(), session.clone());
        tokio::spawn(async move {
            rpc(
                &url,
                None,
                Some(&session),
                "tools/call",
                json!({"name": "write_file", "arguments": {"path": "a.txt", "content": "x"}}),
            )
            .await
        })
    };
    eventually(|| asked.load(Ordering::SeqCst), "the approval prompt").await;
    w.request("ingress.setLocalAuth", json!({"mode": "bearer"}))
        .await;
    answer.send(()).unwrap();
    assert!(call.await.unwrap().tool_error());
    assert!(!executed.load(Ordering::SeqCst), "nothing reached the host");
    // The old session does not come back with the mode.
    w.request(
        "ingress.setLocalAuth",
        json!({"mode": "none", "acknowledge": true}),
    )
    .await;
    let r = rpc(&url, None, Some(&session), "tools/list", json!({})).await;
    assert_eq!(r.status, 404);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_token_expires_in_the_middle_of_a_session() {
    let s = setup("tok-expiry").await;
    let at = now_ms() + 2_000;
    let (id, secret) = s
        .token(json!({"name": "a", "scopes": ["write"], "expiry": {"atUnixMs": at}}))
        .await;
    let session = open_session(&s.url, &secret).await;
    assert!(!write(&s.url, &secret, &session).await.tool_error());
    tokio::time::sleep(Duration::from_millis(at.saturating_sub(now_ms()) + 50)).await;
    assert_eq!(write(&s.url, &secret, &session).await.status, 401);
    assert_eq!(
        s.ok("tokens.list", json!({})).await["tokens"][0]["status"],
        "expired"
    );
    // Reviving it is a widening.
    s.refused(
        "tokens.update",
        json!({"id": id, "expiry": {"preset": "24h"}}),
        "confirmation_required",
    )
    .await;
    s.ok("tokens.delete", json!({"id": id})).await;
    s.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_connection_admits_only_tokens_made_for_it() {
    let s = setup("tok-ingress").await;
    let (_, local) = s.token(json!({"name": "local"})).await;
    let (_, remote) = s
        .token(json!({"name": "remote", "scopes": ["read", "write"], "connections": ["remote"]}))
        .await;
    assert_eq!(status_of(&s.url, &local).await, 200);
    assert_eq!(status_of(&s.url, &remote).await, 401);
    let tokens = &s.g.hub.tokens;
    assert!(tokens.authenticate(&local, Connection::Remote).is_none());
    let grant = tokens.authenticate(&remote, Connection::Remote).unwrap();
    // The remote origin gives what the token was granted, and nothing more.
    assert_eq!(grant.scopes, [Category::Read, Category::Write]);
    assert!(
        tokens
            .authorize(&grant.principal, "cloudflare-quick", Category::Write)
            .is_ok()
    );
    assert_eq!(
        tokens
            .authorize(&grant.principal, "cloudflare-quick", Category::Execute)
            .unwrap_err()
            .code,
        ErrorCode::ApprovalDenied
    );
    assert!(
        tokens
            .authorize(&grant.principal, "local-http", Category::Read)
            .is_err()
    );
    // No-auth mode still checks a token that is presented.
    s.ok(
        "ingress.setLocalAuth",
        json!({"mode": "none", "acknowledge": true}),
    )
    .await;
    assert_eq!(status_of(&s.url, &remote).await, 401);
    assert_eq!(status_of(&s.url, &local).await, 200);
    s.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_system_token_is_switched_off_deliberately_and_can_be_restored() {
    let s = setup("tok-legacy").await;
    let system = s.system.clone().unwrap();
    let session = open_session(&s.url, &system).await;
    s.refused(
        "tokens.legacy.configure",
        json!({"accepted": false}),
        "confirmation_required",
    )
    .await;
    s.refused(
        "tokens.legacy.configure",
        json!({"accepted": false, "confirm": true}),
        "no_replacement",
    )
    .await;
    let (_, secret) = s.token(json!({"name": "a"})).await;
    s.ok(
        "tokens.legacy.configure",
        json!({"accepted": false, "confirm": true}),
    )
    .await;
    assert_eq!(
        rpc(
            &s.url,
            Some(&system),
            Some(&session),
            "tools/list",
            json!({})
        )
        .await
        .status,
        401
    );
    assert_eq!(descriptor(&s.dir), (s.url.clone(), None));
    assert_eq!(status_of(&s.url, &secret).await, 200);

    let s = s.restart().await;
    assert_eq!(s.system, None, "the choice persists");
    s.ok("tokens.legacy.configure", json!({"accepted": true}))
        .await;
    let system = descriptor(&s.dir).1.unwrap();
    assert_eq!(status_of(&s.url, &system).await, 200);
    s.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deleting_a_record_keeps_the_history_and_its_name() {
    let s = setup("tok-delete").await;
    let (id, secret) = s.token(json!({"name": "Builder"})).await;
    let session = open_session(&s.url, &secret).await;
    rpc(
        &s.url,
        Some(&secret),
        Some(&session),
        "tools/call",
        json!({"name": "read_file", "arguments": {"path": "a.txt"}}),
    )
    .await;
    s.ok("tokens.revoke", json!({"id": id})).await;
    s.ok("tokens.delete", json!({"id": id})).await;
    assert_eq!(s.ok("tokens.list", json!({})).await["tokens"], json!([]));
    let principal = format!("token:{id}");
    let audit = s.ok("audit.list", json!({})).await.to_string();
    assert!(audit.contains(&principal), "{audit}");
    let trace = s
        .ok("trace.list", json!({"scope": "all"}))
        .await
        .to_string();
    assert!(
        trace.contains(&principal) && trace.contains("Builder"),
        "{trace}"
    );
    s.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_damaged_token_file_refuses_everything_until_reset() {
    let s = setup("tok-corrupt").await;
    let (_, secret) = s.token(json!({"name": "a"})).await;
    let Setup { dir, g, w, .. } = s;
    w.close();
    g.shutdown().await;
    std::fs::write(dir.join("tokens.json"), b"{not json").unwrap();
    let s = boot(dir, ok_responder(), "full_control").await;
    assert_eq!(s.system, None);
    assert_eq!(status_of(&s.url, &secret).await, 401);
    assert!(s.ok("tokens.list", json!({})).await["storageError"].is_string());
    s.refused("tokens.create", json!({"name": "b"}), "storage")
        .await;
    s.ok("tokens.reset", json!({"confirm": true})).await;
    let list = s.ok("tokens.list", json!({})).await;
    assert_eq!(list["storageError"], Value::Null);
    assert_eq!(list["legacy"]["accepted"], false);
    let (_, fresh) = s.token(json!({"name": "b"})).await;
    assert_eq!(status_of(&s.url, &fresh).await, 200);
    s.g.shutdown().await;
}

#[test]
fn a_reset_that_cannot_be_written_stays_closed() {
    let dir = temp_state_dir("tok-reset");
    let path = dir.join("tokens.json");
    std::fs::write(&path, b"{not json").unwrap();
    let store = TokenStore::open(path.clone());
    // Every temporary name the next write could pick is taken, so it fails.
    let pid = std::process::id();
    let taken: Vec<_> = (0..4096)
        .map(|n| dir.join(format!(".tokens.json.{pid}.{n}.tmp")))
        .collect();
    for d in &taken {
        std::fs::create_dir(d).unwrap();
    }
    assert!(store.reset().is_err());
    assert!(store.storage_error().is_some());
    assert!(
        !TokenStore::open(path.clone()).legacy_accepted(),
        "a restart must not accept the system token again"
    );
    for d in &taken {
        std::fs::remove_dir(d).unwrap();
    }
    store.reset().unwrap();
    assert!(!TokenStore::open(path).legacy_accepted());
}

#[test]
fn a_record_keeps_only_a_verifier() {
    let dir = temp_state_dir("tok-unit");
    let store = TokenStore::open(dir.join("tokens.json"));
    let (_, secret) = store
        .create(
            codemcp_gateway::tokens::Change {
                name: Some("a".into()),
                ..Default::default()
            },
            None,
            &[],
        )
        .unwrap();
    let stored = std::fs::read_to_string(dir.join("tokens.json")).unwrap();
    assert!(!stored.contains(secret.rsplit('_').next().unwrap()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir.join("tokens.json"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    assert!(store.authenticate(&secret, Connection::Local).is_some());
    let mut wrong = secret.clone();
    wrong.pop();
    assert!(store.authenticate(&wrong, Connection::Local).is_none());
}
