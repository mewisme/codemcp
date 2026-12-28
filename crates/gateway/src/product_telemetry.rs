//! Product telemetry and the support report, as the gateway runs them (see `codemcp-telemetry`). Owner-only IPC
//! methods `telemetry.*`; there is no tool, resource or MCP alias for any of it. Events carry codes only. The
//! report is built from metadata the gateway already keeps (counts, tool names, categories, outcomes, timings),
//! shown to the owner before it is sent, and sent only on the owner's say-so.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError, Weak},
    time::Duration,
};

use base64::Engine as _;
use codemcp_protocol::{ErrorCode, ProtocolError};
use codemcp_telemetry::{Event, Post, ReportFile, Settings, Telemetry};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Remembers the last state of each link the gateway watches (a tunnel, the lease) and turns a change into an event:
/// `background.completed` with `feature` = `<link>.<state>`. Only states worth a count produce one.
#[derive(Default)]
pub struct StateWatch {
    seen: HashMap<String, String>,
}

/// `authFailed` and `auth_failed` are the same state to the service.
fn snake(state: &str) -> String {
    let mut out = String::new();
    for c in state.chars() {
        if c.is_ascii_uppercase() {
            out.push('_');
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}

impl StateWatch {
    /// The event for `link` having moved to `state`, when it is one worth counting and it changed.
    pub fn observe(&mut self, link: &str, state: &str) -> Option<Event> {
        let state = snake(state);
        if self.seen.insert(link.to_owned(), state.clone()).as_deref() == Some(state.as_str()) {
            return None;
        }
        let feature = format!("{link}.{state}");
        let name = "background.completed";
        match (link, state.as_str()) {
            (l, "ready" | "connected") if l.starts_with("tunnel.") => {
                Some(Event::new(name).feature(&feature))
            }
            (l, "failed" | "auth_failed" | "retrying" | "reconnecting")
                if l.starts_with("tunnel.") =>
            {
                Some(Event::failure(name).feature(&feature).code("unavailable"))
            }
            ("lease", "blocked") => Some(Event::failure(name).feature(&feature).code("conflict")),
            _ => None,
        }
    }
}

/// Looks at the tunnels and the lease every few seconds and counts what changed. Ends when the gateway is gone.
pub async fn watch(hub: Weak<crate::hub::Hub>, every: Duration) {
    let mut seen = StateWatch::default();
    loop {
        tokio::time::sleep(every).await;
        let Some(hub) = hub.upgrade() else {
            return;
        };
        let mut states: Vec<(&str, String)> = Vec::new();
        if let Some(cf) = hub.cloudflare_manager() {
            let s = cf.status().await;
            for (slot, link) in [
                ("named", "tunnel.named"),
                ("quick", "tunnel.quick"),
                ("oauthQuick", "tunnel.oauth_quick"),
            ] {
                if let Some(state) = s[slot]["state"].as_str() {
                    states.push((link, state.to_owned()));
                }
            }
        }
        if let Some(t) = hub.tunnel_manager()
            && let Some(state) = t.status()["state"].as_str()
        {
            states.push(("tunnel.openai", state.to_owned()));
        }
        if let Ok(lease) = hub.lease() {
            let state = serde_json::to_value(lease.state)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned));
            if let Some(state) = state {
                states.push(("lease", state));
            }
        }
        for (link, state) in states {
            if let Some(event) = seen.observe(link, &state) {
                hub.telemetry.events.record(&event);
            }
        }
    }
}

/// A report that was built and not yet sent.
struct Pending {
    bundle_id: String,
    zip: Vec<u8>,
}

/// The gateway's telemetry: the events of this run and the report waiting for the owner's decision.
pub struct ProductTelemetry {
    /// The events of this run.
    pub events: Telemetry,
    reports_url: Option<String>,
    pending: Mutex<Option<Pending>>,
}

fn bad(message: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, message)
}

fn post() -> Post {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .ok();
    Arc::new(move |request| {
        let client = client.clone();
        Box::pin(async move {
            let Some(client) = client else { return };
            // No queue and no retry: a lost event is only a missing count.
            let _ = client
                .post(request.url)
                .header("content-type", "application/json")
                .body(request.body)
                .send()
                .await;
        })
    })
}

/// The tool name a report may carry: names of dynamic tools hold the user's server and tool names.
fn reported_tool(tool: Option<&Value>) -> Value {
    match tool.and_then(Value::as_str) {
        Some(t) if codemcp_mcp::is_dynamic_name(t) => json!("mcp"),
        Some(t) => json!(t),
        None => Value::Null,
    }
}

fn text(p: &Value, key: &str, max: usize) -> Result<Option<String>, ProtocolError> {
    match p.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.len() <= max && !s.contains('\0') => Ok(Some(s.clone())),
        Some(_) => Err(bad(&format!("{key} must be text of at most {max} bytes"))),
    }
}

impl ProductTelemetry {
    /// Builds the telemetry with the addresses baked into this build (`None` when there are none).
    pub fn new() -> Self {
        Self::with(
            codemcp_telemetry::EVENTS_URL,
            codemcp_telemetry::REPORTS_URL,
            post(),
        )
    }

    /// Builds it with explicit addresses and sender (tests).
    pub fn with(events: Option<&str>, reports: Option<&str>, sender: Post) -> Self {
        Self {
            events: Telemetry::new(crate::VERSION, events, sender),
            reports_url: codemcp_telemetry::service_address(reports),
            pending: Mutex::new(None),
        }
    }

    /// Whether telemetry is on and what this build can send.
    pub(crate) fn availability(&self) -> Value {
        json!({
            "enabled": self.events.settings().enabled,
            "eventsAvailable": self.events.has_address(),
            "reportsAvailable": self.reports_url.is_some(),
        })
    }

    /// `telemetry.configure`: the owner's choice and what the window knows about itself. Only the keys below exist.
    pub fn configure(&self, p: &Value) -> Result<Value, ProtocolError> {
        if let Some(k) = p.as_object().and_then(|o| {
            o.keys().find(|k| {
                !matches!(
                    k.as_str(),
                    "enabled" | "anonymousId" | "channel" | "runtimeVersion" | "osVersion" | "mode"
                )
            })
        }) {
            return Err(bad(&format!("unknown telemetry setting `{k}`")));
        }
        let enabled = match p.get("enabled") {
            Some(Value::Bool(b)) => *b,
            _ => return Err(bad("enabled must be true or false")),
        };
        let channel = text(p, "channel", 16)?.unwrap_or_else(|| "stable".to_owned());
        if !matches!(channel.as_str(), "stable" | "insiders") {
            return Err(bad("channel must be stable or insiders"));
        }
        let mode = text(p, "mode", 16)?;
        if mode
            .as_deref()
            .is_some_and(|m| !matches!(m, "local" | "ssh" | "wsl" | "container"))
        {
            return Err(bad("mode must be local, ssh, wsl or container"));
        }
        let anonymous_id = text(p, "anonymousId", 64)?;
        if anonymous_id.as_deref().is_some_and(|id| {
            id.is_empty() || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        }) {
            return Err(bad("anonymousId must be a hex id"));
        }
        let turned_on = self.events.configure(Settings {
            enabled,
            anonymous_id,
            channel,
            runtime_version: text(p, "runtimeVersion", 64)?,
            os_version: text(p, "osVersion", 64)?,
            mode: mode.clone(),
        });
        if turned_on {
            self.events
                .record(&Event::new("runtime.started").feature(mode.as_deref().unwrap_or("local")));
        }
        Ok(self.availability())
    }

    /// `telemetry.record`: an event only the window can know about. Anything outside the allowed names is refused.
    pub fn record_from_window(&self, p: &Value) -> Result<Value, ProtocolError> {
        let name = text(p, "name", 64)?.ok_or_else(|| bad("name is required"))?;
        let feature = text(p, "feature", 64)?;
        let code = text(p, "code", 32)?;
        let success = !matches!(p.get("success"), Some(Value::Bool(false)));
        let event = Event::from_window(&name, feature.as_deref(), success, code.as_deref())
            .ok_or_else(|| bad("this event cannot be recorded"))?;
        self.events.record(&event);
        Ok(json!({}))
    }

    /// The call of a tool finished. The tool names are the gateway's own closed list.
    pub fn operation(
        &self,
        tool: &str,
        category: &str,
        outcome: Result<(), ErrorCode>,
        took: Duration,
    ) {
        let ms = u64::try_from(took.as_millis()).unwrap_or(u64::MAX);
        let event = match outcome {
            Ok(()) => Event::new("operation.completed"),
            Err(code) => {
                Event::failure("operation.completed").code(codemcp_telemetry::code_of(code))
            }
        };
        self.events
            .record(&event.command(tool).feature(category).duration_ms(ms));
    }

    /// An approval prompt was shown and answered. `outcome` is `Ok(())` for an allow.
    pub fn approval(&self, category: &str, outcome: Result<(), &ProtocolError>) {
        self.events
            .record(&Event::new("approval.requested").feature(category));
        let resolved = match outcome {
            Ok(()) => Event::new("approval.resolved"),
            Err(e) if e.code == ErrorCode::DeadlineExceeded || e.message.contains("timed out") => {
                Event::failure("approval.resolved").code("timeout")
            }
            Err(e) => Event::failure("approval.resolved").code(codemcp_telemetry::code_of(e.code)),
        };
        self.events.record(&resolved.feature(category));
    }

    /// The gateway is about to exit.
    pub async fn stopped(&self) {
        let mode = self
            .events
            .settings()
            .mode
            .unwrap_or_else(|| "local".to_owned());
        self.events
            .record_and_flush(
                &Event::new("runtime.stopped").feature(&mode),
                Duration::from_secs(2),
            )
            .await;
    }

    /// `telemetry.report.build`: the files of a report and the zip they make. Nothing leaves.
    pub fn build_report(
        &self,
        p: &Value,
        audit: &Value,
        metrics: &Value,
    ) -> Result<Value, ProtocolError> {
        let description = text(p, "description", 2000)?.unwrap_or_default();
        let settings = self.events.settings();
        let bundle_id = codemcp_telemetry::random_id();
        let rows: Vec<Value> = audit
            .get("events")
            .and_then(Value::as_array)
            .map(|events| {
                events
                    .iter()
                    .map(|e| {
                        json!({
                            "atUnixMs": e.get("atUnixMs"), "tool": reported_tool(e.get("tool")), "category": e.get("category"),
                            "approval": e.get("approval"), "mode": e.get("mode"), "outcome": e.get("outcome"),
                            "durationMs": e.get("durationMs"),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let manifest = json!({
            "schema": 1,
            "bundleId": bundle_id,
            "createdAt": codemcp_telemetry::rfc3339(now),
            "product": codemcp_telemetry::PRODUCT,
            "interface": codemcp_telemetry::INTERFACE,
            "version": crate::VERSION,
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "osVersion": settings.os_version,
            "channel": settings.channel,
            "runtimeVersion": settings.runtime_version,
            "mode": settings.mode,
            "sessionId": self.events.session(),
            "description": description,
            "contents": "Counts, tool names, categories, outcomes and timings only. No file content, paths, arguments, URLs, names or secrets.",
        });
        let pretty = |v: &Value| serde_json::to_string_pretty(v).unwrap_or_default();
        let mut files = vec![
            ("manifest.json", pretty(&manifest)),
            (
                "calls.json",
                pretty(&json!({"metrics": metrics, "recent": rows})),
            ),
            ("events.txt", self.events.seen().join("\n")),
        ];
        files.retain(|(_, t)| t.len() <= 200_000);
        let zip = codemcp_telemetry::zip_stored(
            &files
                .iter()
                .map(|(n, t)| ReportFile {
                    name: (*n).to_owned(),
                    data: t.clone().into_bytes(),
                })
                .collect::<Vec<_>>(),
        )
        .ok_or_else(|| ProtocolError::new(ErrorCode::Internal, "the report is too large"))?;
        let out = json!({
            "bundleId": bundle_id,
            "sizeBytes": zip.len(),
            "reportsAvailable": self.reports_url.is_some(),
            "files": files.iter().map(|(n, t)| json!({"name": n, "text": t})).collect::<Vec<_>>(),
            "zipBase64": base64::engine::general_purpose::STANDARD.encode(&zip),
        });
        *self.pending.lock().unwrap_or_else(PoisonError::into_inner) =
            Some(Pending { bundle_id, zip });
        Ok(out)
    }

    /// `telemetry.report.send`: uploads the report that was built and shown, once.
    pub async fn send_report(&self, p: &Value) -> Result<Value, ProtocolError> {
        let id = text(p, "bundleId", 64)?.ok_or_else(|| bad("bundleId is required"))?;
        let Some(base) = self.reports_url.clone() else {
            return Err(ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                "sending a report is not available in this build",
            ));
        };
        let pending = {
            let mut slot = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
            match slot.take() {
                Some(pending) if pending.bundle_id == id => pending,
                other => {
                    *slot = other;
                    return Err(bad(
                        "this report is not the one that was built; build it again",
                    ));
                }
            }
        };
        let settings = self.events.settings();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "no HTTP client"))?;
        let digest = Sha256::digest(&pending.zip)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let mut request = client
            .post(format!(
                "{base}/v1/products/{}/reports",
                codemcp_telemetry::PRODUCT
            ))
            .header("content-type", "application/zip")
            .header("content-length", pending.zip.len())
            .header("idempotency-key", &pending.bundle_id)
            .header("x-content-sha256", digest)
            .header("x-version", crate::VERSION)
            .header("x-os", std::env::consts::OS)
            .header("x-arch", std::env::consts::ARCH);
        if let Some(id) = &settings.anonymous_id {
            request = request.header("x-anonymous-id", id);
        }
        if let Some(v) = &settings.os_version {
            request = request.header("x-os-version", v);
        }
        let bundle_id = pending.bundle_id.clone();
        let sent = request.body(pending.zip).send().await;
        let ok = matches!(&sent, Ok(r) if r.status().is_success());
        let event = if ok {
            Event::new("report.sent")
        } else {
            Event::failure("report.sent").code("unavailable")
        };
        self.events.record(&event.report(&bundle_id));
        if ok {
            Ok(json!({"sent": true, "bundleId": bundle_id}))
        } else {
            Err(ProtocolError::new(
                ErrorCode::TransportUnavailable,
                "the report could not be sent",
            ))
        }
    }
}

impl Default for ProductTelemetry {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quiet() -> ProductTelemetry {
        ProductTelemetry::with(None, None, Arc::new(|_| Box::pin(async {})))
    }

    #[test]
    fn a_build_with_empty_addresses_offers_neither_events_nor_reports() {
        let t = ProductTelemetry::with(Some(""), Some(""), Arc::new(|_| Box::pin(async {})));
        let a = t.availability();
        assert_eq!(a["eventsAvailable"], false);
        assert_eq!(a["reportsAvailable"], false);
    }

    #[test]
    fn configure_rejects_unknown_keys_and_bad_values() {
        let t = quiet();
        assert!(
            t.configure(&json!({"enabled": true, "path": "C:/x"}))
                .is_err()
        );
        assert!(t.configure(&json!({"enabled": "yes"})).is_err());
        assert!(t.configure(&json!({})).is_err());
        assert!(
            t.configure(&json!({"enabled": true, "channel": "nightly"}))
                .is_err()
        );
        assert!(
            t.configure(&json!({"enabled": true, "mode": "cloud"}))
                .is_err()
        );
        assert!(
            t.configure(&json!({"enabled": true, "anonymousId": "../x"}))
                .is_err()
        );
        assert!(
            t.configure(&json!({"enabled": true, "anonymousId": "ab12-cd"}))
                .is_ok()
        );
    }

    #[test]
    fn a_link_that_changes_is_counted_once_and_only_when_it_matters() {
        let mut w = StateWatch::default();
        assert_eq!(
            w.observe("tunnel.named", "connecting").map(|e| e.line()),
            None
        );
        assert_eq!(
            w.observe("tunnel.named", "ready").map(|e| e.line()),
            Some("background.completed tunnel.named.ready".to_owned())
        );
        assert_eq!(w.observe("tunnel.named", "ready").map(|e| e.line()), None);
        let down = w.observe("tunnel.openai", "authFailed").unwrap().line();
        assert!(
            down.contains("tunnel.openai.auth_failed") && down.contains("unavailable"),
            "{down}"
        );
        // A deactivated window is a resting state, a blocked lease is a failure.
        assert!(w.observe("lease", "active").is_none());
        assert!(w.observe("lease", "none").is_none());
        let blocked = w.observe("lease", "blocked").unwrap().line();
        assert!(
            blocked.contains("lease.blocked") && blocked.contains("conflict"),
            "{blocked}"
        );
    }

    #[test]
    fn the_window_cannot_record_the_gateways_events() {
        let t = quiet();
        assert!(
            t.record_from_window(&json!({"name": "operation.completed"}))
                .is_err()
        );
        assert!(
            t.record_from_window(&json!({"name": "install.completed", "feature": "win32-x64"}))
                .is_ok()
        );
        assert_eq!(
            t.events.seen(),
            vec!["install.completed win32-x64".to_owned()]
        );
    }

    #[test]
    fn a_report_holds_metadata_only() {
        let t = quiet();
        t.events.record(&Event::new("runtime.started"));
        let audit = json!({"events": [{
            "atUnixMs": 1, "tool": "read_file", "category": "read", "approval": "none", "mode": "ask", "outcome": "ok",
            "durationMs": 3, "principal": "someone", "operationId": "op-1", "argsFingerprint": "print-1", "agentId": "agent-1",
        }]});
        let out = t
            .build_report(
                &json!({"description": "it broke"}),
                &audit,
                &json!({"total": 1}),
            )
            .unwrap();
        let all: String = out["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["text"].as_str().unwrap())
            .collect();
        // None of these can occur by chance in the random hex ids of a report.
        for leaked in ["someone", "op-1", "print-1", "agent-1"] {
            assert!(!all.contains(leaked), "{leaked} must not be in the report");
        }
        assert!(
            all.contains("read_file")
                && all.contains("it broke")
                && all.contains("runtime.started")
        );
        assert!(out["sizeBytes"].as_u64().unwrap() > 0);
    }

    /// Serves `n` requests on a local port and returns what each one sent (head and body as lossy text, body bytes too).
    async fn serve(n: usize) -> (String, tokio::task::JoinHandle<Vec<(String, Vec<u8>)>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let mut seen = Vec::new();
            for _ in 0..n {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut data = Vec::new();
                let mut chunk = [0_u8; 4096];
                let (head_end, length) = loop {
                    let read = socket.read(&mut chunk).await.unwrap();
                    data.extend_from_slice(&chunk[..read]);
                    if let Some(at) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&data[..at]).to_lowercase();
                        let length = head
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length: "))
                            .and_then(|v| v.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if data.len() >= at + 4 + length {
                            break (at + 4, length);
                        }
                    }
                    assert!(read > 0, "the client closed early");
                };
                socket
                    .write_all(
                        b"HTTP/1.1 202 Accepted\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
                    )
                    .await
                    .unwrap();
                seen.push((
                    String::from_utf8_lossy(&data[..head_end]).into_owned(),
                    data[head_end..head_end + length].to_vec(),
                ));
            }
            seen
        });
        (base, task)
    }

    #[tokio::test]
    async fn an_event_and_a_report_reach_the_service_in_the_agreed_shape() {
        let (base, server) = serve(3).await;
        let t = ProductTelemetry::with(Some(&base), Some(&base), post());
        let on = json!({"enabled": true, "anonymousId": "ab12-cd34", "channel": "insiders", "mode": "wsl", "runtimeVersion": "1.97.0", "osVersion": "10.0.26200"});
        t.configure(&on).unwrap();
        t.operation(
            "read_file",
            "read",
            Err(ErrorCode::NotActive),
            Duration::from_millis(5),
        );
        let built = t
            .build_report(&json!({}), &json!({"events": []}), &json!({}))
            .unwrap();
        let id = built["bundleId"].as_str().unwrap().to_owned();
        t.send_report(&json!({"bundleId": id})).await.unwrap();
        let seen = tokio::time::timeout(Duration::from_secs(10), server)
            .await
            .unwrap()
            .unwrap();

        let events: Vec<_> = seen
            .iter()
            .filter(|(head, _)| head.contains("/events"))
            .collect();
        assert_eq!(events.len(), 2, "runtime.started and the failed call");
        assert!(
            events[0].0.starts_with("POST /v1/products/codemcp/events "),
            "{}",
            events[0].0
        );
        let bodies: Vec<Value> = events
            .iter()
            .map(|(_, b)| serde_json::from_slice(b).unwrap())
            .collect();
        let call = bodies
            .iter()
            .find(|b| b["events"][0]["name"] == "operation.completed")
            .unwrap();
        let wire = &call["events"][0];
        assert_eq!(
            (
                wire["interface"].as_str(),
                wire["channel"].as_str(),
                wire["command"].as_str(),
                wire["feature"].as_str(),
                wire["error_code"].as_str(),
                wire["success"].as_bool(),
                wire["duration_ms"].as_u64()
            ),
            (
                Some("vscode"),
                Some("insiders"),
                Some("read_file"),
                Some("read"),
                Some("not_active"),
                Some(false),
                Some(5)
            ),
        );
        assert_eq!(wire["anonymous_id"], "ab12-cd34");
        assert!(
            bodies
                .iter()
                .any(|b| b["events"][0]["name"] == "runtime.started"
                    && b["events"][0]["feature"] == "wsl")
        );

        let (head, body) = seen.iter().find(|(h, _)| h.contains("/reports")).unwrap();
        let head = head.to_lowercase();
        assert!(
            head.starts_with("post /v1/products/codemcp/reports "),
            "{head}"
        );
        for expected in [
            "content-type: application/zip",
            &format!("idempotency-key: {id}"),
            "x-anonymous-id: ab12-cd34",
            "x-os-version: 10.0.26200",
            "x-content-sha256: ",
        ] {
            assert!(head.contains(expected), "{expected} in {head}");
        }
        assert_eq!(&body[..4], b"PK\x03\x04", "the body is the zip");
    }

    #[tokio::test]
    async fn a_report_goes_only_with_its_own_id_and_an_address() {
        let t = quiet();
        let built = t
            .build_report(&json!({}), &json!({"events": []}), &json!({}))
            .unwrap();
        let id = built["bundleId"].as_str().unwrap().to_owned();
        let e = t.send_report(&json!({"bundleId": id})).await.unwrap_err();
        assert_eq!(
            e.code,
            ErrorCode::UnsupportedCapability,
            "a build without an address cannot send"
        );
        let wrong = t
            .send_report(&json!({"bundleId": "deadbeef"}))
            .await
            .unwrap_err();
        assert_eq!(wrong.code, ErrorCode::UnsupportedCapability);
    }
}
