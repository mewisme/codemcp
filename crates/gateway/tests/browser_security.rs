//! SEC-01..03 through the real gateway and the real Camoufox browser:
//!
//! * SEC-01: the owner switch `allowPrivateNetwork` (default off) governs `browser_open` / `browser_navigate`.
//! * SEC-02: every privileged browser tool has its category and asks every time (no session grant), an approval is bound
//!   to the exact call, a session grant of one tool never covers another tool or another session, and no raw cookie or
//!   token reaches a result.
//! * SEC-03: password fields refuse typing and key presses, page content is marked untrusted, and neither page text,
//!   typed or evaluated secrets nor cookie values are in the trace or audit stores (every file is read).
//!
//! Needs `CODEMCP_CAMOUFOX_EXE`; prints SKIPPED without it.
#![allow(missing_docs)]

mod common;

use codemcp_gateway::run::start;
use common::*;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

const PAGE_TEXT: &str = "PAGE-MARKER-9917";
const COOKIE: &str = "COOKIE-SECRET-4182";
const TOKEN: &str = "LS-TOKEN-7731";
const EVAL_SECRET: &str = "EVAL-SECRET-4411";
const TYPED: &str = "TYPED-SECRET-5520";
const IMPORTED: &str = "IMPORTED-SECRET-6603";

fn site() -> String {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { continue };
            std::thread::spawn(move || {
                let mut b = [0u8; 4096];
                let _ = s.read(&mut b).unwrap_or(0);
                let body = format!(
                    "<title>Login</title><p>{PAGE_TEXT}</p><input id=pw type=password><input id=t type=text><select id=sel><option>one</option><option>two</option></select><script>localStorage.setItem('tok','{TOKEN}')</script>"
                );
                let _ = write!(
                    s,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nSet-Cookie: sid={COOKIE}; Path=/\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            });
        }
    });
    format!("http://127.0.0.1:{port}")
}

/// How the window double answers an approval.
#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Once,
    Session,
    /// Approves a fingerprint that belongs to another call.
    WrongFingerprint,
}

struct Seen {
    mode: Mutex<Mode>,
    prompts: Mutex<Vec<Value>>,
}

fn window() -> (Responder, Arc<Seen>) {
    let seen = Arc::new(Seen {
        mode: Mutex::new(Mode::Once),
        prompts: Mutex::default(),
    });
    let s = seen.clone();
    let r: Responder = Arc::new(move |e| match e.method.as_deref() {
        Some("ui.approve") => {
            s.prompts.lock().unwrap().push(e.payload.clone());
            let mode = *s.mode.lock().unwrap();
            let fp = if mode == Mode::WrongFingerprint {
                json!("0000-not-this-call")
            } else {
                e.payload["fingerprint"].clone()
            };
            Some(Ok(json!({
                "approvalId": e.payload["approvalId"], "fingerprint": fp,
                "decision": if mode == Mode::Session { "allowSession" } else { "allowOnce" },
            })))
        }
        _ => Some(Ok(
            json!({"content": [{"type": "text", "text": "host"}], "structuredContent": {}}),
        )),
    });
    (r, seen)
}

struct Mcp {
    url: String,
    token: String,
}

async fn tool(m: &Mcp, name: &str, args: Value) -> Value {
    // The gateway paces effectful calls; a test that drives dozens must keep pace.
    tokio::time::sleep(std::time::Duration::from_millis(550)).await;
    let meta = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}});
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(45))
        .build()
        .unwrap()
        .post(&m.url)
        .bearer_auth(&m.token)
        .header("content-type", "application/json")
        .header("mcp-method", "tools/call")
        .header("mcp-name", name)
        .header("mcp-protocol-version", "2026-07-28")
        .body(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args, "_meta": meta}}).to_string())
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap()["result"]
        .clone()
}

fn code(r: &Value) -> &str {
    r["structuredContent"]["error"]["code"]
        .as_str()
        .unwrap_or("")
}

fn ref_of(snap: &Value, kind: &str) -> String {
    snap["structuredContent"]["elements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| match kind {
            "pw" => e["sensitive"] == true,
            "t" => e["type"] == "text",
            _ => e["tag"] == "select",
        })
        .unwrap_or_else(|| panic!("no {kind} in {snap}"))["ref"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// Every file under `dir` (the trace and audit stores are binary) with its bytes as lossy text.
fn all_files(dir: &std::path::Path, out: &mut Vec<(std::path::PathBuf, String)>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if p.is_dir() {
            // The profiles are the browser's own storage, and browser-artifacts holds the files the person asked to export (their
            // own folder: cookies and storage state are meant to be there); neither is a trace or audit store.
            if p.file_name()
                .is_some_and(|n| n == "browser-profiles" || n == "browser-artifacts")
            {
                continue;
            }
            all_files(&p, out);
        } else if let Ok(b) = std::fs::read(&p) {
            out.push((p, String::from_utf8_lossy(&b).into_owned()));
        }
    }
}

async fn rig(
    tag: &str,
) -> Option<(
    codemcp_gateway::run::Running,
    Client,
    Mcp,
    Arc<Seen>,
    std::path::PathBuf,
)> {
    let Some(exe) = std::env::var("CODEMCP_CAMOUFOX_EXE").ok() else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return None;
    };
    let dir = temp_state_dir(tag);
    let mut c = cfg(&dir);
    // The fixtures' own switch is off here: SEC-01 is the thing under test, and the owner turns it on below when needed.
    c.browser_allow_private = false;
    let g = start(c).await.unwrap();
    let (r, seen) = window();
    let w = Client::connect(&dir, "wa", r).await;
    w.register("/proj/a").await;
    w.activate().await;
    let cfgr = w
        .request(
            "browser.configure",
            json!({"backend": "camoufox", "camoufoxExecutable": exe, "headless": true}),
        )
        .await;
    assert!(cfgr.error.is_none(), "{cfgr:?}");
    let v: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let m = Mcp {
        url: v["url"].as_str().unwrap().to_owned(),
        token: v["token"].as_str().unwrap().to_owned(),
    };
    Some((g, w, m, seen, dir))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sec01_private_destinations_are_refused_until_the_owner_allows_them() {
    let Some((g, w, m, seen, _dir)) = rig("sec01").await else {
        return;
    };
    let base = site();
    for url in [
        format!("{base}/"),
        "http://localhost:9/".to_owned(),
        "http://169.254.169.254/latest/meta-data/".to_owned(),
        "http://[::1]:9/".to_owned(),
        "http://2130706433/".to_owned(),
    ] {
        let r = tool(&m, "browser_open", json!({"url": url})).await;
        assert!(r["isError"] == true, "{url}: {r}");
        assert!(
            r["structuredContent"]["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains("not allowed"),
            "{url}: {r}"
        );
    }
    assert_eq!(
        g.hub.browser.count(),
        0,
        "no browser session was left behind"
    );
    let _ = seen;
    // The owner switch must be a boolean, and only the owner IPC can set it (browser_* has no such argument).
    let bad = w
        .request("browser.configure", json!({"allowPrivateNetwork": "yes"}))
        .await;
    assert!(bad.error.is_some());
    let schema_has_it = codemcp_gateway::browser_tools::defs()
        .iter()
        .any(|d| d.input_schema.to_string().contains("allowPrivateNetwork"));
    assert!(!schema_has_it, "no browser tool can take the switch");
    let on = w
        .request("browser.configure", json!({"allowPrivateNetwork": true}))
        .await;
    assert!(on.error.is_none(), "{on:?}");
    let ok = tool(&m, "browser_open", json!({"url": format!("{base}/")})).await;
    assert_eq!(ok["isError"], false, "{ok}");
    let sid = ok["structuredContent"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    // Turned off again, a navigation is refused at once (the setting is read live).
    let off = w
        .request("browser.configure", json!({"allowPrivateNetwork": false}))
        .await;
    assert!(off.error.is_none());
    let nav = tool(
        &m,
        "browser_navigate",
        json!({"sessionId": sid, "url": format!("{base}/x")}),
    )
    .await;
    assert!(
        nav["isError"] == true
            && nav["structuredContent"]["error"]["message"]
                .as_str()
                .unwrap()
                .contains("not allowed"),
        "{nav}"
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sec02_privileged_tools_ask_every_time_and_an_approval_binds_one_call() {
    let Some((g, w, m, seen, _dir)) = rig("sec02").await else {
        return;
    };
    let _ = w
        .request("browser.configure", json!({"allowPrivateNetwork": true}))
        .await;
    let base = site();
    let opened = tool(&m, "browser_open", json!({"url": format!("{base}/")})).await;
    let sid = opened["structuredContent"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    // (tool, category, arguments, asks?) : the catalogue says the category; the window sees the same one.
    let table: Vec<(&str, &str, Value, bool)> = vec![
        (
            "browser_evaluate",
            "execute",
            json!({"sessionId": sid, "expression": "1+1"}),
            true,
        ),
        (
            "browser_init_script",
            "execute",
            json!({"sessionId": sid, "script": "1"}),
            true,
        ),
        (
            "browser_import_cookies",
            "execute",
            json!({"sessionId": sid, "cookiesFile": "none.txt"}),
            true,
        ),
        (
            "browser_export_storage_state",
            "execute",
            json!({"sessionId": sid}),
            true,
        ),
        (
            "browser_import_local_storage",
            "execute",
            json!({"sessionId": sid, "origins": [{"origin": base, "localStorage": [{"name": "k", "value": "v"}]}]}),
            true,
        ),
        (
            "browser_upload",
            "network",
            json!({"sessionId": sid, "selector": "#t", "files": ["a.txt"]}),
            true,
        ),
        (
            "browser_export_har",
            "write",
            json!({"sessionId": sid}),
            true,
        ),
        (
            "browser_emulate",
            "control",
            json!({"sessionId": sid, "colorScheme": "dark"}),
            true,
        ),
        ("browser_network", "read", json!({"sessionId": sid}), false),
        (
            "browser_downloads",
            "read",
            json!({"sessionId": sid}),
            false,
        ),
    ];
    let defs = codemcp_gateway::browser_tools::defs();
    *seen.mode.lock().unwrap() = Mode::Session;
    for (name, category, args, asks) in &table {
        let def = defs.iter().find(|d| d.name == *name).unwrap();
        assert_eq!(
            def.category.as_str(),
            *category,
            "{name}: catalogue category"
        );
        for round in 1..=2 {
            let before = seen.prompts.lock().unwrap().len();
            let _ = tool(&m, name, args.clone()).await;
            let prompts = seen.prompts.lock().unwrap().clone();
            let asked = prompts.len() - before;
            assert_eq!(
                asked,
                usize::from(*asks),
                "{name} round {round}: asked {asked} times"
            );
            if *asks {
                let p = &prompts[before];
                assert_eq!(p["tool"], *name);
                assert_eq!(
                    p["category"], *category,
                    "{name}: the window is told the real category"
                );
                assert_eq!(
                    p["sessionScope"],
                    Value::Null,
                    "{name} never offers a session grant, even when 'allow session' is answered"
                );
            }
        }
    }

    // A session grant of one tool covers neither another tool nor another session.
    let before = seen.prompts.lock().unwrap().len();
    let click = |s: &str| json!({"sessionId": s, "selector": "#t"});
    let _ = tool(&m, "browser_click", click(&sid)).await;
    assert_eq!(seen.prompts.lock().unwrap().len(), before + 1);
    assert!(
        seen.prompts.lock().unwrap()[before]["sessionScope"].is_string(),
        "a click offers a session grant"
    );
    let _ = tool(
        &m,
        "browser_click",
        json!({"sessionId": sid, "selector": "#sel"}),
    )
    .await;
    assert_eq!(
        seen.prompts.lock().unwrap().len(),
        before + 1,
        "the grant covers the same tool in the same session"
    );
    let _ = tool(&m, "browser_press", json!({"sessionId": sid, "key": "Tab"})).await;
    assert_eq!(
        seen.prompts.lock().unwrap().len(),
        before + 2,
        "another tool asks"
    );
    let other = tool(&m, "browser_open", json!({"url": format!("{base}/")})).await;
    let sid2 = other["structuredContent"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let n = seen.prompts.lock().unwrap().len();
    let _ = tool(&m, "browser_click", click(&sid2)).await;
    assert_eq!(
        seen.prompts.lock().unwrap().len(),
        n + 1,
        "another session asks"
    );
    let n = seen.prompts.lock().unwrap().len();
    let _ = tool(
        &m,
        "browser_evaluate",
        json!({"sessionId": sid, "expression": "2"}),
    )
    .await;
    assert_eq!(
        seen.prompts.lock().unwrap().len(),
        n + 1,
        "a click grant never covers evaluate"
    );

    // An approval is bound to its call: one given for another fingerprint runs nothing.
    *seen.mode.lock().unwrap() = Mode::WrongFingerprint;
    for (name, args) in [
        (
            "browser_evaluate",
            json!({"sessionId": sid, "expression": "document.title"}),
        ),
        (
            "browser_navigate",
            json!({"sessionId": sid, "url": format!("{base}/other")}),
        ),
    ] {
        let r = tool(&m, name, args).await;
        assert_eq!(code(&r), "ApprovalDenied", "{name}: {r}");
    }
    let still = tool(&m, "browser_list", json!({})).await;
    assert!(
        still["structuredContent"]["sessions"]
            .as_array()
            .unwrap()
            .len()
            >= 2
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sec03_password_fields_refuse_typing_and_no_secret_reaches_results_trace_or_audit() {
    let Some((g, w, m, _seen, dir)) = rig("sec03").await else {
        return;
    };
    let _ = w
        .request("browser.configure", json!({"allowPrivateNetwork": true}))
        .await;
    let base = site();
    let opened = tool(&m, "browser_open", json!({"url": format!("{base}/")})).await;
    assert_eq!(opened["isError"], false, "{opened}");
    let sid = opened["structuredContent"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let snap = tool(&m, "browser_snapshot", json!({"sessionId": sid})).await;
    // Page content is marked untrusted, in the text and in the structure.
    assert!(
        snap["content"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("[UNTRUSTED WEB CONTENT"),
        "{snap}"
    );
    assert_eq!(snap["structuredContent"]["untrusted"], true, "{snap}");
    assert!(
        snap["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains(PAGE_TEXT)
    );
    let pw = ref_of(&snap, "pw");
    let text = ref_of(&snap, "t");
    let select = ref_of(&snap, "select");

    // browser_type: refused into the password field (by ref and by selector), fine into a text field.
    let r = tool(
        &m,
        "browser_type",
        json!({"sessionId": sid, "ref": pw, "text": TYPED}),
    )
    .await;
    assert!(r["isError"] == true, "{r}");
    let r = tool(
        &m,
        "browser_type",
        json!({"sessionId": sid, "selector": "#pw", "text": TYPED}),
    )
    .await;
    assert!(r["isError"] == true, "{r}");
    // browser_press: a character goes nowhere near a focused password field; Enter and Tab are still keys.
    let _ = tool(&m, "browser_click", json!({"sessionId": sid, "ref": pw})).await;
    let r = tool(&m, "browser_press", json!({"sessionId": sid, "key": "x"})).await;
    assert!(
        r["isError"] == true,
        "a character into a password field: {r}"
    );
    let r = tool(&m, "browser_press", json!({"sessionId": sid, "key": "Tab"})).await;
    assert_eq!(r["isError"], false, "{r}");
    // browser_select: not a way to write into a password field either.
    let r = tool(
        &m,
        "browser_select",
        json!({"sessionId": sid, "ref": pw, "option": TYPED}),
    )
    .await;
    assert!(r["isError"] == true, "{r}");
    let value = tool(
        &m,
        "browser_evaluate",
        json!({"sessionId": sid, "expression": "document.getElementById('pw').value"}),
    )
    .await;
    assert_eq!(
        value["structuredContent"]["value"], "",
        "nothing reached the password field: {value}"
    );

    // Other secret-bearing arguments: typed text, an evaluated expression, an imported value.
    let ok = tool(
        &m,
        "browser_type",
        json!({"sessionId": sid, "ref": text, "text": TYPED}),
    )
    .await;
    assert_eq!(ok["isError"], false, "{ok}");
    let _ = tool(
        &m,
        "browser_select",
        json!({"sessionId": sid, "ref": select, "option": "two"}),
    )
    .await;
    let ev = tool(
        &m,
        "browser_evaluate",
        json!({"sessionId": sid, "expression": format!("'{EVAL_SECRET}'.length")}),
    )
    .await;
    assert_eq!(ev["isError"], false, "{ev}");
    let _ = tool(
        &m,
        "browser_import_local_storage",
        json!({"sessionId": sid, "origins": [{"origin": base, "localStorage": [{"name": "imp", "value": IMPORTED}]}]}),
    )
    .await;

    // No raw cookie or token in any result.
    let mut results = vec![snap.to_string()];
    for (name, args) in [
        ("browser_network", json!({"sessionId": sid})),
        ("browser_export_storage_state", json!({"sessionId": sid})),
        ("browser_export_har", json!({"sessionId": sid})),
        ("browser_console", json!({"sessionId": sid})),
        ("browser_list_tabs", json!({"sessionId": sid})),
        ("browser_list", json!({})),
    ] {
        results.push(tool(&m, name, args).await.to_string());
    }
    for r in &results {
        assert!(!r.contains(COOKIE), "a cookie value reached a result: {r}");
        assert!(
            !r.contains(TOKEN) || r == &results[0],
            "a storage token reached a result: {r}"
        );
    }

    // Trace and audit: every byte of every store, not only what the API lists.
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    g.shutdown().await;
    let mut files = Vec::new();
    all_files(&dir, &mut files);
    assert!(
        files
            .iter()
            .any(|(p, _)| p.to_string_lossy().contains("trace")),
        "the trace store exists"
    );
    for (what, secret) in [
        ("page text", PAGE_TEXT),
        ("a cookie", COOKIE),
        ("a storage token", TOKEN),
        ("an evaluated secret", EVAL_SECRET),
        ("typed text", TYPED),
        ("an imported value", IMPORTED),
    ] {
        for (path, text) in &files {
            assert!(
                !text.contains(secret),
                "{what} ({secret}) is in {}",
                path.display()
            );
        }
    }
}
