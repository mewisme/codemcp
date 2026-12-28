//! Opt-in product telemetry. Nothing is sent until the owner turns it on, and a build without an address
//! (development, CI) never sends. An event holds codes only: no message text, names, ids, addresses, paths or
//! tool arguments. Every event of the run is kept in memory (`seen`) so a support report can show what was
//! counted, consented or not.
//!
//! The wire is the one the Mew telemetry service takes: `POST {base}/v1/products/codemcp/events` with
//! `{"schema":1,"events":[..]}`; strings are 1..=128 bytes.

mod report;

use std::{
    collections::BTreeSet,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, PoisonError},
    time::{SystemTime, UNIX_EPOCH},
};

use codemcp_protocol::ErrorCode;
use serde_json::{Map, Value, json};

pub use report::{ReportFile, zip_stored};

/// The product id on the service (shared with the Go product; `interface` tells them apart).
pub const PRODUCT: &str = "codemcp";
/// The interface every event of this program carries.
pub const INTERFACE: &str = "vscode";
/// Events that may leave in one run; a failing loop must not become a flood.
pub const MAX_PER_RUN: usize = 100;
/// Base address of the events service, baked in at build time.
pub const EVENTS_URL: Option<&str> = option_env!("CODEMCP_TELEMETRY_URL");
/// Base address of the reports service, baked in at build time.
pub const REPORTS_URL: Option<&str> = option_env!("CODEMCP_DIAGNOSTICS_URL");

/// The base address a build or a test gave, or `None` when nothing can be sent to it. A build without the secret
/// bakes in an empty string. Plain HTTP is accepted only on this machine.
pub fn service_address(url: Option<&str>) -> Option<String> {
    let url = url?.trim().trim_end_matches('/');
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = match authority.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or_default(),
        None => authority.split(':').next().unwrap_or_default(),
    };
    let accepted = match scheme {
        "https" => !host.is_empty(),
        "http" => matches!(host, "127.0.0.1" | "localhost" | "::1"),
        _ => false,
    };
    (accepted && !authority.contains('@')).then(|| url.to_owned())
}

/// The names the program may send. The window can ask for a subset of them (`Event::from_window`).
pub const WINDOW_EVENTS: [&str; 3] = [
    "install.completed",
    "integration.bootstrap.completed",
    "background.completed",
];

/// What the service sees of an error. A closed set: anything else becomes `internal`.
pub const ERROR_CODES: [&str; 11] = [
    "invalid_input",
    "not_found",
    "conflict",
    "unavailable",
    "internal",
    "cancelled",
    "timeout",
    "not_active",
    "workspace_changed",
    "approval_denied",
    "unsupported",
];

/// The telemetry code of a protocol error code.
pub fn code_of(code: ErrorCode) -> &'static str {
    match code {
        ErrorCode::NotActive => "not_active",
        ErrorCode::WorkspaceChanged => "workspace_changed",
        ErrorCode::ApprovalDenied => "approval_denied",
        ErrorCode::Cancelled => "cancelled",
        ErrorCode::DeadlineExceeded => "timeout",
        ErrorCode::UnsupportedCapability => "unsupported",
        ErrorCode::Conflict => "conflict",
        ErrorCode::InvalidRequest | ErrorCode::UnknownMethod | ErrorCode::PayloadTooLarge => {
            "invalid_input"
        }
        ErrorCode::UntrustedWorkspace
        | ErrorCode::RemoteDisconnected
        | ErrorCode::TransportUnavailable
        | ErrorCode::RateLimited => "unavailable",
        ErrorCode::ProtocolMismatch | ErrorCode::Internal => "internal",
    }
}

/// One thing that happened. Built with codes only.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Event {
    name: String,
    feature: Option<String>,
    command: Option<String>,
    error_code: Option<String>,
    duration_ms: Option<u64>,
    report_id: Option<String>,
    success: bool,
}

impl Event {
    /// Something that happened as intended.
    pub fn new(name: &str) -> Self {
        Self {
            name: name.to_owned(),
            success: true,
            ..Self::default()
        }
    }

    /// Something that failed.
    pub fn failure(name: &str) -> Self {
        Self {
            name: name.to_owned(),
            ..Self::default()
        }
    }

    /// The area (a mode, a platform, a tool category, a reason).
    #[must_use]
    pub fn feature(mut self, value: &str) -> Self {
        self.feature = Some(value.to_owned());
        self
    }

    /// The tool the event is about.
    #[must_use]
    pub fn command(mut self, value: &str) -> Self {
        self.command = Some(value.to_owned());
        self
    }

    /// The failure code; anything outside [`ERROR_CODES`] is `internal`.
    #[must_use]
    pub fn code(mut self, value: &str) -> Self {
        let value = if ERROR_CODES.contains(&value) {
            value
        } else {
            "internal"
        };
        self.error_code = Some(value.to_owned());
        self
    }

    /// How long it took.
    #[must_use]
    pub fn duration_ms(mut self, value: u64) -> Self {
        self.duration_ms = Some(value);
        self
    }

    /// The support report this event is about.
    #[must_use]
    pub fn report(mut self, id: &str) -> Self {
        self.report_id = Some(id.to_owned());
        self
    }

    /// An event a window asks the gateway to count. Only [`WINDOW_EVENTS`] exist, and the feature is a short
    /// token (`[a-z0-9._-]`), never free text. `None` when the request is not one of those.
    pub fn from_window(
        name: &str,
        feature: Option<&str>,
        success: bool,
        code: Option<&str>,
    ) -> Option<Self> {
        if !WINDOW_EVENTS.contains(&name) {
            return None;
        }
        let token = |s: &str| {
            (1..=64).contains(&s.len())
                && s.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
                })
        };
        if feature.is_some_and(|f| !token(f)) {
            return None;
        }
        let mut event = if success {
            Self::new(name)
        } else {
            Self::failure(name)
        };
        if let Some(f) = feature {
            event = event.feature(f);
        }
        if !success {
            event = event.code(code.unwrap_or("internal"));
        }
        Some(event)
    }

    /// The event as one line, which is also what makes it "the same" event within a run.
    pub fn line(&self) -> String {
        let mut line = self.name.clone();
        for part in [
            &self.feature,
            &self.command,
            &self.error_code,
            &self.report_id,
        ]
        .into_iter()
        .flatten()
        {
            line.push(' ');
            line.push_str(part);
        }
        if !self.success {
            line.push_str(" failed");
        }
        line
    }
}

/// What the owner and the window said. Everything but `enabled` is descriptive.
#[derive(Debug, Clone, Default)]
pub struct Settings {
    /// The owner agreed. Off by default.
    pub enabled: bool,
    /// The install id; only ever set while `enabled`.
    pub anonymous_id: Option<String>,
    /// `stable` or `insiders`.
    pub channel: String,
    /// The editor version.
    pub runtime_version: Option<String>,
    /// The operating system release.
    pub os_version: Option<String>,
    /// `local`, `ssh`, `wsl` or `container`.
    pub mode: Option<String>,
}

/// A POST of a JSON body. The gateway supplies the real one, tests a recording one.
pub struct Request {
    /// The full address.
    pub url: String,
    /// The JSON text.
    pub body: String,
}

/// Sends a request and forgets it: no queue and no retry, a lost event is only a missing count.
pub type Post = Arc<dyn Fn(Request) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

#[derive(Default)]
struct State {
    settings: Settings,
    seen: BTreeSet<String>,
    order: Vec<String>,
    sent: usize,
}

/// The telemetry of one gateway run.
pub struct Telemetry {
    url: Option<String>,
    version: String,
    session: String,
    post: Post,
    state: Mutex<State>,
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

/// A random 128-bit hex id.
pub fn random_id() -> String {
    let mut bytes = [0_u8; 16];
    if getrandom::fill(&mut bytes).is_err() {
        return "unknown".to_owned();
    }
    hex(&bytes)
}

/// `YYYY-MM-DDTHH:MM:SSZ` of a unix time (proleptic Gregorian, UTC).
pub fn rfc3339(secs: u64) -> String {
    let days = i64::try_from(secs / 86_400).unwrap_or(0);
    let rem = secs % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// The service takes strings of at most 128 bytes and refuses empty ones.
fn clip(value: &str) -> Option<&str> {
    let mut end = value.len().min(128);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    (end > 0).then(|| &value[..end])
}

impl Telemetry {
    /// `url` is the base address of the events service; `None` or an unusable address never sends.
    pub fn new(version: &str, url: Option<&str>, post: Post) -> Self {
        Self {
            url: service_address(url),
            version: version.to_owned(),
            session: random_id(),
            post,
            state: Mutex::new(State::default()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether the build has somewhere to send events to.
    pub fn has_address(&self) -> bool {
        self.url.is_some()
    }

    /// Whether anything can leave: the owner agreed and the build has an address.
    pub fn active(&self) -> bool {
        self.url.is_some() && self.lock().settings.enabled
    }

    /// The settings in force.
    pub fn settings(&self) -> Settings {
        self.lock().settings.clone()
    }

    /// Replaces the settings. Returns true when sending was just turned on. Turning it off forgets the install id.
    pub fn configure(&self, mut settings: Settings) -> bool {
        if !settings.enabled {
            settings.anonymous_id = None;
        }
        let mut state = self.lock();
        let turned_on = settings.enabled && !state.settings.enabled;
        state.settings = settings;
        turned_on
    }

    /// Every distinct event of this run, in order, consented or not (for a support report).
    pub fn seen(&self) -> Vec<String> {
        self.lock().order.clone()
    }

    /// The body of one event.
    pub fn body(&self, event: &Event, settings: &Settings) -> Value {
        let mut wire = Map::new();
        let mut put = |key: &str, value: Value| {
            wire.insert(key.to_owned(), value);
        };
        put("name", json!(event.name));
        if let Some(id) = settings.anonymous_id.as_deref().and_then(clip) {
            put("anonymous_id", json!(id));
        }
        put("version", json!(self.version));
        put("os", json!(std::env::consts::OS.replace("macos", "darwin")));
        put("arch", json!(std::env::consts::ARCH));
        put("interface", json!(INTERFACE));
        for (key, value) in [
            ("command", &event.command),
            ("feature", &event.feature),
            ("error_code", &event.error_code),
            ("report_id", &event.report_id),
        ] {
            if let Some(v) = value.as_deref().and_then(clip) {
                put(key, json!(v));
            }
        }
        if let Some(ms) = event.duration_ms {
            put("duration_ms", json!(ms));
        }
        put("success", json!(event.success));
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        put("occurred_at", json!(rfc3339(now)));
        put(
            "channel",
            json!(if settings.channel.is_empty() {
                "stable"
            } else {
                settings.channel.as_str()
            }),
        );
        for (key, value) in [
            ("os_version", &settings.os_version),
            ("runtime_version", &settings.runtime_version),
        ] {
            if let Some(v) = value.as_deref().and_then(clip) {
                put(key, json!(v));
            }
        }
        put("session_id", json!(self.session));
        json!({ "schema": 1, "events": [Value::Object(wire)] })
    }

    /// Counts the event once per run. The request to send, when the owner agreed and the build has an address.
    fn admit(&self, event: &Event) -> Option<Request> {
        let line = event.line();
        let settings = {
            let mut state = self.lock();
            if state.order.len() >= MAX_PER_RUN || !state.seen.insert(line.clone()) {
                return None;
            }
            state.order.push(line);
            if !state.settings.enabled || self.url.is_none() {
                return None;
            }
            state.sent += 1;
            state.settings.clone()
        };
        self.request(event, &settings)
    }

    /// Counts the event once per run; sends it when the owner agreed and the build has an address.
    pub fn record(&self, event: &Event) {
        if let Some(request) = self.admit(event)
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            handle.spawn((self.post)(request));
        }
    }

    /// Like `record`, but waits for the send (at most `wait`): the gateway is about to exit.
    pub async fn record_and_flush(&self, event: &Event, wait: std::time::Duration) {
        if let Some(request) = self.admit(event) {
            let _ = tokio::time::timeout(wait, (self.post)(request)).await;
        }
    }

    fn request(&self, event: &Event, settings: &Settings) -> Option<Request> {
        let base = self.url.as_deref()?;
        Some(Request {
            url: format!("{base}/v1/products/{PRODUCT}/events"),
            body: self.body(event, settings).to_string(),
        })
    }

    /// How many events were handed to the sender in this run.
    pub fn sent(&self) -> usize {
        self.lock().sent
    }

    /// The session id events and reports of this run carry.
    pub fn session(&self) -> &str {
        &self.session
    }
}

#[cfg(test)]
mod tests;
