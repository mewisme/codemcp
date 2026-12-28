//! Page commands beyond navigation and plain evaluation: history, wheel, keys, files, scripts, accessibility, the
//! main-world escape hatch and the rings of what the tab observed.

use crate::error::{Error, Result};
use crate::keys::Key;
use crate::observe::Observed;
use crate::page::Page;
use serde_json::{Value, json};
use std::time::Duration;

/// Prefix that sends an expression to the page's own JavaScript world instead of the isolated one Camoufox evaluates
/// in by default. It works only when the browser runs with `allowMainWorld` (see [`crate::config`]).
pub const MAIN_WORLD_PREFIX: &str = "mw:";

/// The bit of a button (`0` left, `1` middle, `2` right) in `MouseEvent.buttons`.
#[must_use]
pub fn button_bit(button: u32) -> u32 {
    match button {
        0 => 1,
        1 => 4,
        _ => 2,
    }
}

impl Page {
    /// Reads the tab's observation rings.
    pub fn observed<T>(&self, f: impl FnOnce(&Observed) -> T) -> T {
        let s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        f(&s.obs)
    }

    /// Takes the file chooser the page opened, if one is waiting: `(execution context id, input element handle)`.
    pub fn take_file_chooser(&self) -> Option<(String, String)> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .obs
            .file_chooser
            .take()
    }

    /// Chooses what happens to dialogs: `None` answers them by kind (alert and `beforeunload` accepted, confirm and
    /// prompt dismissed), `Some(true)` accepts every dialog, `Some(false)` dismisses every dialog.
    pub fn set_dialog_policy(&self, accept: Option<bool>) {
        let v = match accept {
            None => 0,
            Some(true) => 1,
            Some(false) => 2,
        };
        self.dialog_mode
            .store(v, std::sync::atomic::Ordering::Relaxed);
    }

    /// Waits for what a navigation command started: a commit followed by the load event, or a same-document change.
    async fn settle_navigation(&self, started: u64, timeout: Duration) -> Result<()> {
        let frame = self
            .wait_for("main frame", Duration::from_secs(10), |s| {
                s.main_frame.clone()
            })
            .await?;
        let seen = self
            .wait_for("navigation", timeout, |s| {
                let commit = s
                    .commits
                    .iter()
                    .find(|(seq, f, _)| *seq > started && f == &frame)
                    .map(|(seq, _, _)| *seq);
                if let Some(commit) = commit {
                    return Some(Ok(Some(commit)));
                }
                if s.same_doc_seq > started {
                    return Some(Ok(None));
                }
                // Given up on (a download, a refused address). Only the navigation this command began counts: an
                // older load that it cancelled is reported aborted as well.
                let (_, _, ours) = s
                    .starts
                    .iter()
                    .find(|(seq, f, _)| *seq > started && f == &frame)?;
                s.aborts
                    .iter()
                    .find(|(_, f, n, _)| f == &frame && n == ours)
                    .map(|(_, _, _, e)| Err(e.clone()))
            })
            .await?
            .map_err(|e| Error::Protocol(format!("the navigation was not completed ({e})")))?;
        if let Some(commit) = seen {
            self.wait_for("load event", timeout, |s| {
                s.lifecycle
                    .iter()
                    .any(|(seq, f, n)| *seq > commit && f == &frame && n == "load")
                    .then_some(())
            })
            .await?;
        }
        Ok(())
    }

    fn seq(&self) -> u64 {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).seq
    }

    async fn history(&self, method: &str, timeout: Duration) -> Result<bool> {
        let frame = self
            .wait_for("main frame", Duration::from_secs(10), |s| {
                s.main_frame.clone()
            })
            .await?;
        let started = self.seq();
        let reply = self.call(method, json!({"frameId": frame})).await?;
        if reply.get("success").and_then(Value::as_bool) != Some(true) {
            return Ok(false);
        }
        self.settle_navigation(started, timeout).await?;
        Ok(true)
    }

    /// One step back in the session history. `false` when there is no earlier entry.
    pub async fn go_back(&self, timeout: Duration) -> Result<bool> {
        self.history("Page.goBack", timeout).await
    }

    /// One step forward in the session history. `false` when there is no later entry.
    pub async fn go_forward(&self, timeout: Duration) -> Result<bool> {
        self.history("Page.goForward", timeout).await
    }

    /// Reloads the page and waits for its load event.
    pub async fn reload(&self, timeout: Duration) -> Result<()> {
        let started = self.seq();
        self.call("Page.reload", json!({})).await?;
        self.settle_navigation(started, timeout).await
    }

    /// Wheel scroll at a viewport point.
    pub async fn wheel(&self, x: f64, y: f64, dx: f64, dy: f64) -> Result<()> {
        self.wheel_with(x, y, dx, dy, 0).await
    }

    /// [`Self::wheel`] with modifier keys down (`1` Alt, `2` Control, `4` Shift, `8` Meta).
    pub async fn wheel_with(&self, x: f64, y: f64, dx: f64, dy: f64, modifiers: u32) -> Result<()> {
        self.call(
            "Page.dispatchWheelEvent",
            json!({"x": x, "y": y, "deltaX": dx, "deltaY": dy, "deltaZ": 0, "modifiers": modifiers}),
        )
        .await
        .map(drop)
    }

    /// One pointer event with a chosen button (`0` left, `1` middle, `2` right). `held` is the mask of the buttons that
    /// were down before it ([`button_bit`]); a move reports exactly those.
    pub async fn mouse_button(
        &self,
        kind: &str,
        x: f64,
        y: f64,
        button: u32,
        held: u32,
    ) -> Result<()> {
        self.mouse_button_with(kind, x, y, button, held, 0).await
    }

    /// [`Self::mouse_button`] with modifier keys down (`1` Alt, `2` Control, `4` Shift, `8` Meta).
    pub async fn mouse_button_with(
        &self,
        kind: &str,
        x: f64,
        y: f64,
        button: u32,
        held: u32,
        modifiers: u32,
    ) -> Result<()> {
        let (button, buttons, count) = match kind {
            "mousedown" => (button, held | button_bit(button), 1),
            "mouseup" => (button, held & !button_bit(button), 1),
            _ => (0, held, 0),
        };
        self.call(
            "Page.dispatchMouseEvent",
            json!({"type": kind, "button": button, "x": x, "y": y, "modifiers": modifiers,
                   "clickCount": count, "buttons": buttons}),
        )
        .await
        .map(drop)
    }

    /// Presses and releases one key.
    pub async fn press_key(&self, key: &Key) -> Result<()> {
        let mut down = json!({"type": "keydown", "key": key.key, "keyCode": key.key_code, "location": 0,
                              "code": key.code, "repeat": false});
        if let Some(t) = &key.text {
            down["text"] = json!(t);
        }
        self.call("Page.dispatchKeyEvent", down).await?;
        self.call(
            "Page.dispatchKeyEvent",
            json!({"type": "keyup", "key": key.key, "keyCode": key.key_code, "location": 0,
                   "code": key.code, "repeat": false}),
        )
        .await
        .map(drop)
    }

    /// Replaces the scripts that run in the page before every later navigation of this tab. A script that starts with
    /// [`MAIN_WORLD_PREFIX`] runs in the page's own world (needs `allowMainWorld`).
    pub async fn set_init_scripts(&self, scripts: &[String]) -> Result<()> {
        let list: Vec<Value> = scripts.iter().map(|s| json!({"script": s})).collect();
        self.call("Page.setInitScripts", json!({"scripts": list}))
            .await
            .map(drop)
    }

    /// Brings the tab's window to the front.
    pub async fn bring_to_front(&self) -> Result<()> {
        self.call("Page.bringToFront", json!({})).await.map(drop)
    }

    /// The tab's accessibility tree as the browser reports it.
    pub async fn ax_tree(&self) -> Result<Value> {
        let reply = self.call("Accessibility.getFullAXTree", json!({})).await?;
        Ok(reply.get("tree").cloned().unwrap_or(Value::Null))
    }

    /// Evaluates in the main frame and returns a handle (`objectId`) to the resulting object, for commands that take
    /// an element (file input, content quads).
    pub async fn evaluate_handle(&self, expression: &str) -> Result<(String, String)> {
        let context = self.context().await?;
        let reply = self
            .call(
                "Runtime.evaluate",
                json!({"executionContextId": context, "expression": expression, "returnByValue": false}),
            )
            .await?;
        if let Some(t) = reply.pointer("/exceptionDetails/text") {
            return Err(Error::Protocol(t.to_string()));
        }
        let id = reply
            .pointer("/result/objectId")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Protocol("the expression did not produce an element".into()))?;
        Ok((context, id.to_owned()))
    }

    /// Attaches files to a file input element (a handle from [`Self::evaluate_handle`]); no dialog is shown.
    pub async fn set_file_input_files(&self, object_id: &str, files: &[String]) -> Result<()> {
        let frame = self
            .wait_for("main frame", Duration::from_secs(10), |s| {
                s.main_frame.clone()
            })
            .await?;
        self.call(
            "Page.setFileInputFiles",
            json!({"frameId": frame, "objectId": object_id, "files": files}),
        )
        .await
        .map(drop)
    }

    /// Releases a handle from [`Self::evaluate_handle`].
    pub async fn dispose_handle(&self, context: &str, object_id: &str) {
        let _ = self
            .call(
                "Runtime.disposeObject",
                json!({"executionContextId": context, "objectId": object_id}),
            )
            .await;
    }

    /// Evaluates `expression` in the page's own JavaScript world. Requires `allowMainWorld` in the browser's
    /// configuration; the expression must produce a JSON-serializable value (it is serialized in the page).
    pub async fn evaluate_main_world(&self, expression: &str, timeout: Duration) -> Result<Value> {
        let context = self.context().await?;
        let wrapped =
            format!("{MAIN_WORLD_PREFIX}JSON.stringify((() => {{ return ({expression}\n); }})())");
        let reply = self
            .conn
            .call(
                Some(&self.session_id),
                "Runtime.callFunction",
                json!({
                    "executionContextId": context,
                    "functionDeclaration": "(utilityScript, ...args) => utilityScript.evaluate(...args)",
                    "returnByValue": true,
                    "args": [{"value": null}, {"value": false}, {"value": true}, {"value": wrapped}, {"value": 0}],
                }),
                timeout,
            )
            .await?;
        if let Some(e) = reply.get("exceptionDetails") {
            let text = e
                .get("text")
                .or_else(|| e.pointer("/value"))
                .map(|t| t.as_str().map_or_else(|| t.to_string(), str::to_owned))
                .unwrap_or_default();
            return Err(Error::Protocol(text));
        }
        let raw = reply
            .pointer("/result/value")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Protocol("main-world evaluation returned nothing".into()))?;
        if raw == "undefined" {
            return Ok(Value::Null);
        }
        serde_json::from_str(raw).map_err(|e| Error::Protocol(e.to_string()))
    }

    /// Body of a finished network request as base64 (`None` when the browser no longer holds it).
    pub async fn response_body(&self, request_id: &str) -> Result<Option<String>> {
        let reply = self
            .call("Network.getResponseBody", json!({"requestId": request_id}))
            .await?;
        if reply.get("evicted").and_then(Value::as_bool) == Some(true) {
            return Ok(None);
        }
        Ok(reply
            .get("base64body")
            .and_then(Value::as_str)
            .map(str::to_owned))
    }

    /// Emulates print or screen media and colour preferences for this tab.
    pub async fn set_emulated_media(&self, params: Value) -> Result<()> {
        self.call("Page.setEmulatedMedia", params).await.map(drop)
    }

    /// Zooms the page (`1.0` is 100 %).
    pub async fn set_zoom(&self, zoom: f64) -> Result<()> {
        self.call("Page.setZoom", json!({"zoom": zoom}))
            .await
            .map(drop)
    }

    /// Answers a dialog that is open.
    pub async fn handle_dialog(
        &self,
        dialog_id: &str,
        accept: bool,
        prompt: Option<&str>,
    ) -> Result<()> {
        let mut p = json!({"dialogId": dialog_id, "accept": accept});
        if let Some(t) = prompt {
            p["promptText"] = json!(t);
        }
        self.call("Page.handleDialog", p).await.map(drop)
    }

    /// Turns file-chooser interception on or off: with it on, a page that opens a chooser reports it instead of
    /// showing the native dialog.
    pub async fn intercept_file_chooser(&self, enabled: bool) -> Result<()> {
        self.call(
            "Page.setInterceptFileChooserDialog",
            json!({"enabled": enabled}),
        )
        .await
        .map(drop)
    }

    /// Waits until no network request is in flight and none started for `quiet`, or until `timeout`. Returns whether
    /// the network went quiet.
    pub async fn wait_network_idle(&self, quiet: Duration, timeout: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let (inflight, since) =
                self.observed(|o| (o.inflight(), o.quiet_for().unwrap_or(Duration::MAX)));
            if inflight == 0 && since >= quiet {
                return true;
            }
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}
