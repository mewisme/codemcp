//! One browser tab: navigation state tracked from events, plus the page commands.

use crate::conn::{Connection, Event};
use crate::error::{Error, Result};
use crate::observe::{DialogInfo, Observed};
use base64::Engine as _;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

/// How long a new tab may take to report its first frame and execution context: its content process starts on demand,
/// and a machine running several browsers at once needs well beyond the usual second.
const PAGE_READY_TIMEOUT: Duration = Duration::from_secs(30);

/// How long a brand-new tab may take to report its first frame before it is replaced.
pub(crate) const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(10);

/// Default time one protocol command may take.
pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Default)]
pub(crate) struct State {
    pub(crate) main_frame: Option<String>,
    pub(crate) url: String,
    /// `(frame id, execution context id)` of default contexts.
    pub(crate) contexts: Vec<(String, String)>,
    /// `(seq, frame id, navigation id)` of navigations the browser began, whether or not they commit.
    pub(crate) starts: Vec<(u64, String, String)>,
    pub(crate) commits: Vec<(u64, String, String)>,
    /// `(seq, frame id, navigation id, error)` of navigations the browser gave up on (refused by a guard, unreachable).
    pub(crate) aborts: Vec<(u64, String, String, String)>,
    pub(crate) lifecycle: Vec<(u64, String, String)>,
    /// Sequence number of the latest same-document navigation (history API, fragment).
    pub(crate) same_doc_seq: u64,
    pub(crate) seq: u64,
    pub(crate) detached: bool,
    pub(crate) obs: Observed,
}

/// A page (tab) of one browser.
pub struct Page {
    pub(crate) conn: Arc<Connection>,
    pub(crate) session_id: String,
    pub(crate) state: Arc<Mutex<State>>,
    changed: Arc<Notify>,
    /// What to do with a dialog: 0 = alert and beforeunload accepted, confirm and prompt dismissed; 1 = accept all;
    /// 2 = dismiss all. A dialog blocks the page, so one is always answered.
    pub(crate) dialog_mode: Arc<std::sync::atomic::AtomicU8>,
    /// The running screencast of this tab, if any.
    pub(crate) capture: crate::screencast::Slot,
}

impl Page {
    /// `events` is a receiver subscribed before the tab existed, so nothing it reported meanwhile (its first execution
    /// context, say) is missed.
    pub(crate) fn attach(
        conn: Arc<Connection>,
        session_id: String,
        mut events: tokio::sync::broadcast::Receiver<Event>,
    ) -> Self {
        let state = Arc::new(Mutex::new(State::default()));
        let changed = Arc::new(Notify::new());
        let dialog_mode = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let (s, st, ch) = (session_id.clone(), state.clone(), changed.clone());
        let (dm, c) = (dialog_mode.clone(), Arc::downgrade(&conn));
        tokio::spawn(async move {
            loop {
                match events.recv().await {
                    Ok(event) if event.session_id == s => {
                        let dialog = apply(&st, &event);
                        ch.notify_waiters();
                        if let Some(d) = dialog {
                            answer_dialog(
                                &c,
                                &s,
                                &d,
                                dm.load(std::sync::atomic::Ordering::Relaxed),
                            );
                        }
                    }
                    Ok(event)
                        if event.method == "Browser.detachedFromTarget"
                            && event.params.get("sessionId").and_then(Value::as_str)
                                == Some(s.as_str()) =>
                    {
                        st.lock().unwrap_or_else(|e| e.into_inner()).detached = true;
                        ch.notify_waiters();
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
            st.lock().unwrap_or_else(|e| e.into_inner()).detached = true;
            ch.notify_waiters();
        });
        Self {
            conn,
            session_id,
            state,
            changed,
            dialog_mode,
            capture: crate::screencast::Slot::default(),
        }
    }

    /// Whether the tab is gone (closed by a person, by the page, or with its browser).
    pub fn is_closed(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .detached
    }

    /// Whether the tab is gone, now or within `timeout`.
    pub async fn closes_within(&self, timeout: Duration) -> bool {
        self.wait_for("tab to close", timeout, |s| s.detached.then_some(()))
            .await
            .is_ok()
    }

    /// Current main-frame URL as last reported by the browser.
    pub fn url(&self) -> String {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .url
            .clone()
    }

    /// Sends a page-scoped command.
    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.conn
            .call(Some(&self.session_id), method, params, COMMAND_TIMEOUT)
            .await
    }

    pub(crate) async fn wait_for<T>(
        &self,
        what: &str,
        timeout: Duration,
        mut check: impl FnMut(&State) -> Option<T>,
    ) -> Result<T> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(found) = check(&state) {
                    return Ok(found);
                }
                if state.detached {
                    return Err(Error::Closed("the page is gone".into()));
                }
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return Err(Error::Timeout(what.to_owned()));
            }
        }
    }

    /// A mark to take before pointer or key input, for [`Self::settle_after_input`].
    pub fn input_mark(&self) -> u64 {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).seq
    }

    /// After input dispatched since `mark`: gives the page `grace` to begin a navigation of the main frame, then waits
    /// (at most `timeout` per step) for the document it leads to. Without a navigation this is just the `grace` pause.
    /// Never fails: the input already happened, and the caller reports whatever page is there.
    pub async fn settle_after_input(&self, mark: u64, grace: Duration, timeout: Duration) {
        tokio::time::sleep(grace).await;
        let started = {
            let s = self.state.lock().unwrap_or_else(|e| e.into_inner());
            s.starts
                .iter()
                .rev()
                .find(|(seq, f, _)| *seq > mark && Some(f) == s.main_frame.as_ref())
                .map(|(_, f, n)| (f.clone(), n.clone()))
        };
        let Some((frame, navigation)) = started else {
            return;
        };
        let outcome = self
            .wait_for("navigation commit", timeout, |s| {
                if let Some((seq, _, _)) = s
                    .commits
                    .iter()
                    .find(|(seq, f, n)| *seq > mark && f == &frame && n == &navigation)
                {
                    return Some(Some(*seq));
                }
                // Given up on (a download, a refused address): the old document stays.
                s.aborts
                    .iter()
                    .any(|(_, f, n, _)| f == &frame && n == &navigation)
                    .then_some(None)
            })
            .await;
        if let Ok(Some(commit)) = outcome {
            let _ = self
                .wait_for("load event", timeout, |s| {
                    s.lifecycle
                        .iter()
                        .any(|(seq, f, n)| *seq > commit && f == &frame && n == "load")
                        .then_some(())
                })
                .await;
        }
    }

    /// Navigates the main frame and waits for the `load` event of that navigation.
    pub async fn goto(&self, url: &str, timeout: Duration) -> Result<String> {
        let frame = self
            .wait_for("main frame", PAGE_READY_TIMEOUT, |s| s.main_frame.clone())
            .await
            .map_err(|e| match e {
                Error::Timeout(_) => {
                    let seen = self.state.lock().unwrap_or_else(|e| e.into_inner()).seq;
                    Error::Timeout(format!("main frame ({seen} page events seen)"))
                }
                other => other,
            })?;
        let started = self.state.lock().unwrap_or_else(|e| e.into_inner()).seq;
        let reply = self
            .call("Page.navigate", json!({"frameId": frame, "url": url}))
            .await?;
        let navigation = reply
            .get("navigationId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let Some(navigation) = navigation else {
            // Same-document navigation: nothing commits.
            return Ok(self.url());
        };
        let outcome = self
            .wait_for("navigation commit", timeout, |s| {
                if let Some((seq, _, _)) = s
                    .commits
                    .iter()
                    .find(|(seq, f, n)| *seq > started && f == &frame && n == &navigation)
                {
                    return Some(Ok(*seq));
                }
                s.aborts
                    .iter()
                    .find(|(_, f, n, _)| f == &frame && n == &navigation)
                    .map(|(_, _, _, e)| Err(e.clone()))
            })
            .await?;
        let commit = match outcome {
            Ok(seq) => seq,
            Err(e) => {
                return Err(Error::Protocol(format!(
                    "the navigation was not completed ({e})"
                )));
            }
        };
        self.wait_for("load event", timeout, |s| {
            s.lifecycle
                .iter()
                .any(|(seq, f, n)| *seq > commit && f == &frame && n == "load")
                .then_some(())
        })
        .await?;
        Ok(self.url())
    }

    pub(crate) async fn context(&self) -> Result<String> {
        self.wait_for("execution context", PAGE_READY_TIMEOUT, |s| {
            let frame = s.main_frame.as_ref()?;
            s.contexts
                .iter()
                .rev()
                .find(|(f, _)| f == frame)
                .map(|(_, c)| c.clone())
        })
        .await
    }

    /// Evaluates a JavaScript expression in the main frame and returns its JSON value.
    pub async fn evaluate(&self, expression: &str) -> Result<Value> {
        for attempt in 0..2 {
            let context = self.context().await?;
            let reply = self
                .call(
                    "Runtime.evaluate",
                    json!({
                        "executionContextId": context,
                        "expression": expression,
                        "returnByValue": true,
                    }),
                )
                .await;
            match reply {
                Ok(value) => {
                    if let Some(error) = value.pointer("/exceptionDetails/text") {
                        return Err(Error::Protocol(error.to_string()));
                    }
                    return Ok(value
                        .pointer("/result/value")
                        .cloned()
                        .unwrap_or(Value::Null));
                }
                Err(Error::Protocol(m)) if attempt == 0 && m.contains("context") => {
                    self.state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .contexts
                        .retain(|(_, c)| c != &context);
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Err(error) => return Err(error),
            }
        }
        Err(Error::Protocol("execution context kept changing".into()))
    }

    /// Resizes the viewport.
    pub async fn set_viewport(&self, width: u32, height: u32) -> Result<()> {
        self.call(
            "Page.setViewportSize",
            json!({"viewportSize": {"width": width, "height": height}}),
        )
        .await
        .map(drop)
    }

    /// Captures a PNG of the visible viewport (or the whole document with `full_page`).
    pub async fn screenshot(&self, full_page: bool) -> Result<Vec<u8>> {
        self.capture(full_page, None).await
    }

    /// Captures the viewport or the whole document as a JPEG of `jpeg_quality` (0-100), or as a PNG without one.
    pub async fn capture(&self, full_page: bool, jpeg_quality: Option<u8>) -> Result<Vec<u8>> {
        let dims = self
            .evaluate(
                "({w: Math.max(document.documentElement.scrollWidth, innerWidth), h: Math.max(document.documentElement.scrollHeight, innerHeight), iw: innerWidth, ih: innerHeight})",
            )
            .await?;
        let num = |k: &str| dims.get(k).and_then(Value::as_f64).unwrap_or(0.0);
        let (w, h) = if full_page {
            (num("w"), num("h"))
        } else {
            (num("iw"), num("ih"))
        };
        let mut params = json!({
            "mimeType": "image/png",
            "clip": {"x": 0, "y": 0, "width": w, "height": h},
        });
        if let Some(quality) = jpeg_quality {
            params["mimeType"] = json!("image/jpeg");
            params["quality"] = json!(quality);
        }
        let reply = self.call("Page.screenshot", params).await?;
        let data = reply
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Protocol("screenshot without data".into()))?;
        base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|e| Error::Protocol(e.to_string()))
    }

    /// Moves the pointer and clicks once with the left button.
    pub async fn click_at(&self, x: f64, y: f64) -> Result<()> {
        let at = |kind: &str, buttons: u32, count: u32| {
            json!({"type": kind, "button": 0, "x": x, "y": y, "modifiers": 0,
                   "clickCount": count, "buttons": buttons})
        };
        self.call("Page.dispatchMouseEvent", at("mousemove", 0, 0))
            .await?;
        self.call("Page.dispatchMouseEvent", at("mousedown", 1, 1))
            .await?;
        self.call("Page.dispatchMouseEvent", at("mouseup", 0, 1))
            .await?;
        Ok(())
    }

    /// Inserts text at the focused element without key events.
    pub async fn insert_text(&self, text: &str) -> Result<()> {
        self.call("Page.insertText", json!({"text": text}))
            .await
            .map(drop)
    }

    /// Closes this tab and waits until the browser reports it gone.
    pub async fn close(&self) -> Result<()> {
        self.call("Page.close", json!({"runBeforeUnload": false}))
            .await?;
        match self
            .wait_for("tab to close", Duration::from_secs(10), |s| {
                s.detached.then_some(())
            })
            .await
        {
            Ok(()) | Err(Error::Closed(_)) => Ok(()),
            Err(e) => Err(e),
        }
    }
}

fn str_field(params: &Value, key: &str) -> String {
    params
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

/// Commits and load events a tab keeps for the waits that look for them.
const MAX_COMMITS: usize = 64;
const MAX_LIFECYCLE: usize = 256;

/// Drops the oldest entry beyond `cap`, one of another frame first: every wait is for the main frame, and a page
/// with busy child frames must not push out what it waits for.
fn trim(list: &mut Vec<(u64, String, String)>, cap: usize, main: Option<&str>) {
    if list.len() > cap {
        let other = list.iter().position(|(_, f, _)| Some(f.as_str()) != main);
        list.remove(other.unwrap_or(0));
    }
}

fn apply(state: &Mutex<State>, event: &Event) -> Option<DialogInfo> {
    let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
    s.seq += 1;
    let seq = s.seq;
    let p = &event.params;
    let dialog = s.obs.apply(&event.method, p);
    match event.method.as_str() {
        "Page.frameAttached" => {
            if p.get("parentFrameId").and_then(Value::as_str).is_none() {
                s.main_frame = Some(str_field(p, "frameId"));
            }
        }
        "Page.navigationAborted" => {
            s.aborts.push((
                seq,
                str_field(p, "frameId"),
                str_field(p, "navigationId"),
                str_field(p, "errorText"),
            ));
            if s.aborts.len() > 64 {
                s.aborts.remove(0);
            }
        }
        "Page.navigationStarted" => {
            s.starts
                .push((seq, str_field(p, "frameId"), str_field(p, "navigationId")));
            if s.starts.len() > 64 {
                s.starts.remove(0);
            }
        }
        "Page.navigationCommitted" => {
            let frame = str_field(p, "frameId");
            if s.main_frame.is_none() {
                s.main_frame = Some(frame.clone());
            }
            if s.main_frame.as_deref() == Some(frame.as_str()) {
                s.url = str_field(p, "url");
            }
            let State {
                commits,
                main_frame,
                ..
            } = &mut *s;
            commits.push((seq, frame, str_field(p, "navigationId")));
            trim(commits, MAX_COMMITS, main_frame.as_deref());
        }
        "Page.sameDocumentNavigation" => {
            if s.main_frame.as_deref() == Some(str_field(p, "frameId").as_str()) {
                s.url = str_field(p, "url");
                s.same_doc_seq = seq;
            }
        }
        "Page.eventFired" => {
            let State {
                lifecycle,
                main_frame,
                ..
            } = &mut *s;
            lifecycle.push((seq, str_field(p, "frameId"), str_field(p, "name")));
            trim(lifecycle, MAX_LIFECYCLE, main_frame.as_deref());
        }
        "Runtime.executionContextCreated" => {
            let frame = p
                .pointer("/auxData/frameId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let id = str_field(p, "executionContextId");
            s.contexts.retain(|(_, c)| c != &id);
            s.contexts.push((frame, id));
        }
        "Runtime.executionContextDestroyed" => {
            let id = str_field(p, "executionContextId");
            s.contexts.retain(|(_, c)| c != &id);
        }
        "Runtime.executionContextsCleared" => s.contexts.clear(),
        _ => {}
    }
    dialog
}

/// Answers a dialog in the background (the page is blocked until someone does).
fn answer_dialog(conn: &std::sync::Weak<Connection>, session: &str, d: &DialogInfo, mode: u8) {
    let Some(conn) = conn.upgrade() else { return };
    let accept = match mode {
        1 => true,
        2 => false,
        _ => matches!(d.kind.as_str(), "alert" | "beforeunload"),
    };
    let (session, id) = (session.to_owned(), d.id.clone());
    tokio::spawn(async move {
        let _ = conn
            .call(
                Some(&session),
                "Page.handleDialog",
                json!({"dialogId": id, "accept": accept}),
                COMMAND_TIMEOUT,
            )
            .await;
    });
}

impl Page {
    /// Evaluates in the main frame and returns the protocol reply untouched (`result`, `exceptionDetails`).
    ///
    /// A context that was replaced by a navigation before the command arrived never ran the script, so that one failure
    /// is retried against the new context (a few times, for a page that is still settling).
    pub async fn evaluate_raw(&self, expression: &str, timeout: Duration) -> Result<Value> {
        let mut attempt = 0;
        loop {
            let context = self.context().await?;
            let reply = self
                .conn
                .call(
                    Some(&self.session_id),
                    "Runtime.evaluate",
                    json!({
                        "executionContextId": context,
                        "expression": expression,
                        "returnByValue": true,
                    }),
                    timeout,
                )
                .await;
            match reply {
                Err(Error::Protocol(m)) if attempt < 3 && m.contains("execution context") => {
                    attempt += 1;
                    self.state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .contexts
                        .retain(|(_, c)| c != &context);
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                other => return other,
            }
        }
    }

    /// Dispatches one pointer event; `kind` is `mousemove`, `mousedown` or `mouseup`.
    pub async fn mouse_event(&self, kind: &str, x: f64, y: f64) -> Result<()> {
        let (buttons, count) = match kind {
            "mousedown" => (1, 1),
            "mouseup" => (0, 1),
            _ => (0, 0),
        };
        self.call(
            "Page.dispatchMouseEvent",
            json!({"type": kind, "button": 0, "x": x, "y": y, "modifiers": 0,
                   "clickCount": count, "buttons": buttons}),
        )
        .await
        .map(drop)
    }

    /// Dispatches one key event; `kind` is `keydown` or `keyup`.
    pub async fn key_event(
        &self,
        kind: &str,
        key: &str,
        code: &str,
        key_code: u32,
        text: Option<&str>,
    ) -> Result<()> {
        let mut params = json!({"type": kind, "key": key, "code": code, "keyCode": key_code,
                                "location": 0, "repeat": false});
        if let Some(text) = text {
            params["text"] = Value::String(text.to_owned());
        }
        self.call("Page.dispatchKeyEvent", params).await.map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, WriteHalf};
    use tokio::task::JoinHandle;

    const LIMIT: Duration = Duration::from_secs(10);

    async fn send(out: &mut WriteHalf<DuplexStream>, message: &Value) {
        let mut bytes = serde_json::to_vec(message).unwrap();
        bytes.push(0);
        out.write_all(&bytes).await.unwrap();
    }

    /// A tab of a browser end that reports `events` once it got a command, then answers it.
    fn page(events: Vec<(&'static str, Value)>) -> (Page, JoinHandle<()>) {
        let (ours, theirs) = tokio::io::duplex(1 << 20);
        let (r, w) = tokio::io::split(ours);
        let conn = Arc::new(Connection::new(w, r));
        let subscribed = conn.subscribe();
        let page = Page::attach(conn, "s1".into(), subscribed);
        page.state.lock().unwrap().main_frame = Some("main".into());
        let engine = tokio::spawn(async move {
            let (r, mut w) = tokio::io::split(theirs);
            let mut r = BufReader::new(r);
            let mut line = Vec::new();
            while r.read_until(0, &mut line).await.is_ok_and(|n| n > 0) {
                line.pop();
                let m: Value = serde_json::from_slice(&line).unwrap();
                line.clear();
                for (method, params) in &events {
                    let event = json!({"sessionId": "s1", "method": method, "params": params});
                    send(&mut w, &event).await;
                }
                send(&mut w, &json!({"id": m["id"], "result": {}})).await;
            }
        });
        (page, engine)
    }

    fn navigation(frame: &str, id: &str) -> Value {
        json!({"frameId": frame, "navigationId": id, "errorText": "NS_BINDING_ABORTED", "url": "u"})
    }

    #[tokio::test]
    async fn a_reload_that_is_given_up_says_why_instead_of_waiting() {
        let (page, _engine) = page(vec![
            ("Page.navigationStarted", navigation("main", "n2")),
            ("Page.navigationAborted", navigation("main", "n2")),
        ]);
        let error = tokio::time::timeout(LIMIT, page.reload(Duration::from_secs(60)))
            .await
            .expect("the abort was not seen")
            .unwrap_err();
        assert!(error.to_string().contains("NS_BINDING_ABORTED"), "{error}");
    }

    #[tokio::test]
    async fn the_older_load_a_reload_cancels_does_not_fail_it() {
        let (page, _engine) = page(vec![
            ("Page.navigationStarted", navigation("main", "n2")),
            ("Page.navigationAborted", navigation("main", "n1")),
            ("Page.navigationCommitted", navigation("main", "n2")),
            (
                "Page.eventFired",
                json!({"frameId": "main", "name": "load"}),
            ),
        ]);
        tokio::time::timeout(LIMIT, page.reload(Duration::from_secs(60)))
            .await
            .expect("the commit was not seen")
            .unwrap();
    }

    #[test]
    fn child_frames_neither_grow_the_history_nor_push_out_the_main_frame() {
        let state = Mutex::new(State::default());
        let report = |method: &str, frame: &str| {
            apply(
                &state,
                &Event {
                    session_id: "s1".into(),
                    method: method.into(),
                    params: Arc::new(json!({"frameId": frame, "name": "load"})),
                },
            );
        };
        report("Page.navigationCommitted", "main");
        report("Page.eventFired", "main");
        for i in 0..10_000 {
            let frame = format!("child{i}");
            report("Page.navigationCommitted", &frame);
            report("Page.eventFired", &frame);
        }
        {
            let s = state.lock().unwrap();
            assert_eq!(s.commits.len(), MAX_COMMITS);
            assert_eq!(s.lifecycle.len(), MAX_LIFECYCLE);
            assert_eq!(s.commits[0].1, "main");
            assert_eq!(s.lifecycle[0].1, "main");
        }
        // The main frame alone is bounded too, and keeps its newest.
        for _ in 0..10_000 {
            report("Page.navigationCommitted", "main");
        }
        let s = state.lock().unwrap();
        assert_eq!(s.commits.len(), MAX_COMMITS);
        assert_eq!(s.commits.last().unwrap().0, s.seq);
    }
}
