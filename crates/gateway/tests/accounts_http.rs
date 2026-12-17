//! Account sign-in through the real gateway with a REAL browser against a local MOCK site. The mock proves the
//! lifecycle (sign in, verify, close, reuse, expire, disconnect, forget) with the site adapters' own sign-in scripts; it
//! proves nothing about the real sites.
//! Skipped, with a message, when no Chrome/Edge/Chromium is installed.
#![allow(missing_docs)]

mod common;

use codemcp_gateway::accounts::USER_OWNER;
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
                let lower = req.to_lowercase();
                let authed = lower.contains("auth=1");
                let temp = lower.contains("temp=1");
                let unknown_proof = lower.contains("proof=0");
                if path.starts_with("/api/auth/session") || path.starts_with("/api/organizations") {
                    // The site's session proof: 200 JSON when signed in, 401 when signed out, an unreadable answer
                    // while the cookie `proof=0` is set.
                    let (status, kind, body) = if unknown_proof {
                        ("500 Internal Server Error", "text/html", "oops".to_owned())
                    } else if !authed {
                        ("401 Unauthorized", "text/plain", "no".to_owned())
                    } else if path.starts_with("/api/organizations") {
                        (
                            "200 OK",
                            "application/json",
                            r#"[{"uuid":"org"}]"#.to_owned(),
                        )
                    } else {
                        (
                            "200 OK",
                            "application/json",
                            r#"{"user":{"name":"Mew"}}"#.to_owned(),
                        )
                    };
                    let _ = write!(
                        s,
                        "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    return;
                }
                if path.starts_with("/unknown-proof") || path.starts_with("/known-proof") {
                    let cookie = if path.starts_with("/unknown-proof") {
                        "proof=0; Path=/"
                    } else {
                        "proof=0; Path=/; Max-Age=0"
                    };
                    let _ = write!(
                        s,
                        "HTTP/1.1 302 Found\r\nSet-Cookie: {cookie}\r\nLocation: /\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    return;
                }
                if path.starts_with("/toggle-temp") {
                    let _ = write!(
                        s,
                        "HTTP/1.1 302 Found\r\nSet-Cookie: temp=1; Path=/\r\nLocation: /\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    return;
                }
                if path.starts_with("/logout") {
                    let _ = write!(
                        s,
                        "HTTP/1.1 302 Found\r\nSet-Cookie: auth=0; Path=/; Max-Age=0\r\nLocation: /\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    return;
                }
                if path.starts_with("/do-login") {
                    let _ = write!(
                        s,
                        "HTTP/1.1 302 Found\r\nSet-Cookie: auth=1; Path=/; Max-Age=3600\r\nLocation: /\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    );
                    return;
                }
                // The signed-in markup of Gemini (its account control) rides along with the chat page.
                let account = "<a aria-label=\"Google Account: Mew\" href=\"https://accounts.google.com/SignOutOptions\">Me</a>";
                let chat = if temp {
                    format!(
                        "<title>Chat</title>{account}<p>Temporary Chat</p><textarea id=\"prompt-textarea\"></textarea>"
                    )
                } else {
                    format!(
                        "<title>Chat</title>{account}<textarea id=\"prompt-textarea\"></textarea>"
                    )
                };
                let body = if path.starts_with("/challenge") {
                    "<title>Just a moment...</title><p>checking</p>"
                } else if authed && path.starts_with("/account") {
                    "<title>Settings</title><button data-testid=\"profile-button\">Me</button>"
                } else if authed && path.starts_with("/empty") {
                    "<title>Loading</title><p>one moment</p>"
                } else if authed {
                    chat.as_str()
                } else {
                    "<title>Welcome</title><a href=\"/auth/login\" data-testid=\"login-button\">Log in</a><a href=\"https://accounts.google.com/ServiceLogin\">Sign in</a>"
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

/// Camoufox (the provider's `managed-agent` profile), named by CODEMCP_CAMOUFOX_EXE.
fn camoufox_exe() -> Option<String> {
    std::env::var("CODEMCP_CAMOUFOX_EXE").ok()
}

async fn rig(tag: &str, ttl: Duration) -> Option<Rig> {
    let camoufox = camoufox_exe().or_else(|| {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE is not set");
        None
    })?;
    let dir = temp_state_dir(tag);
    let base = mock_provider();
    let mut c = cfg(&dir);
    c.account_ttl = ttl;
    c.account_origins = HashMap::from([
        ("chatgpt-web".to_owned(), (base.clone(), format!("{base}/"))),
        ("gemini-web".to_owned(), (base.clone(), format!("{base}/"))),
    ]);
    let g = start(c).await.unwrap();
    let w = Client::connect(&dir, "wa", window()).await;
    w.register("/proj/a").await;
    w.activate().await;
    {
        let exe = camoufox;
        let r = w
            .request(
                "browser.configure",
                json!({"camoufoxExecutable": exe, "allowPrivateNetwork": true}),
            )
            .await;
        assert!(r.error.is_none(), "{:?}", r.error);
    }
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
        let l = self.w.request("accounts.list", json!({})).await.payload;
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
    let Some(r) = rig("prov-life", Duration::from_millis(3000)).await else {
        return;
    };
    // Before anything: not connected, and listing the status opens nothing.
    let s = r.status("chatgpt-web").await;
    assert_eq!(s["status"], "not_connected");
    assert_eq!(s["grade"], "interactive_chat");
    assert_eq!(s["unattendedGrade"], "blocked_by_terms");
    assert_eq!(r.hub().browser.count(), 0);

    // Sign in: a tab opens in the chosen backend, in the provider's own profile.
    let login = r.call("accounts.login", "chatgpt-web").await;
    assert_eq!(login["status"], "login_in_progress", "{login}");
    assert!(login.get("adapter").is_none(), "{login}");
    assert_eq!(login["loginTabOpen"], true);
    assert!(r.dir.join("browser-profiles/auth/managed-agents").exists());
    assert_eq!(
        r.call("accounts.login", "chatgpt-web").await["loginTabOpen"],
        true,
        "a second click reuses the tab"
    );
    assert_eq!(r.hub().browser.count(), 1);

    // Verifying while the page still shows the login screen is NOT a failure and NOT a success.
    let early = r.call("accounts.verify", "chatgpt-web").await;
    assert_eq!(early["status"], "login_in_progress", "{early}");
    assert_eq!(early["lastErrorCode"], "login_screen");
    assert_eq!(early["lastVerifiedAt"], Value::Null);

    // The person signs in by hand; now there is positive evidence.
    r.human_signs_in("chatgpt-web").await;
    let ok = r.call("accounts.verify", "chatgpt-web").await;
    assert_eq!(ok["status"], "connected_verified", "{ok}");
    assert_eq!(ok["verificationMethod"], "in-context-ui");
    assert!(ok["lastVerifiedAt"].as_u64().unwrap() > 0);
    let record = std::fs::read_to_string(r.dir.join("accounts.json")).unwrap();
    assert!(
        !record.to_lowercase().contains("auth=1") && !record.contains("textarea"),
        "no cookie or page content is stored"
    );

    // Done: verified first, then the tab closes; the profile stays and the verification is cached.
    let done = r.call("accounts.finish", "chatgpt-web").await;
    assert_eq!(done["status"], "connected_verified", "{done}");
    assert_eq!(done["loginTabOpen"], false);
    assert_eq!(r.hub().browser.count(), 0);
    assert!(r.dir.join("browser-profiles/auth/managed-agents").exists());

    // With no tab to renew it, the verification ages into "unknown", never into a fresh "connected"; nothing was launched.
    tokio::time::sleep(Duration::from_millis(3300)).await;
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
    let no_tab = r.call("accounts.verify", "chatgpt-web").await;
    assert!(
        no_tab["error"]
            .as_str()
            .unwrap()
            .contains("never opens a browser just to check"),
        "{no_tab}"
    );
    assert_eq!(r.hub().browser.count(), 0);

    // The next sign-in reuses the profile: the page is already authenticated, and only then is it connected again.
    r.call("accounts.login", "chatgpt-web").await;
    let again = r.call("accounts.verify", "chatgpt-web").await;
    assert_eq!(
        again["status"], "connected_verified",
        "the profile kept the session: {again}"
    );
    assert!(again["lastVerifiedAt"].as_u64().unwrap() > ok["lastVerifiedAt"].as_u64().unwrap());
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn providers_share_one_profile_and_disconnect_and_forget_do_what_they_say() {
    let Some(r) = rig("prov-iso", Duration::from_secs(3600)).await else {
        return;
    };
    r.call("accounts.login", "chatgpt-web").await;
    r.human_signs_in("chatgpt-web").await;
    assert_eq!(
        r.call("accounts.finish", "chatgpt-web").await["status"],
        "connected_verified"
    );

    // There is no account pool: the other provider signs in to the SAME profile, so its tab sees the sign-in the person
    // just made (both mock pages are on one origin) and no second profile exists.
    r.call("accounts.login", "gemini-web").await;
    assert!(r.dir.join("browser-profiles/auth/managed-agents").exists());
    assert!(!r.dir.join("browser-profiles/auth/gemini-web").exists());
    assert!(!r.dir.join("browser-profiles/auth/chatgpt-web").exists());
    let other = r.call("accounts.verify", "gemini-web").await;
    assert_eq!(other["status"], "connected_verified", "{other}");
    assert_eq!(
        r.status("chatgpt-web").await["status"],
        "connected_verified"
    );

    // Disconnect ends CodeMCP's use (tab closed, verification forgotten) but keeps the profile.
    let d = r.call("accounts.disconnect", "gemini-web").await;
    assert_eq!(d["status"], "not_connected");
    assert!(r.dir.join("browser-profiles/auth/managed-agents").exists());

    // Forget removes the sign-in cookies from the shared profile; the profile itself stays.
    let f = r.call("accounts.forget", "chatgpt-web").await;
    assert_eq!(f["status"], "not_connected", "{f}");
    assert!(f["cookiesRemoved"].as_u64().unwrap() >= 1, "{f}");
    assert!(r.dir.join("browser-profiles/auth/managed-agents").exists());
    // The sign-in is really gone: the next sign-in tab shows the login screen.
    r.call("accounts.login", "chatgpt-web").await;
    let after = r.call("accounts.verify", "chatgpt-web").await;
    assert_eq!(after["lastErrorCode"], "login_screen", "{after}");
    assert_eq!(r.call("accounts.nope", "x").await["code"], "UnknownMethod");
    assert_eq!(
        r.call("accounts.login", "claude-code-web").await["error"],
        "unknown account"
    );
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn challenges_and_closed_tabs_are_reported_honestly_and_the_tab_is_not_reachable_by_mcp_callers()
 {
    let Some(r) = rig("prov-edge", Duration::from_secs(3600)).await else {
        return;
    };
    r.call("accounts.login", "chatgpt-web").await;
    let id = r.hub().browser.provider_sessions("chatgpt-web")[0].clone();
    // A bot-check page is "challenge", not "signed out" and not "signed in": nothing is bypassed or solved.
    r.hub()
        .browser
        .navigate(USER_OWNER, None, &id, &format!("{}/challenge", r.base))
        .await
        .unwrap();
    let c = r.call("accounts.verify", "chatgpt-web").await;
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
    r.call("accounts.login", "chatgpt-web").await;
    r.w.request("accounts.configure", json!({"verifyInContext": false}))
        .await;
    r.human_signs_in("chatgpt-web").await;
    let v = r.call("accounts.verify", "chatgpt-web").await;
    assert!(v["error"].as_str().unwrap().contains("turned off"), "{v}");
    assert_eq!(
        r.status("chatgpt-web").await["status"],
        "login_in_progress",
        "no evidence means no connected state"
    );
    r.g.shutdown().await;
}

async fn signed_in(r: &Rig, provider: &str) {
    r.call("accounts.login", provider).await;
    r.human_signs_in(provider).await;
    assert_eq!(
        r.call("accounts.finish", provider).await["status"],
        "connected_verified"
    );
}

async fn chat(r: &Rig, agent: &str, attempt: i64, allow_regular: bool) -> Value {
    let x = r
        .w
        .request(
            "accounts.chat.open",
            json!({"provider": "chatgpt-web", "agentId": agent, "attempt": attempt, "allowRegular": allow_regular}),
        )
        .await;
    x.error.map_or(x.payload, |e| json!({"error": e.message}))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_task_chat_needs_a_signed_in_profile_and_shows_the_privacy_mode_before_anything_can_be_sent()
 {
    let Some(r) = rig("prov-chat", Duration::from_secs(3600)).await else {
        return;
    };
    // Not signed in: no tab is opened at all.
    let early = chat(&r, "agent-1", 1, false).await;
    assert!(
        early["error"]
            .as_str()
            .unwrap()
            .starts_with("awaiting_login"),
        "{early}"
    );
    assert_eq!(r.hub().browser.count(), 0);

    signed_in(&r, "chatgpt-web").await;
    // The chat opens in an owned tab, but the privacy mode is NOT on: nothing may be sent yet.
    let c = chat(&r, "agent-1", 1, false).await;
    assert_eq!(c["readyToSend"], false, "{c}");
    assert_eq!(c["modeVerified"], Value::Null);
    assert_eq!(c["modeUsed"], "none");
    assert_eq!(c["modeRequested"], "temporary-chat-unpersonalized");
    assert!(c["needs"].as_str().unwrap().contains("privacy mode"));
    assert_eq!(c["regularChatConsent"], false);
    assert_eq!(r.hub().browser.count(), 1);
    let summary = r.hub().browser.summaries();
    assert!(
        summary[0].generation.is_some(),
        "a chat tab is bound to the workspace activation"
    );
    assert_eq!(summary[0].task_id.as_deref(), Some("agent-1"));
    // Re-opening for the same attempt reuses the tab (no duplicate chat).
    assert_eq!(
        chat(&r, "agent-1", 1, false).await["browserSessionId"],
        c["browserSessionId"]
    );
    assert_eq!(r.hub().browser.count(), 1);

    // The person switches the mode on in the tab; a re-check shows it, still without sending anything.
    let id = c["browserSessionId"].as_str().unwrap().to_owned();
    let generation = summary[0].generation;
    r.hub()
        .browser
        .navigate(
            "~editor-user",
            generation,
            &id,
            &format!("{}/toggle-temp", r.base),
        )
        .await
        .unwrap();
    let ok =
        r.w.request(
            "accounts.chat.recheck",
            json!({"agentId": "agent-1", "attempt": 1}),
        )
        .await
        .payload;
    assert_eq!(ok["readyToSend"], true, "{ok}");
    assert_eq!(ok["modeVerified"], "temporary-chat-unpersonalized");
    assert_eq!(ok["modeUsed"], "temporary-chat-unpersonalized");
    assert_eq!(ok["regularChatConsent"], false);
    assert_eq!(
        ok["personalization"], "unknown",
        "an unpersonalized setting that is not shown is not claimed"
    );

    // A new attempt is a NEW conversation; an ordinary chat needs the person's explicit say-so and says so.
    r.w.request(
        "accounts.chat.close",
        json!({"agentId": "agent-1", "attempt": 1}),
    )
    .await;
    assert_eq!(r.hub().browser.count(), 0);
    let regular = chat(&r, "agent-1", 2, true).await;
    assert_eq!(regular["readyToSend"], true, "{regular}");
    assert_eq!(regular["modeUsed"], "regular");
    assert_eq!(regular["regularChatConsent"], true);
    assert_eq!(regular["modeVerified"], Value::Null);
    assert_ne!(regular["browserSessionId"], c["browserSessionId"]);
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_expired_sign_in_is_found_when_a_chat_opens_and_a_handoff_closes_the_chat() {
    let Some(r) = rig("prov-expire", Duration::from_secs(3600)).await else {
        return;
    };
    signed_in(&r, "chatgpt-web").await;
    // The provider signs the profile out behind our back (the person did it on the website).
    r.call("accounts.login", "chatgpt-web").await;
    let id = r.hub().browser.provider_sessions("chatgpt-web")[0].clone();
    r.hub()
        .browser
        .navigate("~editor-user", None, &id, &format!("{}/logout", r.base))
        .await
        .unwrap();
    // Done on a page that shows a login screen is not a sign-in: the tab stays open for the person to finish.
    let pending = r.call("accounts.finish", "chatgpt-web").await;
    assert_eq!(pending["status"], "login_in_progress", "{pending}");
    assert_eq!(pending["loginTabOpen"], true, "{pending}");
    // The person gives up and closes the tab.
    r.hub().browser.close("~editor-user", &id).await;
    let c = chat(&r, "agent-2", 1, false).await;
    assert!(
        c["error"].as_str().unwrap().starts_with("awaiting_login"),
        "{c}"
    );
    let s = r.status("chatgpt-web").await;
    assert_eq!(
        s["status"], "expired",
        "a login screen where a chat should be ends the verification: {s}"
    );
    assert_eq!(r.hub().browser.count(), 0, "the chat tab was closed again");

    // Sign in again; open a chat; a handoff to another window closes it (chat tabs belong to a workspace activation).
    signed_in(&r, "chatgpt-web").await;
    assert_eq!(chat(&r, "agent-2", 2, false).await["readyToSend"], false);
    assert_eq!(r.hub().browser.count(), 1);
    let b = Client::connect(&r.dir, "wb", window()).await;
    b.register("/proj/b").await;
    assert_eq!(b.activate().await.payload["result"], "completed");
    let mut open = 1;
    for _ in 0..30 {
        open = r.w.request("accounts.chat.list", json!({})).await.payload["chats"]
            .as_array()
            .unwrap()
            .len();
        if open == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(open, 0, "the chat of the old activation is gone");
    assert_eq!(r.hub().browser.count(), 0);
    assert_eq!(
        r.status("chatgpt-web").await["status"],
        "connected_verified",
        "the sign-in survives the handoff"
    );
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_session_the_site_cannot_confirm_does_not_count_until_it_does() {
    let Some(r) = rig("prov-account", Duration::from_secs(3600)).await else {
        return;
    };
    r.call("accounts.login", "chatgpt-web").await;
    r.human_signs_in("chatgpt-web").await;
    let id = r.hub().browser.provider_sessions("chatgpt-web")[0].clone();
    // The site's session endpoint gives no usable answer: that proves nothing; the answer names what was missing and the
    // tab stays open.
    r.hub()
        .browser
        .navigate(USER_OWNER, None, &id, &format!("{}/unknown-proof", r.base))
        .await
        .unwrap();
    let bare = r.call("accounts.finish", "chatgpt-web").await;
    assert_eq!(bare["status"], "login_in_progress", "{bare}");
    assert_eq!(bare["lastErrorCode"], "no_composer", "{bare}");
    assert_eq!(bare["loginTabOpen"], true, "{bare}");
    // Once the site confirms the session, the page itself (a settings page without a message box) does not matter.
    r.hub()
        .browser
        .navigate(USER_OWNER, None, &id, &format!("{}/known-proof", r.base))
        .await
        .unwrap();
    r.hub()
        .browser
        .navigate(USER_OWNER, None, &id, &format!("{}/account", r.base))
        .await
        .unwrap();
    let ok = r.call("accounts.finish", "chatgpt-web").await;
    assert_eq!(ok["status"], "connected_verified", "{ok}");
    assert_eq!(ok["loginTabOpen"], false);
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_web_backend_has_an_account_and_only_the_chat_ones_offer_a_chat_task() {
    let Some(r) = rig("prov-list", Duration::from_secs(3600)).await else {
        return;
    };
    let list = r.w.request("accounts.list", json!({})).await.payload;
    let rows = list["providers"].as_array().unwrap();
    let flags: Vec<(String, bool)> = rows
        .iter()
        .map(|p| {
            (
                p["id"].as_str().unwrap().to_owned(),
                p["chat"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        flags,
        [
            ("chatgpt-web".to_owned(), true),
            ("gemini-web".to_owned(), false)
        ]
    );
    let gemini = &rows[1];
    assert_eq!(gemini["status"], "not_connected");
    assert_eq!(gemini["privacyMode"], "");
    assert_eq!(gemini["unattendedGrade"], "blocked_by_terms");
    assert_eq!(
        gemini["capabilities"]["operations"]["openChat"],
        "not_available"
    );
    // The former method names are gone, not aliased.
    for method in [
        "providers.list",
        "providers.login",
        "providers.chat.open",
        "providers.configure",
    ] {
        let x =
            r.w.request(method, json!({"provider": "chatgpt-web"}))
                .await;
        assert!(
            x.error
                .is_some_and(|e| format!("{:?}", e.code) == "UnknownMethod"),
            "{method}"
        );
    }
    r.g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn gemini_signs_in_verifies_disconnects_and_forgets_like_the_other_accounts_but_has_no_chat_task()
 {
    let Some(r) = rig("prov-gemini", Duration::from_secs(3600)).await else {
        return;
    };
    let id = codemcp_gateway::managed::backends::web::GEMINI_ID;
    assert_eq!(id, "gemini-web");
    let login = r.call("accounts.login", id).await;
    assert_eq!(login["status"], "login_in_progress", "{login}");
    // The managed backend and the account share the one managed-agent profile.
    assert!(r.dir.join("browser-profiles/auth/managed-agents").exists());
    let early = r.call("accounts.verify", id).await;
    assert_eq!(early["lastErrorCode"], "login_screen", "{early}");
    r.human_signs_in(id).await;
    let ok = r.call("accounts.finish", id).await;
    assert_eq!(ok["status"], "connected_verified", "{ok}");
    assert_eq!(ok["chat"], false);
    assert_eq!(ok["loginTabOpen"], false);
    // No interactive chat task on Gemini, signed in or not.
    let x =
        r.w.request(
            "accounts.chat.open",
            json!({"provider": id, "agentId": "g1", "attempt": 1}),
        )
        .await;
    assert!(x.error.unwrap().message.contains("no interactive chat"));
    assert_eq!(r.hub().browser.count(), 0);
    let d = r.call("accounts.disconnect", id).await;
    assert_eq!(d["status"], "not_connected");
    assert!(r.dir.join("browser-profiles/auth/managed-agents").exists());
    let f = r.call("accounts.forget", id).await;
    assert!(f["cookiesRemoved"].as_u64().unwrap() >= 1, "{f}");
    assert!(r.dir.join("browser-profiles/auth/managed-agents").exists());
    r.g.shutdown().await;
}

/// Turns a `tool-persisted` profile that a real browser just used into a profile of the old per-account layout
/// (`auth/<label>`), the way an earlier version left it.
fn make_legacy(r: &Rig, rec: &codemcp_browser::ProfileRecord, label: &str) {
    let root = r.dir.join("browser-profiles");
    let to = root.join("auth").join(label);
    std::fs::create_dir_all(to.parent().unwrap()).unwrap();
    std::fs::rename(root.join(&rec.dir), &to).unwrap();
    let index = root.join("profiles").join("index.json");
    let mut v: Value = serde_json::from_str(&std::fs::read_to_string(&index).unwrap()).unwrap();
    for p in v["profiles"].as_array_mut().unwrap() {
        if p["id"] == rec.id.as_str() {
            p["kind"] = json!("managed-agent");
            p["label"] = json!(label);
            p["dir"] = json!(format!("auth/{label}"));
            p["grants"] = json!([]);
        }
    }
    std::fs::write(&index, v.to_string()).unwrap();
}

/// A legacy profile whose browser data holds the mock sign-in cookie (`signed_in`) or nothing at all.
async fn legacy_profile(r: &Rig, label: &str, signed_in: bool) {
    let m = &r.hub().browser;
    let rec = m
        .profiles()
        .create_persisted(&format!("old-{label}"), true)
        .unwrap();
    if signed_in {
        m.profiles().grant(&rec.id, "legacy").unwrap();
        let url = format!("{}/do-login", r.base);
        let info = m
            .open_with(
                codemcp_browser::OpenSpec {
                    owner: "legacy",
                    workspace: "",
                    generation: None,
                    provider: None,
                    auth_profile: None,
                    task_id: None,
                    allowed_origins: None,
                    url: Some(&url),
                },
                codemcp_browser::OpenExtras {
                    profile: codemcp_browser::ProfileChoice::Persisted(&rec.id),
                    ..codemcp_browser::OpenExtras::default()
                },
            )
            .await
            .expect("old browser");
        m.close("legacy", &info.id).await;
    } else {
        std::fs::create_dir_all(r.dir.join("browser-profiles").join(&rec.dir)).unwrap();
    }
    make_legacy(r, &rec, label);
}

/// The migration starts two browsers and probes each account: give it far longer than an ordinary reply.
async fn migrate(r: &Rig) -> Value {
    let e =
        r.w.request_within("accounts.migrate", json!({}), Duration::from_secs(240))
            .await;
    assert!(e.error.is_none(), "{:?}", e.error);
    e.payload
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn old_per_account_profiles_move_into_the_shared_one_only_when_the_sign_in_carries_over() {
    let Some(r) = rig("prov-migrate", Duration::from_secs(3600)).await else {
        return;
    };
    let root = r.dir.join("browser-profiles");
    // Nothing old: nothing to do, and no browser starts.
    assert_eq!(migrate(&r).await["state"], "none");

    // An old signed-in profile (plus a leftover of a retired account) moves over and is probed; all old ones go.
    legacy_profile(&r, "chatgpt-web", true).await;
    legacy_profile(&r, "claude-web", false).await;
    let done = migrate(&r).await;
    assert_eq!(done["state"], "done", "{done}");
    assert_eq!(done["results"][0]["provider"], "chatgpt-web");
    assert_eq!(done["results"][0]["ok"], true, "{done}");
    assert!(done["results"][0]["imported"].as_u64().unwrap() >= 1);
    assert!(!root.join("auth/chatgpt-web").exists());
    assert!(!root.join("auth/claude-web").exists());
    assert!(root.join("auth/managed-agents").exists());
    assert!(
        r.hub()
            .browser
            .profiles()
            .legacy_managed()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        r.status("chatgpt-web").await["status"],
        "connected_verified"
    );
    assert_eq!(r.hub().browser.count(), 0);

    // An old profile that holds no sign-in: nothing is deleted, the person is asked.
    legacy_profile(&r, "gemini-web", false).await;
    let ask = migrate(&r).await;
    assert_eq!(ask["state"], "needs_decision", "{ask}");
    assert_eq!(ask["results"][0]["provider"], "gemini-web");
    assert_eq!(ask["results"][0]["ok"], false);
    assert_eq!(ask["results"][0]["reason"], "no_cookies");
    assert!(root.join("auth/gemini-web").exists());

    // Keep: never asked again and the old profile stays.
    let keep =
        r.w.request("accounts.migrateResolve", json!({"action": "keep"}))
            .await;
    assert!(keep.error.is_none(), "{:?}", keep.error);
    assert_eq!(migrate(&r).await["state"], "none");
    assert!(root.join("auth/gemini-web").exists());
    // Delete (an explicit choice, whatever was decided before) removes it.
    let del =
        r.w.request("accounts.migrateResolve", json!({"action": "delete"}))
            .await;
    assert_eq!(del.payload["state"], "done", "{:?}", del.payload);
    assert!(!root.join("auth/gemini-web").exists());
    r.g.shutdown().await;
}
