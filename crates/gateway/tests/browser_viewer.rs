//! The live view of a headless Camoufox session through the real gateway: which window may watch, frames pushed to that
//! window alone one at a time, exclusive control against the agent, quotas, the end of a stream and what the audit trail
//! never holds. Skipped, with a message, when `CODEMCP_CAMOUFOX_EXE` is unset.
#![allow(missing_docs)]

mod common;

use codemcp_gateway::run::start;
use common::*;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Arc;
use std::time::Duration;

fn site() -> String {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { continue };
            std::thread::spawn(move || {
                let mut b = [0u8; 4096];
                let _ = s.read(&mut b);
                let body = "<title>watch</title><body style='margin:0'><button style='position:fixed;left:10px;top:10px;width:200px;height:80px' onclick='document.title=\"clicked\"'>go</button>";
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

fn approving() -> Responder {
    Arc::new(|e| match e.method.as_deref() {
        Some("ui.approve") => Some(Ok(
            json!({"approvalId": e.payload["approvalId"], "fingerprint": e.payload["fingerprint"], "decision": "allowOnce"}),
        )),
        _ => Some(Ok(
            json!({"content": [{"type": "text", "text": "host"}], "structuredContent": {}}),
        )),
    })
}

struct Mcp {
    url: String,
    token: String,
}
async fn tool(m: &Mcp, name: &str, args: Value) -> Value {
    tokio::time::sleep(Duration::from_millis(550)).await;
    let meta = json!({"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}});
    reqwest::Client::new()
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

fn events(c: &Client, method: &str) -> Vec<Value> {
    c.events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e.method.as_deref() == Some(method))
        .map(|e| e.payload.clone())
        .collect()
}

async fn until(mut f: impl FnMut() -> bool, what: &str) {
    for _ in 0..800 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_window_watches_and_controls_its_own_headless_session() {
    let Ok(exe) = std::env::var("CODEMCP_CAMOUFOX_EXE") else {
        println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
        return;
    };
    tokio::time::timeout(Duration::from_secs(240), flow(exe))
        .await
        .expect("the viewer flow hung");
}

async fn flow(exe: String) {
    let dir = temp_state_dir("browser-viewer");
    // Private sessions start headless by the setting's default; the last step opens one with a window, so nothing forces headless here.
    let mut config = cfg(&dir);
    config.browser_headless = false;
    let _g = start(config).await.unwrap();
    let wa = Client::connect(&dir, "wa", approving()).await;
    wa.register("/proj/a").await;
    wa.activate().await;
    let wb = Client::connect(&dir, "wb", approving()).await;
    wb.register("/proj/b").await;
    let r = wa
        .request(
            "browser.configure",
            json!({"camoufoxExecutable": exe, "allowPrivateNetwork": true}),
        )
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let v: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    let m = Mcp {
        url: v["url"].as_str().unwrap().to_owned(),
        token: v["token"].as_str().unwrap().to_owned(),
    };
    let base = site();
    let opened = tool(&m, "browser_open", json!({"url": format!("{base}/")})).await;
    assert_eq!(opened["isError"], false, "{opened}");
    let sid = opened["structuredContent"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Info says how the session runs; another workspace's window may not watch it.
    let info = wa.request("viewer.info", json!({"sessionId": sid})).await;
    assert_eq!(info.payload["mode"], "headless", "{info:?}");
    let other = wb.request("viewer.info", json!({"sessionId": sid})).await;
    assert!(
        other.error.is_some(),
        "another workspace's window is refused"
    );
    let other = wb.request("viewer.open", json!({"sessionId": sid})).await;
    assert!(other.error.is_some());

    // A frame reaches the owning window alone, and nothing more is sent until it is acknowledged.
    let open = wa
        .request(
            "viewer.open",
            json!({"sessionId": sid, "fps": 100, "width": 99999}),
        )
        .await;
    assert!(open.error.is_none(), "{open:?}");
    let stream = open.payload["streamId"].as_str().unwrap().to_owned();
    assert_eq!(open.payload["fps"], 15, "the rate is capped");
    assert_eq!(open.payload["width"], 1280, "the size is capped");
    until(
        || !events(&wa, "viewer.frame").is_empty(),
        "the first frame",
    )
    .await;
    let first = events(&wa, "viewer.frame")[0].clone();
    assert_eq!(first["streamId"], stream);
    assert!(
        first["data"].as_str().unwrap().starts_with("/9j/"),
        "a JPEG picture"
    );
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(
        events(&wa, "viewer.frame").len(),
        1,
        "no second frame before the acknowledgement"
    );
    assert!(
        events(&wb, "viewer.frame").is_empty(),
        "another window never receives a frame"
    );
    let stolen = wb
        .request("viewer.ack", json!({"streamId": stream, "seq": 1}))
        .await;
    assert!(
        stolen.error.is_some(),
        "another window cannot ack or control a stream that is not its own"
    );
    let stolen = wb
        .request("viewer.control", json!({"streamId": stream, "on": true}))
        .await;
    assert!(stolen.error.is_some());
    let r = wa
        .request(
            "viewer.ack",
            json!({"streamId": stream, "seq": first["seq"]}),
        )
        .await;
    assert!(r.error.is_none());
    // The page changes, so there is a frame to send.
    let ev = tool(
        &m,
        "browser_evaluate",
        json!({"sessionId": sid, "expression": "document.body.style.background='blue'; 1"}),
    )
    .await;
    assert_eq!(ev["isError"], false, "{ev}");
    until(
        || events(&wa, "viewer.frame").len() >= 2,
        "a frame after the acknowledgement",
    )
    .await;

    // Quotas.
    let second = wa.request("viewer.open", json!({"sessionId": sid})).await;
    assert!(
        second.error.is_none(),
        "a second view is allowed: {second:?}"
    );
    let third = wa.request("viewer.open", json!({"sessionId": sid})).await;
    assert!(third.error.is_some(), "a window has at most two live views");
    let sid2 = second.payload["streamId"].as_str().unwrap().to_owned();
    let r = wa.request("viewer.close", json!({"streamId": sid2})).await;
    assert!(r.error.is_none());
    until(
        || {
            events(&wa, "viewer.ended")
                .iter()
                .any(|e| e["streamId"] == sid2 && e["reason"] == "closed")
        },
        "the second view ending",
    )
    .await;

    // Exclusive control: the agent is refused meanwhile, and the person's click reaches the page.
    let last = events(&wa, "viewer.frame")
        .iter()
        .rev()
        .find(|f| f["streamId"] == stream)
        .unwrap()
        .clone();
    let r = wa
        .request(
            "viewer.input",
            json!({"streamId": stream, "input": {"type": "move", "x": 5, "y": 5}}),
        )
        .await;
    assert!(r.error.is_none());
    until(
        || {
            events(&wa, "viewer.state")
                .iter()
                .any(|e| e["notice"].is_string())
        },
        "a refusal of input without control",
    )
    .await;
    let r = wa
        .request("viewer.control", json!({"streamId": stream, "on": true}))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let snap = tool(&m, "browser_snapshot", json!({"sessionId": sid})).await;
    assert_eq!(
        snap["isError"], true,
        "the agent is refused while a person controls: {snap}"
    );
    let scale = last["width"].as_f64().unwrap() / 1280.0;
    for t in ["move", "down", "up"] {
        let r = wa
            .request("viewer.input", json!({"streamId": stream, "input": {"type": t, "x": 60.0 * scale, "y": 40.0 * scale, "button": 0}}))
            .await;
        assert!(r.error.is_none());
    }
    // Releasing control hands the browser back; the click happened.
    let r = wa
        .request("viewer.control", json!({"streamId": stream, "on": false}))
        .await;
    assert!(r.error.is_none());
    let title = tool(
        &m,
        "browser_evaluate",
        json!({"sessionId": sid, "expression": "document.title"}),
    )
    .await;
    assert_eq!(title["structuredContent"]["value"], "clicked", "{title}");

    // No picture and no key ever reaches the audit trail.
    let audit = wa.request("audit.list", json!({"limit": 200})).await;
    let text = audit.payload.to_string();
    assert!(!text.contains("/9j/"), "no frame in the audit trail");
    assert!(text.contains("viewer.open"), "the open is recorded");

    // Closing the browser session ends the stream.
    let closed = tool(&m, "browser_close", json!({"sessionId": sid})).await;
    assert_eq!(closed["isError"], false, "{closed}");
    until(
        || {
            events(&wa, "viewer.ended")
                .iter()
                .any(|e| e["streamId"] == stream && e["reason"] == "session_closed")
        },
        "the stream ending with its session",
    )
    .await;
    let gone = wa
        .request("viewer.ack", json!({"streamId": stream, "seq": 1}))
        .await;
    assert!(gone.error.is_some(), "an ended stream is unknown");

    // The default mode of a private session is a setting: with a window, there is nothing to stream, only a window to focus.
    let st = wa.request("browser.status", json!({})).await;
    assert_eq!(st.payload["privateHeadless"], true);
    assert_eq!(st.payload["agentHeadless"], true);
    let r = wa
        .request("browser.configure", json!({"agentHeadless": false}))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let st = wa.request("browser.status", json!({})).await;
    assert_eq!(st.payload["agentHeadless"], false);
    assert_eq!(
        st.payload["privateHeadless"], true,
        "the two modes are separate settings"
    );
    let r = wa
        .request("browser.configure", json!({"agentHeadless": "no"}))
        .await;
    assert!(r.error.is_some(), "a non-boolean mode is refused");
    let r = wa
        .request("browser.configure", json!({"agentHeadless": true}))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let r = wa
        .request("browser.configure", json!({"privateHeadless": false}))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let headed = tool(&m, "browser_open", json!({"url": format!("{base}/")})).await;
    assert_eq!(headed["isError"], false, "{headed}");
    assert_eq!(headed["structuredContent"]["headless"], false);
    let hid = headed["structuredContent"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let info = wa.request("viewer.info", json!({"sessionId": hid})).await;
    assert_eq!(info.payload["mode"], "headed");
    let refused = wa.request("viewer.open", json!({"sessionId": hid})).await;
    assert!(refused.error.is_some(), "a headed session has no stream");
    let focus = wa.request("viewer.focus", json!({"sessionId": hid})).await;
    assert!(focus.error.is_none(), "{focus:?}");
    let closed = wa
        .request("browser.session.close", json!({"sessionId": hid}))
        .await;
    assert!(closed.error.is_none(), "{closed:?}");
    let list = wa.request("browser.sessions", json!({})).await;
    assert!(list.payload["sessions"].as_array().unwrap().is_empty());
    assert!(list.payload["limits"]["maxTabs"].as_u64().unwrap() > 0);
}
