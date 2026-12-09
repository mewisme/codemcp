//! Provider sign-in through the real gateway with a REAL browser against a local MOCK provider page. The mock proves the
//! lifecycle (sign in, verify, close, reuse, expire, disconnect, forget); it proves nothing about the real providers.
//! Skipped, with a message, when no Chrome/Edge/Chromium is installed.
#![allow(missing_docs)]

mod common;

use codemcp_gateway::providers::USER_OWNER;
use codemcp_gateway::run::start;
use common::*;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Arc;
use std::time::Duration;

/// A page that looks signed out until the (emulated) person visits /do-login, then shows the composer.
fn mock_provider() -> String {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { continue };
            std::thread::spawn(move || {
                let mut b = [0u8; 4096];
                let n = s.read(&mut b).unwrap_or(0);
                let req = String::from_utf8_lossy(&b[..n]).to_string();
                let path = req.split_whitespace().nth(1).unwrap_or("/").to_owned();
                let authed = req.to_lowercase().contains("auth=1");
                if path.starts_with("/do-login") {
                    let _ = write!(
                        s,
                        "HTTP/1.1 302 Found\r\nSet-Cookie: auth=1; Path=/; Max-Age=3600\r\nLocation: /\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    return;
                }
                let body = if path.starts_with("/challenge") {
                    "<title>Just a moment...</title><p>checking</p>"
                } else if authed {
                    "<title>Chat</title><textarea id=\"prompt-textarea\"></textarea>"
                } else {
                    "<title>Welcome</title><a href=\"/auth/login\" data-testid=\"login-button\">Log in</a>"
                };
                let _ = write!(
                    s,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            });
        }
    });
    format!("http://127.0.0.1:{port}")
}

fn window() -> Responder {
    Arc::new(|e| match e.method.as_deref() {
        Some("ui.approve") => Some(Ok(
            json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": "allowOnce"}),
        )),
        _ => Some(Ok(
            json!({"content": [{"type": "text", "text": "host"}], "structuredContent": {}}),
        )),
    })
}

struct Rig {
    g: codemcp_gateway::run::Running,
    w: Client,
    dir: std::path::PathBuf,
    base: String,
}

async fn rig(tag: &str, ttl: Duration) -> Option<Rig> {
    let exe = codemcp_browser::detect_executable(None).or_else(|| {
        println!("SKIPPED: no Chrome/Edge/Chromium installed");
        None
    })?;
    let dir = temp_state_dir(tag);
    let base = mock_provider();
    let mut c = cfg(&dir);
    c.browser_path = Some(exe);
    c.provider_ttl = ttl;
    c.provider_origins = HashMap::from([
        ("chatgpt-web".to_owned(), (base.clone(), format!("{base}/"))),
        ("claude-chat".to_owned(), (base.clone(), format!("{base}/"))),
    ]);
    let g = start(c).await.unwrap();
    let w = Client::connect(&dir, "wa", window()).await;
    w.register("/proj/a").await;
    w.activate().await;
    Some(Rig { g, w, dir, base })
}

impl Rig {
    async fn call(&self, method: &str, provider: &str) -> Value {
        let r = self.w.request(method, json!({"provider": provider})).await;
        r.error.map_or(
            r.payload,
            |e| json!({"error": e.message, "code": format!("{:?}", e.code)}),
        )
    }
    fn hub(&self) -> &Arc<codemcp_gateway::hub::Hub> {
        &self.g.hub
    }
    async fn status(&self, provider: &str) -> Value {
        let l = self.w.request("providers.list", json!({})).await.payload;
        l["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == provider)
            .unwrap()
            .clone()
    }
    /// The person signing in: visiting the page that sets the session cookie, in THEIR tab.
    async fn human_signs_in(&self, provider: &str) {
        let sessions = self.hub().browser.provider_sessions(provider);
        let id = sessions.first().expect("a sign-in tab").clone();
        self.hub()
            .browser
            .navigate(USER_OWNER, None, &id, &format!("{}/do-login", self.base))
            .await
            .unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sign_in_is_verified_in_context_survives_the_tab_and_ages_without_opening_a_browser() {
    let Some(r) = rig("prov-life", Duration::from_millis(700)).await else {
        return;
    };
    // Before anything: not connected, and listing the status opens nothing.
    let s = r.status("chatgpt-web").await;
    assert_eq!(s["status"], "not_connected");
    assert_eq!(s["grade"], "interactive_chat");
    assert_eq!(s["unattendedGrade"], "blocked_by_terms");
    assert_eq!(r.hub().browser.count(), 0);

    // Sign in: a tab opens in the chosen backend, in the provider's own profile.
    let login = r.call("providers.login", "chatgpt-web").await;
    assert_eq!(login["status"], "login_in_progress", "{login}");
    assert_eq!(login["adapter"], "external");
    assert_eq!(login["loginTabOpen"], true);
    assert!(r.dir.join("browser-profiles/auth/chatgpt-web").exists());
    assert_eq!(
        r.call("providers.login", "chatgpt-web").await["loginTabOpen"],
        true,
        "a second click reuses the tab"
    );
    assert_eq!(r.hub().browser.count(), 1);

    // Verifying while the page still shows the login screen is NOT a failure and NOT a success.
    let early = r.call("providers.verify", "chatgpt-web").await;
    assert_eq!(early["status"], "login_in_progress", "{early}");
    assert_eq!(early["lastErrorCode"], "login_screen");
    assert_eq!(early["lastVerifiedAt"], Value::Null);

    // The person signs in by hand; now there is positive evidence.
    r.human_signs_in("chatgpt-web").await;
    let ok = r.call("providers.verify", "chatgpt-web").await;
    assert_eq!(ok["status"], "connected_verified", "{ok}");
    assert_eq!(ok["verificationMethod"], "in-context-ui");
    assert!(ok["lastVerifiedAt"].as_u64().unwrap() > 0);
    let record = std::fs::read_to_string(r.dir.join("providers.json")).unwrap();
    assert!(
        !record.to_lowercase().contains("auth=1") && !record.contains("textarea"),
        "no cookie or page content is stored"
    );

    // Done: verified first, then the tab closes; the profile stays and the verification is cached.
    let done = r.call("providers.finish", "chatgpt-web").await;
    assert_eq!(done["status"], "connected_verified", "{done}");
    assert_eq!(done["loginTabOpen"], false);
    assert_eq!(r.hub().browser.count(), 0);
    assert!(r.dir.join("browser-profiles/auth/chatgpt-web").exists());

    // With no tab to renew it, the verification ages into "unknown", never into a fresh "connected"; nothing was launched.
    tokio::time::sleep(Duration::from_millis(900)).await;
    let aged = r.status("chatgpt-web").await;
    assert_eq!(aged["status"], "unknown_stale", "{aged}");
    assert_eq!(aged["storedStatus"], "connected_verified");
    assert!(
        aged["lastVerifiedAt"].as_u64().is_some(),
        "the old timestamp is shown, not replaced"
    );
    assert_eq!(
        r.hub().browser.count(),
        0,
        "a status check never opens a browser"
    );
    let no_tab = r.call("providers.verify", "chatgpt-web").await;
    assert!(
        no_tab["error"]
            .as_str()
            .unwrap()
            .contains("never opens a browser just to check"),
        "{no_tab}"
    );
    assert_eq!(r.hub().browser.count(), 0);

    // The next sign-in reuses the profile: the page is already authenticated, and only then is it connected again.
    r.call("providers.login", "chatgpt-web").await;
    let again = r.call("providers.verify", "chatgpt-web").await;
    assert_eq!(
        again["status"], "connected_verified",
        "the profile kept the session: {again}"
    );
    assert!(again["lastVerifiedAt"].as_u64().unwrap() > ok["lastVerifiedAt"].as_u64().unwrap());
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn providers_do_not_share_profiles_and_disconnect_and_forget_do_what_they_say() {
    let Some(r) = rig("prov-iso", Duration::from_secs(3600)).await else {
        return;
    };
    r.call("providers.login", "chatgpt-web").await;
    r.human_signs_in("chatgpt-web").await;
    assert_eq!(
        r.call("providers.finish", "chatgpt-web").await["status"],
        "connected_verified"
    );

    // The other provider has its OWN profile: it is not signed in even though the page is the same.
    r.call("providers.login", "claude-chat").await;
    assert!(r.dir.join("browser-profiles/auth/claude-chat").exists());
    let other = r.call("providers.verify", "claude-chat").await;
    assert_eq!(other["status"], "login_in_progress", "{other}");
    assert_eq!(other["lastErrorCode"], "login_screen");
    assert_eq!(
        r.status("chatgpt-web").await["status"],
        "connected_verified"
    );

    // Disconnect ends CodeMCP's use (tab closed, verification forgotten) but keeps the profile.
    let d = r.call("providers.disconnect", "claude-chat").await;
    assert_eq!(d["status"], "not_connected");
    assert_eq!(r.hub().browser.count(), 0);
    assert!(r.dir.join("browser-profiles/auth/claude-chat").exists());

    // Forget also deletes the profile CodeMCP owns, and only that provider's.
    let f = r.call("providers.forget", "chatgpt-web").await;
    assert_eq!(f["status"], "not_connected");
    assert_eq!(f["profileDeleted"], true);
    assert!(!r.dir.join("browser-profiles/auth/chatgpt-web").exists());
    assert!(r.dir.join("browser-profiles/auth/claude-chat").exists());
    assert_eq!(r.call("providers.nope", "x").await["code"], "UnknownMethod");
    assert_eq!(
        r.call("providers.login", "claude-code-web").await["error"],
        "unknown provider"
    );
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn challenges_and_closed_tabs_are_reported_honestly_and_the_tab_is_not_reachable_by_mcp_callers()
 {
    let Some(r) = rig("prov-edge", Duration::from_secs(3600)).await else {
        return;
    };
    r.call("providers.login", "chatgpt-web").await;
    let id = r.hub().browser.provider_sessions("chatgpt-web")[0].clone();
    // A bot-check page is "challenge", not "signed out" and not "signed in": nothing is bypassed or solved.
    r.hub()
        .browser
        .navigate(USER_OWNER, None, &id, &format!("{}/challenge", r.base))
        .await
        .unwrap();
    let c = r.call("providers.verify", "chatgpt-web").await;
    assert_eq!(c["status"], "login_in_progress");
    assert_eq!(c["lastErrorCode"], "challenge");

    // An MCP caller can neither see nor use the person's sign-in tab.
    let m = {
        let v: Value =
            serde_json::from_slice(&std::fs::read(r.dir.join("mcp-endpoint.json")).unwrap())
                .unwrap();
        (
            v["url"].as_str().unwrap().to_owned(),
            v["token"].as_str().unwrap().to_owned(),
        )
    };
    let call = |name: &'static str, args: Value| {
        let (url, token) = m.clone();
        async move {
            reqwest::Client::new()
                .post(&url)
                .bearer_auth(&token)
                .header("content-type", "application/json")
                .header("mcp-method", "tools/call")
                .header("mcp-name", name)
                .header("mcp-protocol-version", "2026-07-28")
                .body(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args, "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}}}}).to_string())
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()["result"]
                .clone()
        }
    };
    assert_eq!(
        call("browser_list", json!({})).await["structuredContent"]["sessions"],
        json!([])
    );
    let steal = call("browser_snapshot", json!({"sessionId": id})).await;
    assert_eq!(
        steal["structuredContent"]["error"]["code"], "InvalidRequest",
        "{steal}"
    );
    assert!(
        steal["structuredContent"]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("no such browser session")
    );

    // The person closes the browser window by hand: the tab is gone, the record settles without a verification.
    let pid = r.hub().browser.process_id(USER_OWNER, &id).unwrap();
    #[cfg(windows)]
    let _ = std::process::Command::new("taskkill")
        .args(["/pid", &pid.to_string(), "/T", "/F"])
        .output();
    #[cfg(not(windows))]
    let _ = std::process::Command::new("kill")
        .args(["-KILL", &format!("-{pid}")])
        .output();
    let mut settled = Value::Null;
    for _ in 0..40 {
        let s = r.status("chatgpt-web").await;
        if s["loginTabOpen"] == false {
            settled = s;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(
        settled["status"], "not_connected",
        "closing a tab proves nothing: {settled}"
    );
    assert_eq!(r.hub().browser.count(), 0);
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reading_the_page_can_be_switched_off_and_then_nothing_is_read() {
    let Some(r) = rig("prov-off", Duration::from_secs(3600)).await else {
        return;
    };
    r.call("providers.login", "chatgpt-web").await;
    r.w.request("providers.configure", json!({"verifyInContext": false}))
        .await;
    r.human_signs_in("chatgpt-web").await;
    let v = r.call("providers.verify", "chatgpt-web").await;
    assert!(v["error"].as_str().unwrap().contains("turned off"), "{v}");
    assert_eq!(
        r.status("chatgpt-web").await["status"],
        "login_in_progress",
        "no evidence means no connected state"
    );
    r.g.shutdown().await;
}
