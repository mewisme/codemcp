//! Finding a Chromium-family browser to manage.

use std::path::{Path, PathBuf};

/// Whether browser sessions can be started, and if not, why.
#[derive(Debug, Clone)]
pub struct Availability {
    /// A usable browser was found.
    pub available: bool,
    /// File name of the browser program (never the full path).
    pub browser: Option<String>,
    /// Human-readable reason when unavailable.
    pub reason: Option<String>,
}

fn candidates() -> Vec<PathBuf> {
    let mut v = Vec::new();
    #[cfg(windows)]
    for var in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(var) {
            for rel in [
                r"Microsoft\Edge\Application\msedge.exe",
                r"Google\Chrome\Application\chrome.exe",
                r"Chromium\Application\chrome.exe",
            ] {
                v.push(Path::new(&base).join(rel));
            }
        }
    }
    #[cfg(target_os = "macos")]
    for p in [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ] {
        v.push(PathBuf::from(p));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            for name in [
                "google-chrome",
                "google-chrome-stable",
                "chromium",
                "chromium-browser",
                "microsoft-edge",
                "microsoft-edge-stable",
            ] {
                v.push(dir.join(name));
            }
        }
    }
    v
}

/// The configured program if it exists, otherwise the first installed browser.
pub fn detect_executable(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = configured {
        return p.is_file().then(|| p.to_path_buf());
    }
    candidates().into_iter().find(|p| p.is_file())
}

impl Availability {
    pub(crate) fn of(exe: Option<&Path>, configured: bool) -> Self {
        match exe {
            Some(p) => Self {
                available: true,
                browser: p.file_name().map(|n| n.to_string_lossy().into_owned()),
                reason: None,
            },
            None => Self {
                available: false,
                browser: None,
                reason: Some(if configured {
                    "the configured browser program does not exist".to_owned()
                } else {
                    "no Chrome, Edge or Chromium installation was found on this machine".to_owned()
                }),
            },
        }
    }
}
