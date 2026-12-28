//! Window-only live view of a browser session (`viewer.*`).
//!
//! The editor window that signed in may watch a headless Camoufox session as a stream of JPEG frames and, while it holds
//! exclusive control, send pointer and keyboard input. These methods exist only on the authenticated window connection
//! (`Hub::handle`): no MCP caller can name them. A stream belongs to the window that opened it; any other window gets
//! "unknown stream". Frames are pushed to that window alone, one at a time: the next frame is captured only after the
//! window acknowledged the last one and a minimum interval and a byte budget allow it, so a slow window slows the capture
//! instead of queueing frames. Frames can show secrets: they are never logged, traced or audited. The audit trail gets
//! the session id of an open, a control change and a close, nothing else. Input events are not recorded at all (a key
//! event can be a password character).

use crate::hub::Hub;
use codemcp_browser::{BrowserError, ScreencastOptions, ViewerInput, ViewerStream};
use codemcp_protocol::{Envelope, ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;

/// Streams one window may have at once.
pub(crate) const MAX_PER_WINDOW: usize = 2;
/// Streams the gateway serves at once.
pub(crate) const MAX_STREAMS: usize = 4;
/// Frames per second a stream may be asked for at most; the default when not given.
pub(crate) const MAX_FPS: u32 = 15;
const DEFAULT_FPS: u32 = 8;
/// Widest and tallest frame, and the defaults.
pub(crate) const MAX_WIDTH: u32 = 1280;
pub(crate) const MAX_HEIGHT: u32 = 800;
const DEFAULT_WIDTH: u32 = 960;
const DEFAULT_HEIGHT: u32 = 600;
/// JPEG quality range and default.
const MIN_QUALITY: u32 = 30;
const MAX_QUALITY: u32 = 80;
const DEFAULT_QUALITY: u32 = 60;
/// Bytes of picture one stream may send per second, on average.
pub(crate) const BYTES_PER_SECOND: usize = 3 * 1024 * 1024;
/// Largest picture (base64) one event may carry: the IPC frame limit is 1 MiB, with room for the envelope.
pub(crate) const MAX_FRAME_DATA: usize = 900 * 1024;
/// How long a window may hold a frame unacknowledged before the stream is closed.
pub(crate) const ACK_TIMEOUT: Duration = Duration::from_secs(20);
/// Input events waiting for the page. Beyond this a pointer move is dropped and any other event waits for room.
const INPUT_QUEUE: usize = 64;

/// What the stream task is waiting for.
enum Phase {
    /// The browser has not sent the next frame yet.
    Frame,
    /// A frame went out; waiting for the window's acknowledgement of this sequence.
    Ack {
        seq: u64,
        since: Instant,
        bytes: usize,
    },
    /// Acknowledged; the next frame is allowed at this time.
    Paced(Instant),
}

/// What keeps its order: input, and the start and end of control.
enum Cmd {
    Control(bool, oneshot::Sender<Result<(), BrowserError>>),
    Input(ViewerInput),
}

/// The window's end of a stream. An acknowledgement and the end have ways of their own, so input that waits for a busy page
/// can neither lose nor delay them.
struct Outbox {
    tx: mpsc::Sender<Cmd>,
    /// The sequence of the last acknowledged frame.
    ack: watch::Sender<u64>,
    /// Why the stream has to end, once it has to.
    end: watch::Sender<Option<&'static str>>,
}

/// The stream task's end.
struct Inbox {
    rx: mpsc::Receiver<Cmd>,
    ack: watch::Receiver<u64>,
    end: watch::Receiver<Option<&'static str>>,
}

fn lines() -> (Outbox, Inbox) {
    let (tx, rx) = mpsc::channel(INPUT_QUEUE);
    let (ack, acked) = watch::channel(0);
    let (end, ended) = watch::channel(None);
    (
        Outbox { tx, ack, end },
        Inbox {
            rx,
            ack: acked,
            end: ended,
        },
    )
}

impl Outbox {
    /// Asks the stream to end; the first reason stays.
    fn close(&self, reason: &'static str) {
        self.end.send_if_modified(|r| {
            let first = r.is_none();
            r.get_or_insert(reason);
            first
        });
    }
}

struct Entry {
    window: String,
    session: String,
    workspace: String,
    out: Outbox,
}

/// The live streams of this gateway.
#[derive(Default)]
pub struct Viewers {
    map: Mutex<HashMap<String, Entry>>,
    next: AtomicU64,
}

impl Viewers {
    fn map(&self) -> std::sync::MutexGuard<'_, HashMap<String, Entry>> {
        self.map.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Number of live streams (diagnostics and tests).
    #[must_use]
    pub fn len(&self) -> usize {
        self.map().len()
    }

    /// Whether no stream is live.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.map().is_empty()
    }

    /// Live views of one session.
    pub(crate) fn count_for(&self, session: &str) -> usize {
        self.map().values().filter(|e| e.session == session).count()
    }

    /// Runs `f` on the stream when it belongs to `window`.
    fn with<T>(
        &self,
        window: &str,
        stream: &str,
        f: impl FnOnce(&Outbox) -> T,
    ) -> Result<T, ProtocolError> {
        self.map()
            .get(stream)
            .filter(|e| e.window == window)
            .map(|e| f(&e.out))
            .ok_or_else(|| bad("unknown stream"))
    }

    /// Asks every stream matching `which` to end with `reason`.
    fn end_where(&self, reason: &'static str, which: impl Fn(&Entry) -> bool) {
        for e in self.map().values().filter(|e| which(e)) {
            e.out.close(reason);
        }
    }
}

fn bad(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

fn num(p: &Value, key: &str) -> Result<Option<u32>, ProtocolError> {
    match p.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .map(Some)
            .ok_or_else(|| bad(&format!("{key} must be a whole number"))),
    }
}

fn browser_err(e: &BrowserError) -> ProtocolError {
    let code = match e {
        BrowserError::Capacity(_) => ErrorCode::RateLimited,
        // Of the calls a window makes here, only taking a control that another viewer holds is denied.
        BrowserError::Denied(_) => ErrorCode::Conflict,
        BrowserError::Unavailable(_) => ErrorCode::UnsupportedCapability,
        _ => ErrorCode::InvalidRequest,
    };
    ProtocolError::new(code, e.to_string())
}

/// One input event as sent by the page: validated field by field, never forwarded as it came.
fn parse_input(v: &Value) -> Result<ViewerInput, ProtocolError> {
    let f = |k: &str| -> Result<f64, ProtocolError> {
        v.get(k)
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite())
            .ok_or_else(|| bad(&format!("{k} must be a number")))
    };
    let small = |k: &str, max: u32| -> Result<u32, ProtocolError> {
        num(v, k).and_then(|n| match n.unwrap_or(0) {
            n if n <= max => Ok(n),
            _ => Err(bad(&format!("{k} is out of range"))),
        })
    };
    // Alt, Control, Shift and Meta, one bit each.
    let modifiers = || small("modifiers", 15);
    let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    match v.get("type").and_then(Value::as_str).unwrap_or("") {
        "move" => Ok(ViewerInput::Move {
            x: f("x")?,
            y: f("y")?,
            modifiers: modifiers()?,
        }),
        "down" => Ok(ViewerInput::Down {
            x: f("x")?,
            y: f("y")?,
            button: small("button", 2)?,
            modifiers: modifiers()?,
        }),
        "up" => Ok(ViewerInput::Up {
            x: f("x")?,
            y: f("y")?,
            button: small("button", 2)?,
            modifiers: modifiers()?,
        }),
        "wheel" => Ok(ViewerInput::Wheel {
            x: f("x")?,
            y: f("y")?,
            dx: f("dx")?,
            dy: f("dy")?,
            modifiers: modifiers()?,
        }),
        "key" => Ok(ViewerInput::Key {
            down: v.get("down").and_then(Value::as_bool).unwrap_or(true),
            key: s("key"),
            code: s("code"),
            key_code: v
                .get("keyCode")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok())
                .unwrap_or(0),
            text: v.get("text").and_then(Value::as_str).map(str::to_owned),
        }),
        "text" => Ok(ViewerInput::Text(s("text"))),
        _ => Err(bad("unknown input type")),
    }
}

impl Hub {
    fn viewer_event(&self, window: &str, method: &str, payload: &Value) -> bool {
        Envelope::event("e0", method, payload.clone())
            .encode()
            .is_ok_and(|line| self.send_to_window(window, line))
    }

    /// The window may watch a session of its own workspace, or one that belongs to no workspace.
    fn viewer_allowed(&self, window: &str, session_workspace: &str) -> bool {
        session_workspace.is_empty()
            || self.window_workspace(window).as_deref() == Some(session_workspace)
    }

    /// Ends the streams of `window` whose session belongs to another workspace than the window now has.
    pub(crate) fn viewer_recheck(&self, window: &str) {
        let now = self.window_workspace(window);
        self.viewers.end_where("workspace_changed", |e| {
            e.window == window && !e.workspace.is_empty() && now.as_deref() != Some(&e.workspace)
        });
    }

    /// Ends every stream of a window whose connection is gone.
    pub(crate) fn viewer_forget(&self, window: &str) {
        self.viewers
            .end_where("window_closed", |e| e.window == window);
    }

    /// `viewer.*`.
    pub(crate) async fn viewer_call(
        self: &Arc<Self>,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let session_id = p.get("sessionId").and_then(Value::as_str).unwrap_or("");
        let stream_id = p.get("streamId").and_then(Value::as_str).unwrap_or("");
        match method {
            "viewer.info" => {
                let s = self.viewer_session(window, session_id)?;
                Ok(json!({
                    "sessionId": s.id, "backend": "camoufox",
                    "mode": match s.headless { Some(true) => "headless", Some(false) => "headed", None => "unsupported" },
                    "activeTabId": s.tab_id, "tabIds": s.tab_ids, "status": s.status,
                    "profileKind": s.profile_kind.map(|k| k.as_str()),
                    "limits": {"maxFps": MAX_FPS, "maxWidth": MAX_WIDTH, "maxHeight": MAX_HEIGHT},
                }))
            }
            "viewer.focus" => {
                self.viewer_session(window, session_id)?;
                self.browser
                    .viewer_focus(session_id, p.get("tabId").and_then(Value::as_str))
                    .await
                    .map_err(|e| browser_err(&e))?;
                Ok(json!({}))
            }
            "viewer.open" => self.viewer_open(window, session_id, p).await,
            "viewer.ack" => {
                let seq = p
                    .get("seq")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| bad("seq is required"))?;
                self.viewers
                    .with(window, stream_id, |o| o.ack.send_replace(seq))?;
                Ok(json!({}))
            }
            "viewer.control" => {
                let on = p
                    .get("on")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| bad("on is required"))?;
                let tx = self.viewers.with(window, stream_id, |o| o.tx.clone())?;
                let (reply, rx) = oneshot::channel();
                tx.send(Cmd::Control(on, reply))
                    .await
                    .map_err(|_| bad("unknown stream"))?;
                let out = rx.await.map_err(|_| bad("unknown stream"))?;
                let session = self.viewers.map().get(stream_id).map(|e| e.session.clone());
                if let Some(s) = session {
                    self.audit_owner(
                        if on {
                            "viewer.control"
                        } else {
                            "viewer.release"
                        },
                        window,
                        &s,
                        if out.is_ok() { "ok" } else { "error" },
                    );
                }
                out.map_err(|e| browser_err(&e))?;
                Ok(json!({"controlling": on}))
            }
            "viewer.input" => {
                let ev = parse_input(p.get("input").ok_or_else(|| bad("input is required"))?)?;
                let tx = self.viewers.with(window, stream_id, |o| o.tx.clone())?;
                // A later move makes up for a dropped one; a lost click or key release would not be made up for.
                let dropped = if matches!(ev, ViewerInput::Move { .. }) {
                    tx.try_send(Cmd::Input(ev)).is_err()
                } else {
                    tx.send(Cmd::Input(ev))
                        .await
                        .map_err(|_| bad("unknown stream"))?;
                    false
                };
                Ok(json!({"dropped": dropped}))
            }
            "viewer.close" => {
                self.viewers
                    .with(window, stream_id, |o| o.close("closed"))?;
                Ok(json!({}))
            }
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }

    fn viewer_session(
        &self,
        window: &str,
        session_id: &str,
    ) -> Result<codemcp_browser::SessionSummary, ProtocolError> {
        let s = self
            .browser
            .session_summary(session_id)
            .ok_or_else(|| bad("no such browser session"))?;
        if !self.viewer_allowed(window, &s.workspace) {
            return Err(ProtocolError::new(
                ErrorCode::InvalidRequest,
                "that session belongs to another workspace",
            ));
        }
        Ok(s)
    }

    async fn viewer_open(
        self: &Arc<Self>,
        window: &str,
        session_id: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let s = self.viewer_session(window, session_id)?;
        let fps = num(p, "fps")?.unwrap_or(DEFAULT_FPS).clamp(1, MAX_FPS);
        let width = num(p, "width")?
            .unwrap_or(DEFAULT_WIDTH)
            .clamp(160, MAX_WIDTH);
        let height = num(p, "height")?
            .unwrap_or(DEFAULT_HEIGHT)
            .clamp(120, MAX_HEIGHT);
        let quality = num(p, "quality")?
            .unwrap_or(DEFAULT_QUALITY)
            .clamp(MIN_QUALITY, MAX_QUALITY);
        let stream = format!(
            "vw-{}",
            self.viewers.next.fetch_add(1, Ordering::Relaxed) + 1
        );
        let (out, inbox) = lines();
        {
            // Admitted under the lock, so two quick opens cannot both pass the limits.
            let mut map = self.viewers.map();
            if map.len() >= MAX_STREAMS {
                return Err(ProtocolError::new(
                    ErrorCode::RateLimited,
                    "too many live views are open",
                ));
            }
            if map.values().filter(|e| e.window == window).count() >= MAX_PER_WINDOW {
                return Err(ProtocolError::new(
                    ErrorCode::RateLimited,
                    "this window already has the most live views it may have",
                ));
            }
            map.insert(
                stream.clone(),
                Entry {
                    window: window.to_owned(),
                    session: s.id.clone(),
                    workspace: s.workspace.clone(),
                    out,
                },
            );
        }
        let opened = self
            .browser
            .viewer_open(
                &s.id,
                p.get("tabId").and_then(Value::as_str),
                &stream,
                ScreencastOptions {
                    width,
                    height,
                    quality: u8::try_from(quality).unwrap_or(60),
                },
            )
            .await;
        let view = match opened {
            Ok(v) => v,
            Err(e) => {
                self.viewers.map().remove(&stream);
                self.audit_owner("viewer.open", window, &s.id, "error");
                return Err(browser_err(&e));
            }
        };
        self.audit_owner("viewer.open", window, &s.id, "ok");
        let hub = Arc::clone(self);
        let (w, st, sess) = (window.to_owned(), stream.clone(), s.id.clone());
        let tab = view.tab_id().to_owned();
        tokio::spawn(async move {
            let reason = run_stream(&hub, &w, &st, view, inbox, fps).await;
            hub.viewers.map().remove(&st);
            hub.viewer_event(
                &w,
                "viewer.ended",
                &json!({"streamId": st, "reason": reason}),
            );
            hub.audit_owner("viewer.close", &w, &sess, "ok");
        });
        Ok(json!({
            "streamId": stream, "sessionId": s.id, "tabId": tab,
            "fps": fps, "width": width, "height": height, "quality": quality,
        }))
    }
}

/// Resolves once the session is closing.
async fn closed(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|c| *c).await;
}

/// Resolves with the reason once the stream has to end.
async fn ended(rx: &mut watch::Receiver<Option<&'static str>>) -> &'static str {
    rx.wait_for(Option::is_some)
        .await
        .ok()
        .and_then(|r| *r)
        .unwrap_or("closed")
}

/// Replaces a pointer move by the newest of the moves that wait right behind it, so a page that was busy is not walked
/// through every old position. Also returns the command that ended the run of moves, which is next.
fn newest_move(mut ev: ViewerInput, rx: &mut mpsc::Receiver<Cmd>) -> (ViewerInput, Option<Cmd>) {
    while matches!(ev, ViewerInput::Move { .. }) {
        match rx.try_recv() {
            Ok(Cmd::Input(m @ ViewerInput::Move { .. })) => ev = m,
            Ok(other) => return (ev, Some(other)),
            Err(_) => break,
        }
    }
    (ev, None)
}

/// Pumps frames to the window until the stream ends; returns why it ended.
async fn run_stream(
    hub: &Arc<Hub>,
    window: &str,
    stream: &str,
    mut view: ViewerStream,
    mut inbox: Inbox,
    fps: u32,
) -> &'static str {
    let min_interval = Duration::from_millis(1000 / u64::from(fps));
    let mut closing = view.closing();
    let gone = view.tab_gone();
    tokio::pin!(gone);
    let mut phase = Phase::Frame;
    let mut seq = 0u64;
    let mut next: Option<Cmd> = None;
    let reason = loop {
        // What the stream is waiting for besides commands: a frame, an acknowledgement, or the pacing deadline.
        let deadline = match &phase {
            Phase::Frame => None,
            Phase::Ack { since, .. } => Some(*since + ACK_TIMEOUT),
            Phase::Paced(t) => Some(*t),
        };
        tokio::select! {
            biased;
            reason = ended(&mut inbox.end) => break reason,
            () = closed(&mut closing) => break "session_closed",
            () = &mut gone => break "tab_closed",
            Ok(()) = inbox.ack.changed() => {
                let acked = *inbox.ack.borrow_and_update();
                if let Phase::Ack { seq: s, since, bytes } = phase
                    && acked == s
                {
                    let by_bytes = Duration::from_micros(
                        u64::try_from(bytes).unwrap_or(u64::MAX).saturating_mul(1_000_000)
                            / u64::try_from(BYTES_PER_SECOND).unwrap_or(1),
                    );
                    phase = Phase::Paced(since + min_interval.max(by_bytes));
                }
            }
            cmd = async { match next.take() { Some(c) => Some(c), None => inbox.rx.recv().await } } => match cmd {
                None => break "closed",
                Some(Cmd::Control(on, reply)) => {
                    let out = if on {
                        view.take_control()
                    } else {
                        view.release_control().await;
                        Ok(())
                    };
                    let ok = out.is_ok();
                    let _ = reply.send(out);
                    if ok {
                        hub.viewer_event(window, "viewer.state", &json!({"streamId": stream, "controlling": on}));
                    }
                }
                Some(Cmd::Input(ev)) => {
                    let (ev, after) = newest_move(ev, &mut inbox.rx);
                    next = after;
                    // The page may take long to answer: the end of the stream does not wait for it.
                    let out = tokio::select! {
                        biased;
                        reason = ended(&mut inbox.end) => break reason,
                        out = view.input(ev) => out,
                    };
                    if let Err(e) = out {
                        // The reason is a fixed sentence; no page data is in it.
                        hub.viewer_event(window, "viewer.state", &json!({
                            "streamId": stream, "controlling": view.controlling(), "notice": e.kind(),
                        }));
                    }
                }
            },
            frame = view.next_frame(), if matches!(phase, Phase::Frame) => {
                let Some(f) = frame else {
                    break if *closing.borrow() { "session_closed" } else { "tab_closed" };
                };
                if f.data.len() > MAX_FRAME_DATA {
                    // Too large for one event: skipped, but the browser is told it may capture the next one.
                    hub.viewer_event(window, "viewer.state", &json!({
                        "streamId": stream, "controlling": view.controlling(), "notice": "frame_too_large",
                    }));
                    phase = Phase::Paced(Instant::now() + min_interval);
                    continue;
                }
                seq += 1;
                let bytes = f.data.len();
                let sent = hub.viewer_event(window, "viewer.frame", &json!({
                    "streamId": stream, "seq": seq, "width": f.width, "height": f.height,
                    "timestampMs": f.timestamp_ms, "data": &*f.data,
                }));
                if !sent { break "window_closed"; }
                phase = Phase::Ack { seq, since: Instant::now(), bytes };
            }
            () = async { match deadline { Some(t) => tokio::time::sleep_until(t).await, None => std::future::pending().await } } => {
                match phase {
                    Phase::Paced(_) => { view.ack().await; phase = Phase::Frame; }
                    Phase::Ack { .. } => break "stalled",
                    Phase::Frame => {}
                }
            }
        }
    };
    view.stop().await;
    reason
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(x: f64) -> Cmd {
        Cmd::Input(ViewerInput::Move {
            x,
            y: 0.0,
            modifiers: 0,
        })
    }

    #[test]
    fn a_full_input_queue_loses_neither_an_acknowledgement_nor_the_end() {
        let viewers = Viewers::default();
        let (out, mut inbox) = lines();
        viewers.map().insert(
            "vw-1".into(),
            Entry {
                window: "w".into(),
                session: "s".into(),
                workspace: "/a".into(),
                out,
            },
        );
        let tx = viewers.with("w", "vw-1", |o| o.tx.clone()).unwrap();
        while tx.try_send(at(1.0)).is_ok() {}

        viewers
            .with("w", "vw-1", |o| o.ack.send_replace(7))
            .unwrap();
        viewers.end_where("workspace_changed", |e| e.window == "w");
        viewers.with("w", "vw-1", |o| o.close("closed")).unwrap();
        assert_eq!(*inbox.ack.borrow_and_update(), 7);
        assert_eq!(*inbox.end.borrow_and_update(), Some("workspace_changed"));
        assert!(viewers.with("other", "vw-1", |_| ()).is_err());
    }

    #[test]
    fn waiting_moves_collapse_to_the_newest_and_nothing_else_is_skipped() {
        let (out, mut inbox) = lines();
        let up = Cmd::Input(ViewerInput::Up {
            x: 3.0,
            y: 0.0,
            button: 0,
            modifiers: 0,
        });
        for c in [at(2.0), at(3.0), up, at(4.0)] {
            assert!(out.tx.try_send(c).is_ok());
        }
        let first = ViewerInput::Move {
            x: 1.0,
            y: 0.0,
            modifiers: 0,
        };
        let (ev, after) = newest_move(first, &mut inbox.rx);
        assert!(matches!(ev, ViewerInput::Move { x, .. } if x == 3.0));
        assert!(matches!(after, Some(Cmd::Input(ViewerInput::Up { .. }))));
        assert!(matches!(
            inbox.rx.try_recv(),
            Ok(Cmd::Input(ViewerInput::Move { .. }))
        ));
    }

    #[test]
    fn a_control_held_by_another_viewer_is_a_conflict() {
        let denied = BrowserError::Denied("another viewer already controls this browser".into());
        assert_eq!(browser_err(&denied).code, ErrorCode::Conflict);
        let busy = BrowserError::Capacity("the agent is acting".into());
        assert_eq!(browser_err(&busy).code, ErrorCode::RateLimited);
    }

    #[test]
    fn input_is_validated_field_by_field() {
        assert!(matches!(
            parse_input(&json!({"type": "down", "x": 1.5, "y": 2, "button": 2, "modifiers": 6})),
            Ok(ViewerInput::Down {
                button: 2,
                modifiers: 6,
                ..
            })
        ));
        assert!(parse_input(&json!({"type": "down", "x": 1, "y": 2, "button": 3})).is_err());
        assert!(parse_input(&json!({"type": "move", "x": 1, "y": 2, "modifiers": 16})).is_err());
        assert!(parse_input(&json!({"type": "move", "x": "1", "y": 2})).is_err());
        assert!(parse_input(&json!({"type": "teleport"})).is_err());
        assert!(parse_input(&json!({"type": "wheel", "x": 1, "y": 1, "dx": 0})).is_err());
        assert!(matches!(
            parse_input(
                &json!({"type": "key", "key": "a", "code": "KeyA", "keyCode": 65, "text": "a"})
            ),
            Ok(ViewerInput::Key {
                down: true,
                key_code: 65,
                ..
            })
        ));
    }
}
