//! The live view of a headless Camoufox session through the real gateway: which window may watch, frames pushed to that
//! window alone one at a time, exclusive control against the agent, quotas, the end of a stream and what the audit trail
//! never holds. Skipped, with a message, when `CODEMCP_CAMOUFOX_EXE` is unset.
#![allow(missing_docs)]

use crate::common::*;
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
    for (bad, why) in [
        (json!({"privateHeadless": "no"}), "a non-boolean mode"),
        (json!({"agentHeadless": false}), "an unknown setting"),
    ] {
        let r = wa.request("browser.configure", bad).await;
        assert!(r.error.is_some(), "{why} is refused");
    }
    let st = wa.request("browser.status", json!({})).await;
    assert_eq!(st.payload["privateHeadless"], true);
    let r = wa
        .request("browser.configure", json!({"privateHeadless": false}))
        .await;
    assert!(r.error.is_none(), "{r:?}");
    let st = wa.request("browser.status", json!({})).await;
    assert_eq!(st.payload["privateHeadless"], false);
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

/// A window with one headless session open and its page watched.
struct Rig {
    wa: Client,
    m: Mcp,
    base: String,
    sid: String,
    _g: codemcp_gateway::run::Running,
}

impl Rig {
    async fn new(tag: &str) -> Option<Self> {
        let Ok(exe) = std::env::var("CODEMCP_CAMOUFOX_EXE") else {
            println!("SKIPPED: CODEMCP_CAMOUFOX_EXE not set");
            return None;
        };
        let dir = temp_state_dir(tag);
        let g = start(cfg(&dir)).await.unwrap();
        let wa = Client::connect(&dir, "wa", approving()).await;
        wa.register("/proj/a").await;
        wa.activate().await;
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
        Some(Self {
            wa,
            m,
            base,
            sid,
            _g: g,
        })
    }

    /// Opens a live view and waits for its first frame.
    async fn watch(&self) -> String {
        let r = self.ok("viewer.open", json!({"sessionId": self.sid})).await;
        let stream = r["streamId"].as_str().unwrap().to_owned();
        self.frames(&stream, 1).await;
        stream
    }

    async fn ok(&self, method: &str, payload: Value) -> Value {
        let r = self.wa.request(method, payload).await;
        assert!(r.error.is_none(), "{method}: {r:?}");
        r.payload
    }

    /// Waits until the stream has sent `n` frames; returns the sequence of the last one.
    async fn frames(&self, stream: &str, n: usize) -> u64 {
        let of = || {
            let mut f = events(&self.wa, "viewer.frame");
            f.retain(|e| e["streamId"] == stream);
            f
        };
        until(|| of().len() >= n, "a frame").await;
        of().last().unwrap()["seq"].as_u64().unwrap()
    }

    async fn ack(&self, stream: &str, seq: u64) {
        self.ok("viewer.ack", json!({"streamId": stream, "seq": seq}))
            .await;
    }

    async fn control(&self, stream: &str, on: bool) {
        self.ok("viewer.control", json!({"streamId": stream, "on": on}))
            .await;
    }

    async fn input(&self, stream: &str, input: Value) {
        self.ok("viewer.input", json!({"streamId": stream, "input": input}))
            .await;
    }

    async fn ended(&self, stream: &str) -> String {
        let of = || {
            let e = events(&self.wa, "viewer.ended");
            e.into_iter().find(|e| e["streamId"] == stream)
        };
        until(|| of().is_some(), "the end of the stream").await;
        of().unwrap()["reason"].as_str().unwrap().to_owned()
    }

    async fn eval(&self, expression: &str) -> Value {
        let r = tool(
            &self.m,
            "browser_evaluate",
            json!({"sessionId": self.sid, "expression": expression}),
        )
        .await;
        assert_eq!(r["isError"], false, "{r}");
        r["structuredContent"]["value"].clone()
    }
}

/// Runs `test` and closes the browser also when it fails: an open one would keep the test process from ending.
async fn with_rig<F>(tag: &str, test: impl FnOnce(Arc<Rig>) -> F)
where
    F: Future<Output = ()> + Send + 'static,
{
    let Some(r) = Rig::new(tag).await else {
        return;
    };
    let r = Arc::new(r);
    let limit = Duration::from_secs(120);
    let out = tokio::spawn(tokio::time::timeout(limit, test(r.clone()))).await;
    r.ok("browser.session.close", json!({"sessionId": r.sid}))
        .await;
    match out {
        Ok(done) => done.expect("the test took too long"),
        Err(e) => std::panic::resume_unwind(e.into_panic()),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn closing_the_watched_tab_ends_its_stream() {
    with_rig("viewer-tab", |r| async move {
        let stream = r.watch().await;
        let watched = r.ok("viewer.info", json!({"sessionId": r.sid})).await["activeTabId"].clone();
        let url = format!("{}/", r.base);
        let t = tool(
            &r.m,
            "browser_new_tab",
            json!({"sessionId": r.sid, "url": url}),
        )
        .await;
        assert_eq!(t["isError"], false, "{t}");
        // Another tab coming or going leaves the stream alone.
        assert!(events(&r.wa, "viewer.ended").is_empty());
        let seq = r.frames(&stream, 1).await;
        r.ack(&stream, seq).await;
        let t = tool(
            &r.m,
            "browser_close_tab",
            json!({"sessionId": r.sid, "tabId": watched}),
        )
        .await;
        assert_eq!(t["isError"], false, "{t}");
        assert_eq!(r.ended(&stream).await, "tab_closed");
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn releasing_control_releases_what_the_person_still_holds() {
    with_rig("viewer-held", |r| async move {
    r.eval("globalThis.log = []; for (const n of ['keydown', 'keyup', 'mousedown', 'mousemove', 'mouseup']) addEventListener(n, (e) => { if (!e.repeat) log.push([n, e.key ?? e.button, e.shiftKey, e.buttons ?? 0].join()); }, true); 1")
        .await;
    let stream = r.watch().await;
    r.control(&stream, true).await;
    let shift =
        json!({"type": "key", "down": true, "key": "Shift", "code": "ShiftLeft", "keyCode": 16});
    r.input(&stream, shift).await;
    r.input(
        &stream,
        json!({"type": "down", "x": 300, "y": 300, "button": 0}),
    )
    .await;
    r.input(&stream, json!({"type": "move", "x": 340, "y": 320}))
        .await;
    r.control(&stream, false).await;
    let t = tool(
        &r.m,
        "browser_press",
        json!({"sessionId": r.sid, "key": "Escape"}),
    )
    .await;
    assert_eq!(t["isError"], false, "{t}");
    let log = r.eval("log.join(' ')").await;
    let log: Vec<&str> = log.as_str().unwrap().split(' ').collect();
    let has = |start: &str, end: &str| log.iter().any(|l| l.starts_with(start) && l.ends_with(end));
    assert!(
        has("mousemove,0,", ",1"),
        "a drag names its button: {log:?}"
    );
    assert!(has("mouseup,0,", ",0"), "{log:?}");
    assert!(has("keyup,Shift", ""), "{log:?}");
    assert!(
        log.contains(&"keydown,Escape,false,0"),
        "the agent's key carries no Shift: {log:?}"
    );
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_busy_page_loses_neither_an_acknowledgement_nor_a_close() {
    with_rig("viewer-busy", |r| async move {
    r.eval("addEventListener('keydown', (e) => { if (e.repeat) return; const t = Date.now(); while (Date.now() - t < 4000); document.body.style.background = e.key === 'a' ? 'blue' : 'green'; }); 1")
        .await;
    let stream = r.watch().await;
    r.control(&stream, true).await;
    let key = |k: &str, down: bool| json!({"type": "key", "down": down, "key": k, "code": k, "keyCode": 65});
    let flood = async || {
        for x in 0..100 {
            r.input(&stream, json!({"type": "move", "x": x, "y": 5}))
                .await;
        }
    };
    r.input(&stream, key("a", true)).await;
    flood().await;
    let seq = r.frames(&stream, 1).await;
    r.ack(&stream, seq).await;
    r.frames(&stream, 2).await;
    r.input(&stream, key("a", false)).await;

    r.input(&stream, key("b", true)).await;
    flood().await;
    r.ok("viewer.close", json!({"streamId": stream})).await;
    assert_eq!(r.ended(&stream).await, "closed");
    // The end handed control back.
    r.eval("1").await;
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn closing_one_view_of_a_tab_leaves_the_other_running() {
    with_rig("viewer-two", |r| async move {
        let first = r.watch().await;
        let second = r.watch().await;
        r.ok("viewer.close", json!({"streamId": second})).await;
        assert_eq!(r.ended(&second).await, "closed");
        let mut seen = 1;
        for colour in ["blue", "green"] {
            let seq = r.frames(&first, seen).await;
            r.ack(&first, seq).await;
            // A frame of the old picture may still have been on its way; the next one shows the change.
            tokio::time::sleep(Duration::from_millis(500)).await;
            r.eval(&format!("document.body.style.background = '{colour}'; 1"))
                .await;
            seen = seq as usize + 1;
        }
        r.frames(&first, seen).await;
    })
    .await;
}
