//! The live view of a Camoufox tab for the person who owns the editor window.
//!
//! A [`ViewerStream`] follows one tab: it yields screencast frames (never logged, never stored) and, while the person
//! holds exclusive control, carries their pointer and keyboard input into the page. Control is exclusive: while a
//! person holds it, an operation of the agent is refused instead of interleaving with the person's input, and the
//! person cannot take control while an agent operation is running. When control ends, the element references the
//! agent had are invalidated, so its next action has to look at the page again. Nothing here replays pixel-perfect
//! input: a pointer position is mapped from the frame to the viewport with the frame and viewport sizes last seen.

use crate::driver::CfTab;
use crate::error::BrowserError;
use crate::manager::{Manager, Session, SessionSummary, lock, now_ms};
use codemcp_camoufox::{Screencast, ScreencastFrame, ScreencastOptions, button_bit};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tokio::task::JoinHandle;

/// The longest text one input event may carry (a pasted word, not a document).
const MAX_TEXT: usize = 256;
/// How long the end of control waits for a busy page to take the releases of what was still held.
const RELEASE_WAIT: Duration = Duration::from_secs(3);

/// One input event of the person, in frame pixels.
#[derive(Debug, Clone)]
pub enum ViewerInput {
    /// Pointer moved.
    Move {
        /// Frame x.
        x: f64,
        /// Frame y.
        y: f64,
        /// Modifier keys down (`1` Alt, `2` Control, `4` Shift, `8` Meta), as in every pointer event.
        modifiers: u32,
    },
    /// A button went down (`0` left, `1` middle, `2` right).
    Down {
        /// Frame x.
        x: f64,
        /// Frame y.
        y: f64,
        /// Button.
        button: u32,
        /// Modifier keys down.
        modifiers: u32,
    },
    /// A button went up.
    Up {
        /// Frame x.
        x: f64,
        /// Frame y.
        y: f64,
        /// Button.
        button: u32,
        /// Modifier keys down.
        modifiers: u32,
    },
    /// Wheel scroll at a point.
    Wheel {
        /// Frame x.
        x: f64,
        /// Frame y.
        y: f64,
        /// Horizontal delta.
        dx: f64,
        /// Vertical delta.
        dy: f64,
        /// Modifier keys down.
        modifiers: u32,
    },
    /// A key went down or up.
    Key {
        /// Down (`true`) or up.
        down: bool,
        /// DOM `key`.
        key: String,
        /// DOM `code`.
        code: String,
        /// Legacy key code.
        key_code: u32,
        /// Text the key produces, when it is a character key.
        text: Option<String>,
    },
    /// Text typed in one go (input methods, paste).
    Text(String),
}

/// A key this viewer pressed and did not release.
struct HeldKey {
    key: String,
    code: String,
    key_code: u32,
}

/// A running live view of one tab.
pub struct ViewerStream {
    session: Arc<Session>,
    tab: Arc<CfTab>,
    holder: String,
    cast: Option<Screencast>,
    frame: (u32, u32),
    viewport: Option<((u32, u32), (u32, u32))>,
    controlling: bool,
    keys: Vec<HeldKey>,
    /// Mask of the buttons that are down ([`button_bit`]) and the last pointer position, in the page.
    buttons: u32,
    pointer: (f64, f64),
}

impl Manager {
    /// The registry row of a session (no owner check: only the editor user's window may call this).
    #[must_use]
    pub fn session_summary(&self, id: &str) -> Option<SessionSummary> {
        self.summaries().into_iter().find(|s| s.id == id)
    }

    /// Whether a person holds exclusive control of the session now.
    #[must_use]
    pub fn session_controlled(&self, id: &str) -> bool {
        self.session_by_id(id)
            .is_some_and(|s| lock(&s.human).is_some())
    }

    fn viewer_target(
        &self,
        id: &str,
        tab: Option<&str>,
    ) -> Result<(Arc<Session>, Arc<CfTab>), BrowserError> {
        let s = self
            .session_by_id(id)
            .ok_or_else(|| BrowserError::InvalidRequest("no such browser session".to_owned()))?;
        if *s.closing.borrow() {
            return Err(BrowserError::Cancelled);
        }
        let c = &s.conn;
        let t = match tab {
            Some(t) => c
                .tab(t)
                .ok_or_else(|| BrowserError::InvalidRequest("no such tab".to_owned()))?,
            None => c.active_tab(),
        };
        Ok((s.clone(), t))
    }

    /// Brings the window of a headed session to the front.
    pub async fn viewer_focus(&self, id: &str, tab: Option<&str>) -> Result<(), BrowserError> {
        let (s, t) = self.viewer_target(id, tab)?;
        if s.headless != Some(false) {
            return Err(BrowserError::Unavailable(
                "this session has no window to focus".to_owned(),
            ));
        }
        t.page
            .bring_to_front()
            .await
            .map_err(|e| BrowserError::Failed(e.to_string()))
    }

    /// Starts the live view of a headless session. `holder` names the viewer (an opaque stream id) in control hand-over.
    pub async fn viewer_open(
        &self,
        id: &str,
        tab: Option<&str>,
        holder: &str,
        options: ScreencastOptions,
    ) -> Result<ViewerStream, BrowserError> {
        let (session, tab) = self.viewer_target(id, tab)?;
        if session.headless != Some(true) {
            return Err(BrowserError::Unavailable(
                "this session runs with a window; focus the window instead".to_owned(),
            ));
        }
        let cast = tab
            .page
            .start_screencast(options)
            .await
            .map_err(|e| BrowserError::Failed(e.to_string()))?;
        Ok(ViewerStream {
            session,
            tab,
            holder: holder.to_owned(),
            cast: Some(cast),
            frame: (0, 0),
            viewport: None,
            controlling: false,
            keys: Vec::new(),
            buttons: 0,
            pointer: (0.0, 0.0),
        })
    }
}

impl ViewerStream {
    /// The session being watched.
    #[must_use]
    pub fn session_id(&self) -> &str {
        &self.session.id
    }

    /// The tab being watched.
    #[must_use]
    pub fn tab_id(&self) -> &str {
        &self.tab.id
    }

    /// Whether this viewer holds exclusive control now.
    #[must_use]
    pub fn controlling(&self) -> bool {
        self.controlling
    }

    /// The next frame, or `None` when the tab or the session ended.
    pub async fn next_frame(&mut self) -> Option<ScreencastFrame> {
        let mut closing = self.session.closing.subscribe();
        if *closing.borrow() {
            return None;
        }
        let cast = self.cast.as_mut()?;
        let frame = tokio::select! {
            f = cast.next_frame() => f?,
            _ = closing.changed() => return None,
        };
        self.frame = (frame.width, frame.height);
        Some(frame)
    }

    /// Lets the browser capture the next frame.
    pub async fn ack(&self) {
        if let Some(c) = &self.cast {
            let _ = c.ack().await;
        }
    }

    /// A receiver that turns `true` when the session is closing (so a stream can wait on it next to its frames).
    #[must_use]
    pub fn closing(&self) -> tokio::sync::watch::Receiver<bool> {
        self.session.closing.subscribe()
    }

    /// Resolves when the watched tab or its browser is gone, also while no frame is asked for.
    pub fn tab_gone(&self) -> impl Future<Output = ()> + Send + use<> {
        let ended = self.cast.as_ref().map(Screencast::ended);
        async move {
            if let Some(ended) = ended {
                ended.await;
            }
        }
    }

    /// Resolves when the session is closing (closed by the person, the agent, a workspace change or a lost lease).
    pub async fn ended(&self) {
        let mut rx = self.session.closing.subscribe();
        while !*rx.borrow() {
            if rx.changed().await.is_err() {
                return;
            }
        }
    }

    /// Takes exclusive control. Refused while an agent operation runs or another viewer holds control.
    pub fn take_control(&mut self) -> Result<(), BrowserError> {
        let Ok(_idle) = self.session.op.try_lock() else {
            return Err(BrowserError::Capacity(
                "the agent is acting in this browser right now; try again in a moment".to_owned(),
            ));
        };
        let mut holder = lock(&self.session.human);
        match holder.as_deref() {
            Some(h) if h != self.holder => Err(BrowserError::Denied(
                "another viewer already controls this browser".to_owned(),
            )),
            _ => {
                *holder = Some(self.holder.clone());
                self.controlling = true;
                // The agent may have changed the viewport since the person last held control.
                self.viewport = None;
                Ok(())
            }
        }
    }

    /// Gives control back: first everything the person still holds down is released in the page, so that nothing they
    /// pressed changes what the agent does next.
    pub async fn release_control(&mut self) {
        let _ = tokio::time::timeout(RELEASE_WAIT, async {
            for sent in self.release_held() {
                let _ = sent.await;
            }
        })
        .await;
        self.hand_back();
    }

    /// Sends the release of every held key and button, each in a task that outlives an impatient caller.
    fn release_held(&mut self) -> Vec<JoinHandle<()>> {
        let mut sent = Vec::new();
        let (x, y) = self.pointer;
        for button in 0..3 {
            if self.buttons & button_bit(button) != 0 {
                let (tab, held) = (self.tab.clone(), self.buttons);
                self.buttons &= !button_bit(button);
                sent.push(tokio::spawn(async move {
                    let _ = tab.page.mouse_button("mouseup", x, y, button, held).await;
                }));
            }
        }
        for k in self.keys.drain(..) {
            let tab = self.tab.clone();
            sent.push(tokio::spawn(async move {
                let _ = tab
                    .page
                    .key_event("keyup", &k.key, &k.code, k.key_code, None)
                    .await;
            }));
        }
        sent
    }

    /// Ends the exclusive hold. What the agent knew of the page is stale now, so its element references are retired.
    fn hand_back(&mut self) {
        if !self.controlling {
            return;
        }
        self.controlling = false;
        let mut holder = lock(&self.session.human);
        if holder.as_deref() == Some(self.holder.as_str()) {
            *holder = None;
            drop(holder);
            let tabs: Vec<String> = lock(&self.session.gens).keys().cloned().collect();
            for t in tabs {
                let g = self.session.next_gen();
                lock(&self.session.gens).insert(t, g);
            }
        }
    }

    /// The viewport the frame was fitted from, refreshed whenever the frame size changed.
    async fn viewport_for_frame(&mut self) -> Option<(u32, u32)> {
        if let Some((frame, vp)) = self.viewport
            && frame == self.frame
        {
            return Some(vp);
        }
        let v = self
            .tab
            .page
            .evaluate("[innerWidth, innerHeight]")
            .await
            .ok()?;
        let n = |i: usize| v.get(i).and_then(serde_json::Value::as_f64);
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let vp = (n(0)?.max(1.0) as u32, n(1)?.max(1.0) as u32);
        self.viewport = Some((self.frame, vp));
        Some(vp)
    }

    /// Carries one input event into the page. Only valid while this viewer holds control.
    pub async fn input(&mut self, ev: ViewerInput) -> Result<(), BrowserError> {
        if !self.controlling {
            return Err(BrowserError::Denied(
                "take control before sending input".to_owned(),
            ));
        }
        if *self.session.closing.borrow() {
            return Err(BrowserError::Cancelled);
        }
        self.session.last_used_ms.store(now_ms(), Ordering::Relaxed);
        let tab = self.tab.clone();
        let page = &tab.page;
        let fail = |e: codemcp_camoufox::Error| BrowserError::Failed(e.to_string());
        match &ev {
            ViewerInput::Key {
                down,
                key,
                code,
                key_code,
                text,
            } => {
                if key.len() > 32
                    || code.len() > 32
                    || text.as_ref().is_some_and(|t| t.chars().count() > 8)
                {
                    return Err(BrowserError::InvalidRequest("invalid key event".to_owned()));
                }
                let held = self.keys.iter().position(|k| {
                    if code.is_empty() {
                        k.key == *key
                    } else {
                        k.code == *code
                    }
                });
                if *down {
                    if held.is_none() {
                        self.keys.push(HeldKey {
                            key: key.clone(),
                            code: code.clone(),
                            key_code: *key_code,
                        });
                    }
                    return page
                        .key_event("keydown", key, code, *key_code, text.as_deref())
                        .await
                        .map_err(fail);
                }
                // The browser matches a release to its press by `key`, which Shift may have changed in between.
                let pressed = held.map(|i| self.keys.swap_remove(i));
                let key = pressed.as_ref().map_or(key, |k| &k.key);
                return page
                    .key_event("keyup", key, code, *key_code, None)
                    .await
                    .map_err(fail);
            }
            ViewerInput::Text(t) => {
                if t.chars().count() > MAX_TEXT {
                    return Err(BrowserError::InvalidRequest(
                        "that text is too long".to_owned(),
                    ));
                }
                return page.insert_text(t).await.map_err(fail);
            }
            _ => {}
        }
        let (fw, fh) = self.frame;
        if fw == 0 || fh == 0 {
            return Err(BrowserError::Failed(
                "no frame has been shown yet".to_owned(),
            ));
        }
        let (vw, vh) = self
            .viewport_for_frame()
            .await
            .ok_or_else(|| BrowserError::Failed("the page size is not known".to_owned()))?;
        let map = |x: f64, y: f64| {
            (
                (x / f64::from(fw) * f64::from(vw)).clamp(0.0, f64::from(vw) - 1.0),
                (y / f64::from(fh) * f64::from(vh)).clamp(0.0, f64::from(vh) - 1.0),
            )
        };
        match ev {
            ViewerInput::Move { x, y, modifiers } => {
                let (x, y) = map(x, y);
                self.pointer = (x, y);
                page.mouse_button_with("mousemove", x, y, 0, self.buttons, modifiers)
                    .await
            }
            ViewerInput::Down {
                x,
                y,
                button,
                modifiers,
            } => {
                let (x, y) = map(x, y);
                let (button, held) = (button.min(2), self.buttons);
                self.pointer = (x, y);
                self.buttons |= button_bit(button);
                page.mouse_button_with("mousedown", x, y, button, held, modifiers)
                    .await
            }
            ViewerInput::Up {
                x,
                y,
                button,
                modifiers,
            } => {
                let (x, y) = map(x, y);
                let (button, held) = (button.min(2), self.buttons);
                self.pointer = (x, y);
                self.buttons &= !button_bit(button);
                page.mouse_button_with("mouseup", x, y, button, held, modifiers)
                    .await
            }
            ViewerInput::Wheel {
                x,
                y,
                dx,
                dy,
                modifiers,
            } => {
                let (x, y) = map(x, y);
                let (dx, dy) = (dx.clamp(-2000.0, 2000.0), dy.clamp(-2000.0, 2000.0));
                page.wheel_with(x, y, dx, dy, modifiers).await
            }
            ViewerInput::Key { .. } | ViewerInput::Text(_) => Ok(()),
        }
        .map_err(fail)
    }

    /// Stops the capture and releases control.
    pub async fn stop(mut self) {
        self.release_control().await;
        if let Some(cast) = self.cast.take() {
            cast.stop().await;
        }
    }
}

impl Drop for ViewerStream {
    fn drop(&mut self) {
        if tokio::runtime::Handle::try_current().is_ok() {
            self.release_held();
        }
        self.hand_back();
    }
}
