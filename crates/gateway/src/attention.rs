//! Tells the owner, outside the editor, that a decision is waiting in a window that is not in the foreground.
//!
//! The windows report whether they have the focus (`attention.set`). While an approval or OAuth consent prompt is
//! open, a [`Watch`] waits a short grace period and, if the window is still in the background and the owner has not
//! turned this off, shows one operating-system notification. The notification carries no subject, argument, path or
//! principal: it only says that something is waiting. It is best effort: a system without a notifier just shows nothing.

use std::collections::HashMap;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

/// How long a prompt may be open before a background window is announced.
const GRACE: Duration = Duration::from_secs(3);

/// What is waiting for the owner.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Need {
    /// A tool call needs an Allow or Deny.
    Approval,
    /// An MCP client asks for access (OAuth consent) or to move to the active workspace.
    Consent,
}

impl Need {
    fn body(self) -> &'static str {
        match self {
            Self::Approval => "An approval is waiting in VS Code.",
            Self::Consent => "An access request is waiting in VS Code.",
        }
    }
}

type Sink = Arc<dyn Fn(Need) + Send + Sync>;

/// Focus of every window and the owner's switch; see the module documentation.
pub struct Attention {
    enabled: AtomicBool,
    focus: Mutex<HashMap<String, bool>>,
    grace: Duration,
    sink: Sink,
}

/// A pending announcement; dropping it (the prompt was answered, withdrawn or expired) cancels it.
pub struct Watch(Option<tokio::task::JoinHandle<()>>);

impl Drop for Watch {
    fn drop(&mut self) {
        if let Some(h) = self.0.take() {
            h.abort();
        }
    }
}

impl Default for Attention {
    fn default() -> Self {
        Self::with_sink(GRACE, Arc::new(system_notify))
    }
}

impl Attention {
    /// An instance whose announcements go to `sink` after `grace` (tests).
    pub fn with_sink(grace: Duration, sink: Sink) -> Self {
        Self {
            enabled: AtomicBool::new(true),
            focus: Mutex::new(HashMap::new()),
            grace,
            sink,
        }
    }

    /// The owner's switch.
    pub fn set_enabled(&self, on: bool) {
        self.enabled.store(on, Ordering::Relaxed);
    }

    /// A window reports whether it has the focus.
    pub fn set_focused(&self, window: &str, focused: bool) {
        self.focus
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(window.to_owned(), focused);
    }

    /// A window is gone.
    pub fn forget(&self, window: &str) {
        self.focus
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(window);
    }

    fn in_background(&self, window: &str) -> bool {
        // A window that never reported (an older editor half) is treated as focused: nothing is announced for it.
        self.focus
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(window)
            == Some(&false)
    }

    /// Starts announcing `need` for `window` once the grace period has passed with the window still in the
    /// background. Hold the result for as long as the prompt is open.
    pub fn watch(self: &Arc<Self>, window: &str, need: Need) -> Watch {
        let me = Arc::clone(self);
        let window = window.to_owned();
        Watch(Some(tokio::spawn(async move {
            tokio::time::sleep(me.grace).await;
            if me.enabled.load(Ordering::Relaxed) && me.in_background(&window) {
                (me.sink)(need);
            }
        })))
    }
}

/// Shows one notification through the system's own notifier, on a thread of its own (the call can take a second).
fn system_notify(need: Need) {
    std::thread::spawn(move || {
        let _ = show(need.body());
    });
}

#[cfg(windows)]
fn show(body: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::windows::process::CommandExt;
    // The script is fixed text fed through stdin (no argument parsing, nothing from a request is in it). The app id is
    // the one Windows PowerShell is registered under, so the toast shows without an installed shortcut.
    const SCRIPT: &str = "$ErrorActionPreference = 'Stop'\n\
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null\n\
        [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null\n\
        $x = New-Object Windows.Data.Xml.Dom.XmlDocument\n\
        $x.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text>CodeMCP</text><text>BODY</text></binding></visual></toast>')\n\
        $t = New-Object Windows.UI.Notifications.ToastNotification $x\n\
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($t)\n";
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut child = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", "-"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(SCRIPT.replace("BODY", body).as_bytes())?;
    }
    child.wait().map(|_| ())
}

#[cfg(target_os = "macos")]
fn show(body: &str) -> std::io::Result<()> {
    let script = format!("display notification \"{body}\" with title \"CodeMCP\"");
    Command::new("osascript")
        .args(["-e", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|_| ())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn show(body: &str) -> std::io::Result<()> {
    Command::new("notify-send")
        .args(["--app-name=CodeMCP", "CodeMCP", body])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn rig() -> (Arc<Attention>, Arc<AtomicUsize>) {
        let n = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&n);
        let a = Arc::new(Attention::with_sink(
            Duration::from_millis(30),
            Arc::new(move |_| {
                seen.fetch_add(1, Ordering::SeqCst);
            }),
        ));
        (a, n)
    }

    async fn settle() {
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    #[tokio::test]
    async fn announces_a_background_window_once() {
        let (a, n) = rig();
        a.set_focused("w", false);
        let _w = a.watch("w", Need::Approval);
        settle().await;
        assert_eq!(n.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn stays_quiet_for_focused_unknown_or_switched_off() {
        let (a, n) = rig();
        a.set_focused("focused", true);
        let _a = a.watch("focused", Need::Approval);
        let _b = a.watch("never-reported", Need::Approval);
        a.set_focused("off", false);
        a.set_enabled(false);
        let _c = a.watch("off", Need::Consent);
        settle().await;
        assert_eq!(n.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn answering_in_time_or_refocusing_cancels_it() {
        let (a, n) = rig();
        a.set_focused("w", false);
        drop(a.watch("w", Need::Approval));
        let _kept = a.watch("w", Need::Approval);
        a.set_focused("w", true);
        settle().await;
        assert_eq!(n.load(Ordering::SeqCst), 0);
    }
}
