//! One browser tab: navigation state tracked from events, plus the page commands.

use crate::conn::{Connection, Event};
use crate::error::{Error, Result};
use base64::Engine as _;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

/// Default time one protocol command may take.
pub const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Default)]
struct State {
    main_frame: Option<String>,
    url: String,
    /// `(frame id, execution context id)` of default contexts.
    contexts: Vec<(String, String)>,
    commits: Vec<(u64, String, String)>,
    lifecycle: Vec<(u64, String, String)>,
    seq: u64,
    detached: bool,
}

/// A page (tab) of one browser.
pub struct Page {
    conn: Arc<Connection>,
    session_id: String,
    target_id: String,
    state: Arc<Mutex<State>>,
    changed: Arc<Notify>,
}

impl Page {
    pub(crate) fn attach(conn: Arc<Connection>, session_id: String, target_id: String) -> Self {
        let state = Arc::new(Mutex::new(State::default()));
        let changed = Arc::new(Notify::new());
        let mut events = conn.subscribe();
        let (s, st, ch) = (session_id.clone(), state.clone(), changed.clone());
        tokio::spawn(async move {
            loop {
                match events.recv().await {
                    Ok(event) if event.session_id == s => {
                        apply(&st, &event);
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
            target_id,
            state,
            changed,
        }
    }

    /// Juggler target id of this tab.
    pub fn target_id(&self) -> &str {
        &self.target_id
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

    async fn wait_for<T>(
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

    /// Navigates the main frame and waits for the `load` event of that navigation.
    pub async fn goto(&self, url: &str, timeout: Duration) -> Result<String> {
        let frame = self
            .wait_for("main frame", Duration::from_secs(10), |s| {
                s.main_frame.clone()
            })
            .await?;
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
        let commit = self
            .wait_for("navigation commit", timeout, |s| {
                s.commits
                    .iter()
                    .find(|(seq, f, n)| *seq > started && f == &frame && n == &navigation)
                    .map(|(seq, _, _)| *seq)
            })
            .await?;
        self.wait_for("load event", timeout, |s| {
            s.lifecycle
                .iter()
                .any(|(seq, f, n)| *seq > commit && f == &frame && n == "load")
                .then_some(())
        })
        .await?;
        Ok(self.url())
    }

    async fn context(&self) -> Result<String> {
        self.wait_for("execution context", Duration::from_secs(10), |s| {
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
        let reply = self
            .call(
                "Page.screenshot",
                json!({
                    "mimeType": "image/png",
                    "clip": {"x": 0, "y": 0, "width": w, "height": h},
                }),
            )
            .await?;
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

    /// Closes this tab.
    pub async fn close(&self) -> Result<()> {
        self.conn
            .call(
                None,
                "Browser.removeTarget",
                json!({"targetId": self.target_id}),
                COMMAND_TIMEOUT,
            )
            .await
            .map(drop)
    }
}

fn str_field(params: &Value, key: &str) -> String {
    params
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn apply(state: &Mutex<State>, event: &Event) {
    let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
    s.seq += 1;
    let seq = s.seq;
    let p = &event.params;
    match event.method.as_str() {
        "Page.frameAttached" => {
            if p.get("parentFrameId").and_then(Value::as_str).is_none() {
                s.main_frame = Some(str_field(p, "frameId"));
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
            s.commits.push((seq, frame, str_field(p, "navigationId")));
        }
        "Page.sameDocumentNavigation" => {
            if s.main_frame.as_deref() == Some(str_field(p, "frameId").as_str()) {
                s.url = str_field(p, "url");
            }
        }
        "Page.eventFired" => {
            s.lifecycle
                .push((seq, str_field(p, "frameId"), str_field(p, "name")));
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
}

impl Page {
    /// Evaluates in the main frame and returns the protocol reply untouched (`result`, `exceptionDetails`).
    pub async fn evaluate_raw(&self, expression: &str, timeout: Duration) -> Result<Value> {
        let context = self.context().await?;
        self.conn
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
            .await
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
