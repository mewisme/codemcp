//! Live frames of one tab (Juggler `Page.startScreencast`).
//!
//! The browser keeps one frame in flight: it sends the next one only after the previous was acknowledged. This module hands
//! frames to a consumer through a bounded channel and leaves the acknowledgement to the consumer, so a slow consumer slows the
//! capture itself instead of queueing frames. A frame holds page pixels and may show secrets: never log or store one.

use crate::conn::Connection;
use crate::error::{Error, Result};
use crate::page::{COMMAND_TIMEOUT, Page};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::{broadcast, mpsc};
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
    pub data: String,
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

/// A running screencast of one tab. Dropping it stops the capture.
pub struct Screencast {
    conn: Arc<Connection>,
    session_id: String,
    id: String,
    frames: mpsc::Receiver<ScreencastFrame>,
    pump: JoinHandle<()>,
    stopped: bool,
}

impl Page {
    /// Starts streaming frames of this tab. Only one screencast per tab can run.
    pub async fn start_screencast(&self, options: ScreencastOptions) -> Result<Screencast> {
        if !(MIN_EDGE..=MAX_EDGE).contains(&options.width)
            || !(MIN_EDGE..=MAX_EDGE).contains(&options.height)
        {
            return Err(Error::Protocol("invalid screencast size".into()));
        }
        // Subscribe first: the first frame can arrive before the start command is answered.
        let events = self.conn.subscribe();
        let (tx, frames) = mpsc::channel(1);
        let pump = tokio::spawn(pump(events, self.session_id.clone(), options, tx));
        let reply = self
            .call(
                "Page.startScreencast",
                json!({"width": options.width, "height": options.height,
                       "quality": options.quality.clamp(1, 100)}),
            )
            .await;
        let id = match reply {
            Ok(v) => v
                .get("screencastId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            Err(e) => {
                pump.abort();
                return Err(e);
            }
        };
        Ok(Screencast {
            conn: self.conn.clone(),
            session_id: self.session_id.clone(),
            id,
            frames,
            pump,
            stopped: false,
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

async fn pump(
    mut events: broadcast::Receiver<crate::conn::Event>,
    session_id: String,
    options: ScreencastOptions,
    out: mpsc::Sender<ScreencastFrame>,
) {
    loop {
        let event = match events.recv().await {
            Ok(e) => e,
            // Missed events are page events of no interest here: at most one frame is ever in flight.
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => break,
        };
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
            data: data.to_owned(),
            width,
            height,
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            timestamp_ms: p
                .get("timestamp")
                .and_then(Value::as_f64)
                .map_or(0, |s| (s * 1000.0).max(0.0) as u64),
        };
        if out.send(frame).await.is_err() {
            break;
        }
    }
}

impl Screencast {
    /// The next frame; `None` once the tab or the browser is gone or the capture stopped.
    pub async fn next_frame(&mut self) -> Option<ScreencastFrame> {
        self.frames.recv().await
    }

    /// Tells the browser the last frame was consumed, so it may capture the next. Without it the capture stays paused.
    pub async fn ack(&self) -> Result<()> {
        self.conn
            .call(
                Some(&self.session_id),
                "Page.screencastFrameAck",
                json!({"screencastId": self.id}),
                COMMAND_TIMEOUT,
            )
            .await
            .map(drop)
    }

    /// Stops the capture. A tab that is already gone counts as stopped.
    pub async fn stop(mut self) {
        self.stopped = true;
        self.pump.abort();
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

impl Drop for Screencast {
    fn drop(&mut self) {
        if self.stopped {
            return;
        }
        self.pump.abort();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let (conn, session) = (self.conn.clone(), self.session_id.clone());
            runtime.spawn(async move {
                let _ = conn
                    .call(
                        Some(&session),
                        "Page.stopScreencast",
                        json!({}),
                        COMMAND_TIMEOUT,
                    )
                    .await;
            });
        }
    }
}
