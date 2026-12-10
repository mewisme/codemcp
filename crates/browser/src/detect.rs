//! Finding installed Chromium-family browsers and proving that one of them can be driven.
//!
//! Discovery never starts anything: it lists candidates from well-known install locations, the Windows App Paths
//! registry keys, macOS application bundles and Linux desktop entries, canonicalizes and de-duplicates them. A program
//! name is not proof of a working DevTools endpoint, so a candidate only becomes usable after `probe_executable`
//! launched it in a private throw-away profile on loopback and a benign command worked.

use crate::cdp::Cdp;
use crate::error::BrowserError;
use crate::launch::{CALL, ExternalLaunch, launch_external};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// Where a candidate was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// A well-known install location.
    KnownPath,
    /// A Windows App Paths registry entry.
    Registry,
    /// A macOS application bundle.
    AppBundle,
    /// A Linux program on `PATH`.
    Path,
    /// A Linux desktop entry.
    DesktopEntry,
    /// A path the user typed.
    Custom,
}

impl Source {
    /// Stable name for payloads.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::KnownPath => "known-path",
            Self::Registry => "registry",
            Self::AppBundle => "app-bundle",
            Self::Path => "path",
            Self::DesktopEntry => "desktop-entry",
            Self::Custom => "custom",
        }
    }
}

/// An installed browser that might be usable.
#[derive(Debug, Clone)]
pub struct Candidate {
    /// Stable id derived from the canonical path (`edge-1a2b3c4d`).
    pub id: String,
    /// `chrome`, `edge`, `chromium`, `brave`, `vivaldi`, `opera` or `custom`. Guessed from the file name only.
    pub vendor: &'static str,
    /// Name to show.
    pub name: String,
    /// Canonical program path.
    pub path: PathBuf,
    /// How it was found.
    pub source: Source,
    /// `system` (an administrator-owned install location) or `user-writable` (anything the user's own processes can
    /// replace). Running a user-writable program needs explicit consent.
    pub trust: &'static str,
    /// Version read from the install layout (never by running the program), when known.
    pub version: Option<String>,
}

fn fnv(s: &str) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for b in s.to_lowercase().bytes() {
        h ^= u32::from(b);
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

fn vendor_of(path: &Path) -> (&'static str, &'static str) {
    let l = path.to_string_lossy().to_lowercase();
    if l.contains("msedge") || l.contains("microsoft edge") || l.contains("microsoft-edge") {
        ("edge", "Microsoft Edge")
    } else if l.contains("brave") {
        ("brave", "Brave")
    } else if l.contains("vivaldi") {
        ("vivaldi", "Vivaldi")
    } else if l.contains("opera") {
        ("opera", "Opera")
    } else if l.contains("chromium") {
        ("chromium", "Chromium")
    } else if l.contains("chrome") {
        ("chrome", "Google Chrome")
    } else {
        ("custom", "Chromium-based browser")
    }
}

/// Whether `path` is under an administrator-owned install location.
pub fn is_system_location(path: &Path) -> bool {
    let l = path.to_string_lossy().replace('\\', "/").to_lowercase();
    let l = l.strip_prefix("//?/").unwrap_or(&l).to_owned();
    #[cfg(windows)]
    {
        [
            "ProgramFiles",
            "ProgramFiles(x86)",
            "ProgramW6432",
            "SystemRoot",
        ]
        .iter()
        .filter_map(|v| std::env::var(v).ok())
        .map(|p| format!("{}/", p.replace('\\', "/").to_lowercase()))
        .any(|root| l.starts_with(&root))
    }
    #[cfg(not(windows))]
    {
        [
            "/usr/",
            "/opt/",
            "/snap/",
            "/bin/",
            "/sbin/",
            "/applications/",
            "/system/",
        ]
        .iter()
        .any(|root| l.starts_with(root))
    }
}

/// Reads the version from the layout Chromium browsers install on Windows (a directory named like `131.0.6778.86`
/// next to the program) or from a macOS bundle's `Info.plist`. Nothing is executed.
fn version_of(path: &Path) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let plist = path.parent()?.parent()?.join("Info.plist");
        let text = std::fs::read_to_string(plist).ok()?;
        let after = text.split("CFBundleShortVersionString").nth(1)?;
        let v = after.split("<string>").nth(1)?.split("</string>").next()?;
        Some(v.trim().to_owned())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let dir = path.parent()?;
        let mut best: Option<String> = None;
        for e in std::fs::read_dir(dir).ok()?.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            let parts: Vec<&str> = n.split('.').collect();
            if parts.len() == 4
                && parts
                    .iter()
                    .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
            {
                best = Some(n);
            }
        }
        best
    }
}

/// Turns raw program paths into de-duplicated candidates (pure apart from reading the file system).
pub fn build_candidates(raw: Vec<(PathBuf, Source)>) -> Vec<Candidate> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (path, source) in raw {
        let Ok(canonical) = std::fs::canonicalize(&path) else {
            continue;
        };
        if !canonical.is_file() || !seen.insert(canonical.to_string_lossy().to_lowercase()) {
            continue;
        }
        let (vendor, name) = vendor_of(&canonical);
        out.push(Candidate {
            id: format!("{vendor}-{:08x}", fnv(&canonical.to_string_lossy())),
            vendor,
            name: name.to_owned(),
            trust: if is_system_location(&canonical) {
                "system"
            } else {
                "user-writable"
            },
            version: version_of(&canonical),
            path: canonical,
            source,
        });
    }
    out
}

/// A user-supplied program path as a candidate (`None` when it is not a file).
pub fn candidate_for_path(path: &Path) -> Option<Candidate> {
    build_candidates(vec![(path.to_path_buf(), Source::Custom)])
        .into_iter()
        .next()
}

#[cfg(windows)]
fn raw_candidates() -> Vec<(PathBuf, Source)> {
    let mut v = Vec::new();
    for var in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(var) {
            for rel in [
                r"Microsoft\Edge\Application\msedge.exe",
                r"Google\Chrome\Application\chrome.exe",
                r"Chromium\Application\chrome.exe",
                r"BraveSoftware\Brave-Browser\Application\brave.exe",
                r"Vivaldi\Application\vivaldi.exe",
                r"Programs\Opera\opera.exe",
                r"Opera\opera.exe",
            ] {
                v.push((Path::new(&base).join(rel), Source::KnownPath));
            }
        }
    }
    // App Paths registry entries name the installed program for each executable name.
    for exe in [
        "chrome.exe",
        "msedge.exe",
        "brave.exe",
        "vivaldi.exe",
        "opera.exe",
    ] {
        for hive in ["HKLM", "HKCU"] {
            let key = format!(r"{hive}\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe}");
            let Ok(out) = std::process::Command::new("reg")
                .args(["query", &key, "/ve"])
                .output()
            else {
                continue;
            };
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(line) = text.lines().find(|l| l.contains("REG_SZ")) {
                let value = line.split("REG_SZ").nth(1).unwrap_or("").trim();
                if !value.is_empty() {
                    v.push((PathBuf::from(value.trim_matches('"')), Source::Registry));
                }
            }
        }
    }
    v
}

#[cfg(target_os = "macos")]
fn raw_candidates() -> Vec<(PathBuf, Source)> {
    let mut v = Vec::new();
    let mut roots = vec![PathBuf::from("/Applications")];
    if let Some(h) = std::env::var_os("HOME") {
        roots.push(Path::new(&h).join("Applications"));
    }
    for root in roots {
        for (app, bin) in [
            ("Google Chrome.app", "Google Chrome"),
            ("Google Chrome Beta.app", "Google Chrome Beta"),
            ("Google Chrome Canary.app", "Google Chrome Canary"),
            ("Chromium.app", "Chromium"),
            ("Microsoft Edge.app", "Microsoft Edge"),
            ("Brave Browser.app", "Brave Browser"),
            ("Vivaldi.app", "Vivaldi"),
            ("Opera.app", "Opera"),
        ] {
            v.push((
                root.join(app).join("Contents/MacOS").join(bin),
                Source::AppBundle,
            ));
        }
    }
    v
}

#[cfg(all(unix, not(target_os = "macos")))]
fn raw_candidates() -> Vec<(PathBuf, Source)> {
    let names = [
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        "microsoft-edge",
        "microsoft-edge-stable",
        "brave-browser",
        "brave",
        "vivaldi",
        "vivaldi-stable",
        "opera",
    ];
    let mut v = Vec::new();
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            for n in names {
                v.push((dir.join(n), Source::Path));
            }
        }
    }
    for p in [
        "/opt/google/chrome/chrome",
        "/opt/microsoft/msedge/msedge",
        "/opt/brave.com/brave/brave",
        "/opt/vivaldi/vivaldi",
    ] {
        v.push((PathBuf::from(p), Source::KnownPath));
    }
    // Desktop entries name the program in `Exec=`. Wrappers of sandboxed packaging (flatpak, snap run) are skipped:
    // they cannot be given a private profile and a loopback DevTools port reliably.
    let mut dirs = vec![
        PathBuf::from("/usr/share/applications"),
        PathBuf::from("/usr/local/share/applications"),
    ];
    if let Some(h) = std::env::var_os("HOME") {
        dirs.push(Path::new(&h).join(".local/share/applications"));
    }
    for d in dirs {
        let Ok(entries) = std::fs::read_dir(d) else {
            continue;
        };
        for e in entries.flatten() {
            let n = e.file_name().to_string_lossy().to_lowercase();
            if !n.ends_with(".desktop")
                || !["chrom", "edge", "brave", "vivaldi", "opera"]
                    .iter()
                    .any(|k| n.contains(k))
            {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(e.path()) else {
                continue;
            };
            if let Some(exec) = text.lines().find_map(|l| l.strip_prefix("Exec=")) {
                let first = exec
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .trim_matches('"');
                if first.starts_with('/') && !first.contains("flatpak") && !first.ends_with("/snap")
                {
                    v.push((PathBuf::from(first), Source::DesktopEntry));
                }
            }
        }
    }
    v
}

/// Every installed Chromium-family browser found on this machine. Nothing is started.
pub fn discover() -> Vec<Candidate> {
    build_candidates(raw_candidates())
}

/// The configured program if it exists, otherwise the first installed browser.
pub fn detect_executable(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = configured {
        return p.is_file().then(|| p.to_path_buf());
    }
    discover().into_iter().next().map(|c| c.path)
}

/// Result of a DevTools capability probe.
#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    /// The browser was started in a private profile and answered a benign command.
    pub ok: bool,
    /// Why not (no paths), or the reason consent is needed.
    pub reason: Option<String>,
    /// `Browser.getVersion` product string.
    pub product: Option<String>,
    /// DevTools protocol version.
    pub protocol_version: Option<String>,
    /// How long it took.
    pub elapsed_ms: u64,
}

impl ProbeOutcome {
    /// JSON for status payloads.
    pub fn to_json(&self) -> Value {
        json!({"ok": self.ok, "reason": self.reason, "product": self.product, "protocolVersion": self.protocol_version, "elapsedMs": self.elapsed_ms})
    }

    fn failed(reason: &str, started: Instant) -> Self {
        Self {
            ok: false,
            reason: Some(reason.to_owned()),
            product: None,
            protocol_version: None,
            elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        }
    }
}

/// Starts `exe` in a NEW private temporary profile on loopback (headless), checks that its DevTools endpoint answers a
/// benign command, then stops it and deletes only what the probe created. A program in a user-writable location is
/// only run with `consent`.
pub async fn probe_executable(
    exe: &Path,
    profile_root: &Path,
    consent: bool,
    startup: Duration,
) -> ProbeOutcome {
    let started = Instant::now();
    let Ok(canonical) = std::fs::canonicalize(exe) else {
        return ProbeOutcome::failed("the program does not exist", started);
    };
    if !canonical.is_file() {
        return ProbeOutcome::failed("the path is not a program", started);
    }
    if !is_system_location(&canonical) && !consent {
        return ProbeOutcome::failed(
            "needs consent: this program is in a location your own processes can modify; confirm to let CodeMCP run it once for the probe",
            started,
        );
    }
    let dir = profile_root.join(format!(
        "probe-{}-{:08x}",
        std::process::id(),
        fnv(&format!("{canonical:?}{:?}", started))
    ));
    let conn = match launch_external(ExternalLaunch {
        exe: &canonical,
        dir,
        keep_dir: false,
        headless: true,
        startup,
    })
    .await
    {
        Ok(c) => c,
        Err(BrowserError::Failed(m) | BrowserError::Unavailable(m)) => {
            return ProbeOutcome::failed(&m, started);
        }
        Err(e) => return ProbeOutcome::failed(&e.to_string(), started),
    };
    let outcome = measure(&conn.cdp, &conn.page, started).await;
    conn.shut().await;
    outcome
}

async fn measure(cdp: &Cdp, page: &str, started: Instant) -> ProbeOutcome {
    let version = cdp
        .call("Browser.getVersion", json!({}), None, CALL)
        .await
        .map_err(|_| "the browser did not answer a DevTools command");
    let sum = cdp
        .call(
            "Runtime.evaluate",
            json!({"expression": "1 + 1", "returnByValue": true}),
            Some(page),
            CALL,
        )
        .await
        .map_err(|_| "the browser did not run a script in its page");
    match (version, sum) {
        (Ok(v), Ok(s)) if s["result"]["value"] == 2 => ProbeOutcome {
            ok: true,
            reason: None,
            product: v["product"].as_str().map(str::to_owned),
            protocol_version: v["protocolVersion"].as_str().map(str::to_owned),
            elapsed_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        },
        (Err(e), _) | (_, Err(e)) => ProbeOutcome::failed(e, started),
        _ => ProbeOutcome::failed("the browser returned an unexpected answer", started),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_are_canonical_unique_and_labelled_without_running_anything() {
        let dir = std::env::temp_dir().join(format!("cm-detect-{}", std::process::id()));
        let app = dir.join("Google").join("Chrome").join("Application");
        std::fs::create_dir_all(app.join("131.0.6778.86")).unwrap();
        let exe = app.join("chrome.exe");
        std::fs::write(&exe, b"not a browser").unwrap();
        let other = dir.join("tools").join("brave.exe");
        std::fs::create_dir_all(other.parent().unwrap()).unwrap();
        std::fs::write(&other, b"x").unwrap();
        let raw = vec![
            (exe.clone(), Source::KnownPath),
            (app.join(".").join("chrome.exe"), Source::Registry), // same file by another spelling
            (dir.join("missing.exe"), Source::Path),
            (other.clone(), Source::Custom),
        ];
        let c = build_candidates(raw);
        assert_eq!(c.len(), 2, "{c:?}");
        assert_eq!(c[0].vendor, "chrome");
        // a directory named like the version is the Windows layout; a macOS bundle keeps it in Info.plist (tested below)
        #[cfg(not(target_os = "macos"))]
        assert_eq!(c[0].version.as_deref(), Some("131.0.6778.86"));
        assert_eq!(c[0].source, Source::KnownPath, "the first spelling wins");
        assert_eq!(c[1].vendor, "brave");
        assert_eq!(c[1].trust, "user-writable");
        assert_ne!(c[0].id, c[1].id);
        assert!(c[0].id.starts_with("chrome-"));
        assert!(candidate_for_path(&dir.join("missing.exe")).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn vendors_come_from_the_file_name_only() {
        for (p, v) in [
            ("C:/x/msedge.exe", "edge"),
            (
                "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                "edge",
            ),
            ("/usr/bin/chromium-browser", "chromium"),
            ("/usr/bin/google-chrome-stable", "chrome"),
            ("/opt/brave.com/brave/brave", "brave"),
            ("/usr/bin/vivaldi-stable", "vivaldi"),
            ("/usr/bin/opera", "opera"),
            ("/tmp/some-tool", "custom"),
        ] {
            assert_eq!(vendor_of(Path::new(p)).0, v, "{p}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_macos_bundle_reports_the_version_from_its_info_plist() {
        let dir = std::env::temp_dir().join(format!("cm-detect-plist-{}", std::process::id()));
        let contents = dir.join("Google Chrome.app").join("Contents");
        std::fs::create_dir_all(contents.join("MacOS")).unwrap();
        let exe = contents.join("MacOS").join("Google Chrome");
        std::fs::write(&exe, b"not a browser").unwrap();
        std::fs::write(
            contents.join("Info.plist"),
            "<plist><dict><key>CFBundleShortVersionString</key><string>131.0.6778.86</string></dict></plist>",
        )
        .unwrap();
        assert_eq!(version_of(&exe).as_deref(), Some("131.0.6778.86"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
