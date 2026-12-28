//! Live frames of one tab (Juggler `Page.startScreencast`).
//!
//! The browser runs one screencast per tab and keeps one frame in flight: it sends the next one only after the previous was
//! acknowledged. Everyone who watches the tab shares that one capture: each watcher gets the newest frame, the first
//! acknowledgement of a frame lets the browser capture the next, and the capture stops with its last watcher. A slow
//! watcher skips frames instead of queueing them. A frame holds page pixels and may show secrets: never log or store one.

use crate::conn::{Connection, Event};
use crate::error::{Error, Result};
use crate::page::{COMMAND_TIMEOUT, Page};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::{Mutex, broadcast, watch};
use tokio::task::JoinHandle;

/// Largest frame edge the browser accepts.
const MAX_EDGE: u32 = 10_000;
/// Smallest frame edge the browser accepts.
const MIN_EDGE: u32 = 10;

/// What to capture: the frame is fitted inside `width` x `height` without distortion.
#[derive(Debug, Clone, Copy)]
pub struct ScreencastOptions {
    /// Widest frame, in pixels.
    pub width: u32,
    /// Tallest frame, in pixels.
    pub height: u32,
    /// JPEG quality, 1 to 100.
    pub quality: u8,
}

/// One captured frame.
#[derive(Clone)]
pub struct ScreencastFrame {
    /// JPEG bytes, base64 as the browser sent them.
    pub data: Arc<str>,
    /// Frame width in pixels.
    pub width: u32,
    /// Frame height in pixels.
    pub height: u32,
    /// Capture time, milliseconds since the Unix epoch.
    pub timestamp_ms: u64,
}

impl std::fmt::Debug for ScreencastFrame {
    /// Never prints the picture.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ScreencastFrame")
            .field("width", &self.width)
            .field("height", &self.height)
            .field("bytes", &self.data.len())
            .finish_non_exhaustive()
    }
}

/// The newest frame and its number (from 1).
type Newest = watch::Receiver<Option<(u64, ScreencastFrame)>>;

/// The capture of one tab. The lock is held while a capture starts or stops, so a new one never meets an old one.
pub(crate) type Slot = Arc<Mutex<Option<Capture>>>;

/// The one capture the browser runs for a tab.
pub(crate) struct Capture {
    shared: Arc<Shared>,
    newest: Newest,
    pump: JoinHandle<()>,
    watchers: usize,
}

struct Shared {
    /// The browser's id of the screencast.
    id: String,
    /// Number of the newest acknowledged frame.
    acked: AtomicU64,
}

/// A watcher's share of a capture.
struct Share {
    conn: Arc<Connection>,
    session_id: String,
    slot: Slot,
    shared: Arc<Shared>,
}

/// One watcher of a tab's screencast. Dropping the last one stops the capture.
pub struct Screencast {
    share: Option<Share>,
    newest: Newest,
    seen: u64,
}

impl Page {
    /// Starts streaming frames of this tab. While the tab is captured already, the running capture (and its frame size) is
    /// shared, and the newest frame is there at once.
    pub async fn start_screencast(&self, options: ScreencastOptions) -> Result<Screencast> {
        if !(MIN_EDGE..=MAX_EDGE).contains(&options.width)
            || !(MIN_EDGE..=MAX_EDGE).contains(&options.height)
        {
            return Err(Error::Protocol("invalid screencast size".into()));
        }
        let mut slot = self.capture.lock().await;
        // A capture whose pump ended is one the browser no longer runs.
        let capture = match slot.as_mut().filter(|c| !c.pump.is_finished()) {
            Some(running) => running,
            None => slot.insert(self.start_capture(options).await?),
        };
        capture.watchers += 1;
        Ok(Screencast {
            share: Some(Share {
                conn: self.conn.clone(),
                session_id: self.session_id.clone(),
                slot: self.capture.clone(),
                shared: capture.shared.clone(),
            }),
            newest: capture.newest.clone(),
            seen: 0,
        })
    }

    async fn start_capture(&self, options: ScreencastOptions) -> Result<Capture> {
        // Subscribe first: the first frame can arrive before the start command is answered.
        let events = self.conn.subscribe();
        let (tx, newest) = watch::channel(None);
        let pump = tokio::spawn(pump(events, self.session_id.clone(), options, tx));
        let reply = self
            .call(
                "Page.startScreencast",
                json!({"width": options.width, "height": options.height,
                       "quality": options.quality.clamp(1, 100)}),
            )
            .await
            .inspect_err(|_| pump.abort())?;
        Ok(Capture {
            shared: Arc::new(Shared {
                id: reply
                    .get("screencastId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                acked: AtomicU64::new(0),
            }),
            newest,
            pump,
            watchers: 0,
        })
    }
}

/// The size of the picture for a page of `w` x `h`: fitted inside the requested bounds, never enlarged. Older builds report
/// the picture's size in `deviceWidth`/`deviceHeight` (which this leaves as it is), newer ones report the page's.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn fit(w: f64, h: f64, options: ScreencastOptions) -> (u32, u32) {
    let scale = (f64::from(options.width) / w)
        .min(f64::from(options.height) / h)
        .min(1.0);
    let edge = |v: f64| (v * scale).round().clamp(0.0, f64::from(MAX_EDGE)) as u32;
    (edge(w), edge(h))
}

/// Whether `event` says the tab of `session_id` is gone: closed, or its content process crashed.
fn ends_tab(event: &Event, session_id: &str) -> bool {
    match event.method.as_str() {
        "Browser.detachedFromTarget" => {
            event.params.get("sessionId").and_then(Value::as_str) == Some(session_id)
        }
        "Page.crashed" => event.session_id == session_id,
        _ => false,
    }
}

/// Publishes the frames of one tab until the tab or the browser is gone.
async fn pump(
    mut events: broadcast::Receiver<Event>,
    session_id: String,
    options: ScreencastOptions,
    out: watch::Sender<Option<(u64, ScreencastFrame)>>,
) {
    let mut number = 0;
    while !out.is_closed() {
        let event = match events.recv().await {
            Ok(e) => e,
            // Missed events are page events of no interest here: at most one frame is ever in flight.
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => break,
        };
        if ends_tab(&event, &session_id) {
            break;
        }
        if event.session_id != session_id || event.method != "Page.screencastFrame" {
            continue;
        }
        let p = &event.params;
        let (Some(data), Some(w), Some(h)) = (
            p.get("data").and_then(Value::as_str),
            p.get("deviceWidth").and_then(Value::as_f64),
            p.get("deviceHeight").and_then(Value::as_f64),
        ) else {
            continue;
        };
        let (width, height) = fit(w, h, options);
        let frame = ScreencastFrame {
            data: data.into(),
            width,
            height,
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            timestamp_ms: p
                .get("timestamp")
                .and_then(Value::as_f64)
                .map_or(0, |s| (s * 1000.0).max(0.0) as u64),
        };
        number += 1;
        out.send_replace(Some((number, frame)));
    }
}

impl Screencast {
    /// The newest frame this watcher has not seen; `None` once the tab or the browser is gone.
    pub async fn next_frame(&mut self) -> Option<ScreencastFrame> {
        self.newest.changed().await.ok()?;
        let (number, frame) = self.newest.borrow_and_update().clone()?;
        self.seen = number;
        Some(frame)
    }

    /// Resolves once the tab or the browser is gone, whether or not a frame waits to be taken.
    pub fn ended(&self) -> impl Future<Output = ()> + Send + use<> {
        let mut newest = self.newest.clone();
        async move { while newest.changed().await.is_ok() {} }
    }

    /// Says this watcher consumed its last frame, so the browser may capture the next. The capture stays paused until one
    /// of its watchers says so.
    pub async fn ack(&self) -> Result<()> {
        let Some(s) = &self.share else { return Ok(()) };
        if s.shared.acked.fetch_max(self.seen, Ordering::Relaxed) >= self.seen {
            return Ok(());
        }
        s.conn
            .call(
                Some(&s.session_id),
                "Page.screencastFrameAck",
                json!({"screencastId": s.shared.id}),
                COMMAND_TIMEOUT,
            )
            .await
            .map(drop)
    }

    /// Stops watching, and the capture with its last watcher. A tab that is already gone counts as stopped.
    pub async fn stop(mut self) {
        if let Some(share) = self.share.take() {
            // In a task of its own: a caller that stops waiting must not leave the capture running.
            let _ = tokio::spawn(share.release()).await;
        }
    }
}

impl Drop for Screencast {
    fn drop(&mut self) {
        if let Some(share) = self.share.take()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            runtime.spawn(share.release());
        }
    }
}

impl Share {
    async fn release(self) {
        let mut slot = self.slot.lock().await;
        // Another capture may run by now, when this one ended with a crash of the tab.
        let Some(capture) = slot
            .as_mut()
            .filter(|c| Arc::ptr_eq(&c.shared, &self.shared))
        else {
            return;
        };
        capture.watchers -= 1;
        if capture.watchers > 0 {
            return;
        }
        capture.pump.abort();
        *slot = None;
        let _ = self
            .conn
            .call(
                Some(&self.session_id),
                "Page.stopScreencast",
                json!({}),
                COMMAND_TIMEOUT,
            )
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, WriteHalf};

    const OPTS: ScreencastOptions = ScreencastOptions {
        width: 640,
        height: 480,
        quality: 60,
    };

    /// The browser's end of the pipe: answers every command, and records the names of the commands it got.
    struct Engine {
        out: Arc<Mutex<WriteHalf<DuplexStream>>>,
        got: Arc<std::sync::Mutex<Vec<(String, Value)>>>,
        reader: JoinHandle<()>,
    }

    impl Engine {
        fn start() -> (Self, Page) {
            let (ours, theirs) = tokio::io::duplex(1 << 20);
            let (r, w) = tokio::io::split(ours);
            let conn = Arc::new(Connection::new(w, r));
            let events = conn.subscribe();
            let page = Page::attach(conn, "s1".into(), events);
            let (r, w) = tokio::io::split(theirs);
            let out = Arc::new(Mutex::new(w));
            let got = Arc::new(std::sync::Mutex::new(Vec::new()));
            let (o, g) = (out.clone(), got.clone());
            let reader = tokio::spawn(async move {
                let mut r = BufReader::new(r);
                let mut line = Vec::new();
                let mut casts = 0;
                while r.read_until(0, &mut line).await.is_ok_and(|n| n > 0) {
                    line.pop();
                    let m: Value = serde_json::from_slice(&line).unwrap();
                    line.clear();
                    let method = m["method"].as_str().unwrap().to_owned();
                    let mut result = json!({});
                    if method == "Page.startScreencast" {
                        casts += 1;
                        result = json!({"screencastId": format!("c{casts}")});
                    }
                    g.lock().unwrap().push((method, m["params"].clone()));
                    write(&o, &json!({"id": m["id"], "result": result})).await;
                }
            });
            (Self { out, got, reader }, page)
        }

        async fn event(&self, session: &str, method: &str, params: Value) {
            write(
                &self.out,
                &json!({"sessionId": session, "method": method, "params": params}),
            )
            .await;
        }

        async fn frame(&self, data: &str) {
            let p = json!({"data": data, "deviceWidth": 640, "deviceHeight": 480});
            self.event("s1", "Page.screencastFrame", p).await;
        }

        fn count(&self, method: &str) -> usize {
            let got = self.got.lock().unwrap();
            got.iter().filter(|(m, _)| m == method).count()
        }
    }

    async fn write(out: &Mutex<WriteHalf<DuplexStream>>, message: &Value) {
        let mut bytes = serde_json::to_vec(message).unwrap();
        bytes.push(0);
        out.lock().await.write_all(&bytes).await.unwrap();
    }

    async fn next(cast: &mut Screencast) -> Option<String> {
        tokio::time::timeout(Duration::from_secs(5), cast.next_frame())
            .await
            .expect("the watcher was left waiting")
            .map(|f| f.data.to_string())
    }

    #[tokio::test]
    async fn frames_end_when_the_tab_closes_or_crashes() {
        for (session, method, params) in [
            ("", "Browser.detachedFromTarget", json!({"sessionId": "s1"})),
            ("s1", "Page.crashed", json!({})),
        ] {
            let (engine, page) = Engine::start();
            let mut cast = page.start_screencast(OPTS).await.unwrap();
            // Another tab going away changes nothing here.
            engine
                .event("", "Browser.detachedFromTarget", json!({"sessionId": "s2"}))
                .await;
            engine.event("s2", "Page.crashed", json!({})).await;
            engine.frame("one").await;
            assert_eq!(next(&mut cast).await.as_deref(), Some("one"));
            engine.frame("two").await;
            let ended = cast.ended();
            engine.event(session, method, params).await;
            tokio::time::timeout(Duration::from_secs(5), ended)
                .await
                .expect("an untaken frame hid the end");
            assert_eq!(next(&mut cast).await.as_deref(), Some("two"));
            assert_eq!(next(&mut cast).await, None, "{method}");
        }
    }

    #[tokio::test]
    async fn the_end_of_the_browser_ends_frames_and_closes_the_page() {
        let (engine, page) = Engine::start();
        let mut cast = page.start_screencast(OPTS).await.unwrap();
        engine.reader.abort();
        engine.out.lock().await.shutdown().await.unwrap();
        assert_eq!(next(&mut cast).await, None);
        tokio::time::timeout(Duration::from_secs(5), async {
            while !page.is_closed() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the page never learned that its browser is gone");
        assert!(matches!(
            page.conn.subscribe().recv().await,
            Err(broadcast::error::RecvError::Closed)
        ));
    }

    #[tokio::test]
    async fn watchers_of_one_tab_share_its_capture() {
        let (engine, page) = Engine::start();
        let mut a = page.start_screencast(OPTS).await.unwrap();
        engine.frame("one").await;
        assert_eq!(next(&mut a).await.as_deref(), Some("one"));
        a.ack().await.unwrap();

        // The newest frame is there at once, although the page does not change.
        let mut b = page.start_screencast(OPTS).await.unwrap();
        assert_eq!(next(&mut b).await.as_deref(), Some("one"));
        b.ack().await.unwrap();
        assert_eq!(engine.count("Page.startScreencast"), 1);
        assert_eq!(
            engine.count("Page.screencastFrameAck"),
            1,
            "one acknowledgement per frame"
        );

        b.stop().await;
        assert_eq!(engine.count("Page.stopScreencast"), 0);
        engine.frame("two").await;
        assert_eq!(next(&mut a).await.as_deref(), Some("two"));
        a.stop().await;
        assert_eq!(engine.count("Page.stopScreencast"), 1);

        let mut c = page.start_screencast(OPTS).await.unwrap();
        assert_eq!(engine.count("Page.startScreencast"), 2);
        engine.frame("three").await;
        assert_eq!(next(&mut c).await.as_deref(), Some("three"));
        c.ack().await.unwrap();
        let last = engine.got.lock().unwrap().last().unwrap().clone();
        assert_eq!(last.1["screencastId"], "c2");
    }

    #[tokio::test]
    async fn pointer_moves_name_the_buttons_that_are_down() {
        let (engine, page) = Engine::start();
        for (kind, button, held) in [
            ("mousemove", 0, 0),
            ("mousedown", 0, 0),
            ("mousemove", 0, 1),
            ("mousedown", 2, 1),
            ("mousemove", 2, 3),
            ("mouseup", 0, 3),
            ("mouseup", 2, 2),
        ] {
            page.mouse_button(kind, 1.0, 1.0, button, held)
                .await
                .unwrap();
        }
        let got = engine.got.lock().unwrap();
        let sent: Vec<_> = got
            .iter()
            .map(|(_, p)| (p["button"].as_u64(), p["buttons"].as_u64()))
            .collect();
        let want = [(0, 0), (0, 1), (0, 1), (2, 3), (0, 3), (0, 2), (2, 0)]
            .map(|(a, b)| (Some(a), Some(b)));
        assert_eq!(sent, want);
    }
}
