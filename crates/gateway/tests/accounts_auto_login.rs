//! Automatic sign-in through the real gateway: the credentials come from the window per use over the owner IPC
//! (`accounts.credentials.get`), are typed into a SCRIPTED FAKE provider form on the real Camoufox browser and are kept
//! nowhere. The fake proves the machinery and its policy (second factor, passkey, CAPTCHA and rejected credentials all
//! end in `needs_user_action`); it proves nothing about a real provider, and none is registered in production.
//! Needs CODEMCP_CAMOUFOX_EXE; prints SKIPPED without it.
#![allow(missing_docs)]

mod common;

use codemcp_gateway::accounts::{FormFlow, UserAction};
use codemcp_gateway::run::start;
use common::*;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

const PAGE: &str = r#"<!doctype html><title>Sign in</title>
<div id="step1"><input id="u" autocomplete="username"><button id="next" type="button">Next</button></div>
<div id="step2" hidden><input id="p" type="password"><button id="go" type="button">Sign in</button><p id="err" hidden>Wrong password</p></div>
<div id="mfa" hidden><p>Enter the code</p><input id="code" autocomplete="one-time-code"></div>
<div id="robot" hidden><p>Please verify you are human</p></div>
<script>
const $ = (i) => document.getElementById(i);
$('next').onclick = () => { $('step1').hidden = true; $('step2').hidden = false; $('p').focus(); };
$('go').onclick = async () => {
  const body = 'u=' + encodeURIComponent($('u').value) + '&p=' + encodeURIComponent($('p').value);
  const r = await (await fetch('/submit', { method: 'POST', body })).text();
  if (r === 'ok') location = '/do-login';
  else if (r === 'mfa') { $('step2').hidden = true; $('mfa').hidden = false; }
  else if (r === 'robot') { $('step2').hidden = true; $('robot').hidden = false; }
  else $('err').hidden = false;
};
</script>"#;

/// The fake provider: what it received through the form, and how it answers a password.
#[derive(Default)]
struct Seen {
    forms: Mutex<Vec<(String, String)>>,
}

fn fake_provider(seen: Arc<Seen>) -> String {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { continue };
            let seen = seen.clone();
            std::thread::spawn(move || {
                let mut b = [0u8; 8192];
                let n = s.read(&mut b).unwrap_or(0);
                let req = String::from_utf8_lossy(&b[..n]).to_string();
                let path = req.split_whitespace().nth(1).unwrap_or("/").to_owned();
                let authed = req.to_lowercase().contains("auth=1");
                let mut reply = |status: &str, ctype: &str, extra: &str, body: &str| {
                    let _ = write!(
                        s,
                        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                };
                if path.starts_with("/api/auth/session") {
                    if authed {
                        reply(
                            "200 OK",
                            "application/json",
                            "",
                            r#"{"user":{"name":"Mew"}}"#,
                        );
                    } else {
                        reply("401 Unauthorized", "text/plain", "", "no");
                    }
                } else if path.starts_with("/submit") {
                    let body = req.split("\r\n\r\n").nth(1).unwrap_or("");
                    let field = |k: &str| {
                        body.split('&')
                            .find_map(|kv| kv.strip_prefix(&format!("{k}=")))
                            .unwrap_or("")
                            .replace("%40", "@")
                    };
                    let (u, p) = (field("u"), field("p"));
                    let answer = match p.as_str() {
                        "correct-horse" => "ok",
                        "needs-code" => "mfa",
                        "robot-check" => "robot",
                        _ => "bad",
                    };
                    seen.forms.lock().unwrap().push((u, p));
                    reply("200 OK", "text/plain", "", answer);
                } else if path.starts_with("/do-login") {
                    reply(
                        "302 Found",
                        "text/plain",
                        "Set-Cookie: auth=1; Path=/; Max-Age=3600\r\nLocation: /\r\n",
                        "",
                    );
                } else if path.starts_with("/signin") {
                    reply("200 OK", "text/html", "", PAGE);
                } else if authed {
                    reply(
                        "200 OK",
                        "text/html",
                        "",
                        "<title>Chat</title><textarea id=\"prompt-textarea\"></textarea>",
                    );
                } else {
                    reply(
                        "200 OK",
                        "text/html",
                        "",
                        "<title>Welcome</title><a href=\"/auth/login\" data-testid=\"login-button\">Log in</a>",
                    );
                }
            });
        }
    });
    format!("http://127.0.0.1:{port}")
}

const FLOW: FormFlow = FormFlow {
    account: "chatgpt-web",
    username_field: "#u",
    username_next: "#next",
    password_field: "#p",
    submit: "#go",
    signed_in: "#prompt-textarea",
    challenge_selectors: &[(UserAction::Mfa, "input[autocomplete=one-time-code]")],
    challenge_text: &[(UserAction::Captcha, "verify you are human")],
};

/// The window double: answers the credential request from `creds` and counts how often it was asked.
fn window(creds: Arc<Mutex<Value>>, asked: Arc<AtomicUsize>) -> Responder {
    Arc::new(move |e| match e.method.as_deref() {
        Some("accounts.credentials.get") => {
            asked.fetch_add(1, Ordering::SeqCst);
            assert_eq!(e.payload["provider"], "chatgpt-web");
            Some(Ok(creds.lock().unwrap().clone()))
        }
        _ => Some(Ok(
            json!({"content": [{"type": "text", "text": "host"}], "structuredContent": {}}),
        )),
    })
}

struct Rig {
    g: codemcp_gateway::run::Running,
    w: Client,
    dir: std::path::PathBuf,
    seen: Arc<Seen>,
    creds: Arc<Mutex<Value>>,
    asked: Arc<AtomicUsize>,
}

async fn rig(tag: &str, register_flow: bool) -> Option<Rig> {
    let Some(exe) = std::env::var("CODEMCP_CAMOUFOX_EXE").ok() else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return None;
    };
    let dir = temp_state_dir(tag);
    let seen = Arc::new(Seen::default());
    let base = fake_provider(seen.clone());
    let mut c = cfg(&dir);
    c.account_origins = HashMap::from([(
        "chatgpt-web".to_owned(),
        (base.clone(), format!("{base}/signin")),
    )]);
    let g = start(c).await.unwrap();
    let creds = Arc::new(Mutex::new(
        json!({"status": "provided", "username": "mew@example.com", "password": "correct-horse"}),
    ));
    let asked = Arc::new(AtomicUsize::new(0));
    let w = Client::connect(&dir, "wa", window(creds.clone(), asked.clone())).await;
    w.register("/proj/a").await;
    w.activate().await;
    let r = w
        .request(
            "browser.configure",
            json!({"backend": "camoufox", "camoufoxExecutable": exe, "headless": true, "allowPrivateNetwork": true}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    if register_flow {
        g.hub.accounts.register_login_flow(Arc::new(FLOW));
    }
    Some(Rig {
        g,
        w,
        dir,
        seen,
        creds,
        asked,
    })
}

impl Rig {
    async fn auto(&self) -> Result<Value, String> {
        let r = self
            .w
            .request("accounts.autoLogin", json!({"provider": "chatgpt-web"}))
            .await;
        match r.error {
            Some(e) => Err(e.message),
            None => Ok(r.payload),
        }
    }

    fn set_creds(&self, v: Value) {
        *self.creds.lock().unwrap() = v;
    }

    /// Every file of the state directory except the browser's own profile, as text.
    fn state_text(&self) -> String {
        fn walk(dir: &std::path::Path, out: &mut String) {
            for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                let p = e.path();
                if p.is_dir() {
                    if p.file_name().is_some_and(|n| n == "browser-profiles") {
                        continue;
                    }
                    walk(&p, out);
                } else if let Ok(b) = std::fs::read(&p) {
                    // Binary stores (the trace and audit databases) are searched too.
                    out.push_str(&String::from_utf8_lossy(&b));
                }
            }
        }
        let mut out = String::new();
        walk(&self.dir, &mut out);
        out
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_provider_offers_automatic_sign_in_and_nothing_is_asked_or_opened() {
    let Some(r) = rig("auto-none", false).await else {
        return;
    };
    for id in ["chatgpt-web", "claude-web", "gemini-web"] {
        let e =
            r.w.request("accounts.autoLogin", json!({"provider": id}))
                .await;
        let msg = e.error.expect("refused").message;
        assert!(msg.contains("automatic sign-in is not available"), "{msg}");
    }
    let list = r.w.request("accounts.list", json!({})).await.payload;
    for p in list["providers"].as_array().unwrap() {
        assert_eq!(p["autoLogin"]["supported"], false);
        assert!(p["autoLogin"]["reason"].as_str().unwrap().len() > 20);
    }
    assert_eq!(
        r.asked.load(Ordering::SeqCst),
        0,
        "no credential was asked for"
    );
    assert_eq!(r.g.hub.browser.count(), 0, "no browser was opened");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn credentials_are_fetched_per_use_typed_into_the_form_and_kept_nowhere() {
    let Some(r) = rig("auto-ok", true).await else {
        return;
    };
    let v = r.auto().await.expect("signed in");
    assert_eq!(v["autoLogin"]["state"], "signed_in", "{v}");
    assert_eq!(v["status"], "connected_verified", "{v}");
    assert_eq!(v["autoLogin"].get("message"), None);
    // The provider's form received exactly what the window handed over, typed by the browser.
    assert_eq!(
        *r.seen.forms.lock().unwrap(),
        [("mew@example.com".to_owned(), "correct-horse".to_owned())]
    );
    assert_eq!(r.g.hub.browser.count(), 0, "the sign-in tab ended");
    assert!(r.dir.join("browser-profiles/auth/chatgpt-web").exists());
    // Nothing the gateway wrote holds a credential, and the reply does not either.
    let state = r.state_text();
    assert!(!state.contains("correct-horse") && !state.contains("mew@example.com"));
    assert!(!v.to_string().contains("correct-horse"));
    assert!(!v.to_string().contains("mew@example.com"));
    // Each use asks again: nothing is cached.
    let _ = r.auto().await;
    assert_eq!(r.asked.load(Ordering::SeqCst), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_second_factor_a_captcha_and_a_rejection_end_with_needs_user_action_and_no_open_browser()
{
    let Some(r) = rig("auto-stop", true).await else {
        return;
    };
    for (password, action) in [
        ("needs-code", "mfa"),
        ("robot-check", "captcha"),
        ("wrong-pass", "credentials_rejected"),
    ] {
        r.set_creds(
            json!({"status": "provided", "username": "mew@example.com", "password": password}),
        );
        let v = r.auto().await.unwrap_or_else(|e| panic!("{action}: {e}"));
        assert_eq!(v["autoLogin"]["state"], "needs_user_action", "{v}");
        assert_eq!(v["autoLogin"]["action"], action, "{v}");
        assert_ne!(v["status"], "connected_verified", "{v}");
        assert_eq!(v["lastErrorCode"], format!("needs_user_action:{action}"));
        assert_eq!(
            r.g.hub.browser.count(),
            0,
            "{action}: the browser was closed"
        );
        assert!(!r.state_text().contains(password), "{action}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn missing_or_declined_credentials_open_no_browser() {
    let Some(r) = rig("auto-decline", true).await else {
        return;
    };
    for reply in [
        json!({"status": "unavailable"}),
        json!({"status": "declined"}),
        json!({"status": "provided", "username": "", "password": ""}),
    ] {
        r.set_creds(reply);
        let e = r.auto().await.expect_err("refused");
        assert!(
            e.contains("credentials"),
            "the reason names the credentials: {e}"
        );
    }
    assert_eq!(r.asked.load(Ordering::SeqCst), 3);
    assert_eq!(r.g.hub.browser.count(), 0);
    assert!(r.seen.forms.lock().unwrap().is_empty());
}
