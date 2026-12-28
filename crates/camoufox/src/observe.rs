//! What a tab reports on its own: console output, uncaught errors, dialogs, network requests, WebSockets, workers and
//! file choosers. Everything is kept in small bounded rings so a chatty page cannot grow memory; callers read the
//! rings on demand instead of polling the protocol.

use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::time::{Instant, SystemTime};

/// Entries kept per ring; the oldest are dropped first.
pub const RING: usize = 500;
/// Longest text kept for one entry field.
const FIELD: usize = 2000;

fn clip(s: &str) -> String {
    s.chars().take(FIELD).collect()
}

fn text(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

/// Header names whose values are credentials; they are never recorded.
fn secret_header(name: &str) -> bool {
    // Without separators: `x-api-key`, `apikey` and `X_Api_Key` are one name.
    let n: String = name
        .chars()
        .filter(|c| !matches!(c, '-' | '_'))
        .map(|c| c.to_ascii_lowercase())
        .collect();
    matches!(
        n.as_str(),
        "authorization" | "proxyauthorization" | "cookie" | "setcookie"
    ) || [
        "token",
        "secret",
        "apikey",
        "authkey",
        "password",
        "signature",
        "session",
    ]
    .iter()
    .any(|part| n.contains(part))
}

/// An address without its query and fragment, where sign-in codes, reset links and signatures travel.
fn bare_url(s: &str) -> &str {
    s.split(['?', '#']).next().unwrap_or_default()
}

/// `link`: `<address>; rel=…, <address>; …`. Every address loses its query and fragment; the parameters stay.
fn bare_links(value: &str) -> String {
    let mut out = String::new();
    let mut rest = value;
    while let Some(open) = rest.find('<') {
        let (before, from) = rest.split_at(open + 1);
        out.push_str(before);
        let end = from.find('>').unwrap_or(from.len());
        out.push_str(bare_url(&from[..end]));
        rest = &from[end..];
    }
    out.push_str(rest);
    out
}

/// A header value as it is recorded: addresses in it carry no query or fragment.
fn safe_value(name: &str, value: &str) -> String {
    let address = matches!(
        name,
        "location" | "content-location" | "referer" | "refresh"
    ) || ["http://", "https://", "/"]
        .iter()
        .any(|p| value.trim_start().starts_with(p));
    if name == "link" {
        clip(&bare_links(value))
    } else if address {
        clip(bare_url(value))
    } else {
        clip(value)
    }
}

/// Header list without credential-bearing headers and without the query of any address.
fn safe_headers(v: Option<&Value>) -> Value {
    let mut out = serde_json::Map::new();
    for h in v.and_then(Value::as_array).into_iter().flatten() {
        let name = text(h, "name").to_ascii_lowercase();
        if !name.is_empty() && !secret_header(&name) {
            let value = safe_value(&name, &text(h, "value"));
            out.insert(name, json!(value));
        }
    }
    Value::Object(out)
}

fn push<T>(ring: &mut VecDeque<T>, item: T) {
    if ring.len() >= RING {
        ring.pop_front();
    }
    ring.push_back(item);
}

/// A dialog that is open (or was just handled).
#[derive(Debug, Clone, PartialEq)]
pub struct DialogInfo {
    /// Protocol id used to answer it.
    pub id: String,
    /// `alert`, `confirm`, `prompt` or `beforeunload`.
    pub kind: String,
    /// The message the page showed.
    pub message: String,
}

/// The rings of one tab.
#[derive(Default)]
pub struct Observed {
    started: Option<Instant>,
    /// The wall-clock time of `started`.
    started_at: Option<SystemTime>,
    /// Console calls.
    pub console: VecDeque<Value>,
    /// Uncaught script errors.
    pub errors: VecDeque<Value>,
    /// Dialogs, with what was done about them.
    pub dialogs: VecDeque<Value>,
    /// Requests by id in arrival order (only the newest [`RING`] are kept).
    requests: VecDeque<String>,
    by_id: HashMap<String, Value>,
    inflight: usize,
    last_network: Option<Instant>,
    /// WebSocket lifecycle and frame metadata (payloads are not kept).
    pub sockets: VecDeque<Value>,
    /// Dedicated workers.
    pub workers: VecDeque<Value>,
    /// Dialogs currently open.
    pub open_dialogs: Vec<DialogInfo>,
    /// The page asked for a file chooser and nobody answered yet: `(execution context id, input element handle)`.
    pub file_chooser: Option<(String, String)>,
}

impl Observed {
    fn ms(&mut self) -> u64 {
        let start = *self.started.get_or_insert_with(|| {
            self.started_at = Some(SystemTime::now());
            Instant::now()
        });
        u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// When the `atMs` of the rings count from; `None` while nothing was recorded.
    pub fn started_at(&self) -> Option<SystemTime> {
        self.started_at
    }

    /// Requests that have been sent and not finished or failed.
    pub fn inflight(&self) -> usize {
        self.inflight
    }

    /// How long no network event arrived; `None` when none ever did.
    pub fn quiet_for(&self) -> Option<std::time::Duration> {
        self.last_network.map(|t| t.elapsed())
    }

    /// Requests in arrival order with everything recorded so far.
    pub fn requests(&self) -> Vec<Value> {
        self.requests
            .iter()
            .filter_map(|id| self.by_id.get(id).cloned())
            .collect()
    }

    /// Records one protocol event of the tab. Returns the dialog to answer when one opened.
    pub fn apply(&mut self, method: &str, p: &Value) -> Option<DialogInfo> {
        let at = self.ms();
        match method {
            "Runtime.console" => {
                let args: Vec<String> = p
                    .get("args")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .map(|o| match o.get("value") {
                                Some(Value::String(s)) => clip(s),
                                Some(v) => clip(&v.to_string()),
                                None => o
                                    .get("type")
                                    .and_then(Value::as_str)
                                    .unwrap_or("object")
                                    .to_owned(),
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                push(
                    &mut self.console,
                    json!({"atMs": at, "type": text(p, "type"), "text": clip(&args.join(" ")),
                           "url": p.pointer("/location/url").and_then(Value::as_str).map(clip),
                           "line": p.pointer("/location/lineNumber")}),
                );
            }
            "Page.uncaughtError" => push(
                &mut self.errors,
                json!({"atMs": at, "message": clip(&text(p, "message")), "stack": clip(&text(p, "stack"))}),
            ),
            "Page.dialogOpened" => {
                let info = DialogInfo {
                    id: text(p, "dialogId"),
                    kind: text(p, "type"),
                    message: clip(&text(p, "message")),
                };
                self.open_dialogs.push(info.clone());
                push(
                    &mut self.dialogs,
                    json!({"atMs": at, "id": info.id, "type": info.kind, "message": info.message, "state": "open"}),
                );
                return Some(info);
            }
            "Page.dialogClosed" => {
                let id = text(p, "dialogId");
                self.open_dialogs.retain(|d| d.id != id);
                for d in &mut self.dialogs {
                    if d["id"] == json!(id) {
                        d["state"] = json!("closed");
                    }
                }
            }
            "Page.fileChooserOpened" => {
                self.file_chooser = p
                    .pointer("/element/objectId")
                    .and_then(Value::as_str)
                    .map(|o| (text(p, "executionContextId"), o.to_owned()));
            }
            "Network.requestWillBeSent" => {
                self.inflight += 1;
                self.last_network = Some(Instant::now());
                let id = text(p, "requestId");
                if self.requests.len() >= RING
                    && let Some(old) = self.requests.pop_front()
                {
                    self.by_id.remove(&old);
                }
                self.requests.push_back(id.clone());
                self.by_id.insert(
                    id.clone(),
                    json!({"id": id, "atMs": at, "method": text(p, "method"), "url": clip(&text(p, "url")),
                           "cause": text(p, "cause"), "redirectedFrom": p.get("redirectedFrom"),
                           "requestHeaders": safe_headers(p.get("headers")),
                           "hasPostData": p.get("postData").is_some()}),
                );
            }
            "Network.responseReceived" => {
                self.last_network = Some(Instant::now());
                let id = text(p, "requestId");
                if let Some(e) = self.by_id.get_mut(&id) {
                    e["status"] = p.get("status").cloned().unwrap_or(Value::Null);
                    e["statusText"] = json!(clip(&text(p, "statusText")));
                    e["fromCache"] = p.get("fromCache").cloned().unwrap_or(Value::Null);
                    e["remoteIp"] = p.get("remoteIPAddress").cloned().unwrap_or(Value::Null);
                    e["protocolTiming"] = p.get("timing").cloned().unwrap_or(Value::Null);
                    e["responseHeaders"] = safe_headers(p.get("headers"));
                    e["responseAtMs"] = json!(at);
                }
            }
            "Network.requestFinished" => {
                self.inflight = self.inflight.saturating_sub(1);
                self.last_network = Some(Instant::now());
                let id = text(p, "requestId");
                if let Some(e) = self.by_id.get_mut(&id) {
                    e["finished"] = json!(true);
                    e["finishedAtMs"] = json!(at);
                    e["transferSize"] = p.get("transferSize").cloned().unwrap_or(Value::Null);
                    e["bodySize"] = p.get("encodedBodySize").cloned().unwrap_or(Value::Null);
                    e["protocol"] = p.get("protocolVersion").cloned().unwrap_or(Value::Null);
                }
            }
            "Network.requestFailed" => {
                self.inflight = self.inflight.saturating_sub(1);
                self.last_network = Some(Instant::now());
                let id = text(p, "requestId");
                if let Some(e) = self.by_id.get_mut(&id) {
                    e["failed"] = json!(text(p, "errorCode"));
                    e["finishedAtMs"] = json!(at);
                }
            }
            "Page.webSocketCreated" => push(
                &mut self.sockets,
                json!({"atMs": at, "event": "created", "socket": text(p, "wsid"), "url": clip(&text(p, "requestURL"))}),
            ),
            "Page.webSocketOpened" => push(
                &mut self.sockets,
                json!({"atMs": at, "event": "opened", "socket": text(p, "wsid"), "url": clip(&text(p, "effectiveURL"))}),
            ),
            "Page.webSocketClosed" => push(
                &mut self.sockets,
                json!({"atMs": at, "event": "closed", "socket": text(p, "wsid"), "error": clip(&text(p, "error"))}),
            ),
            "Page.webSocketFrameSent" | "Page.webSocketFrameReceived" => push(
                &mut self.sockets,
                json!({"atMs": at, "event": if method.ends_with("Sent") { "frameSent" } else { "frameReceived" },
                       "socket": text(p, "wsid"), "opcode": p.get("opcode"),
                       "bytes": p.get("data").and_then(Value::as_str).map_or(0, str::len)}),
            ),
            "Page.workerCreated" => push(
                &mut self.workers,
                json!({"atMs": at, "event": "created", "worker": text(p, "workerId"), "url": clip(&text(p, "url"))}),
            ),
            "Page.workerDestroyed" => push(
                &mut self.workers,
                json!({"atMs": at, "event": "destroyed", "worker": text(p, "workerId")}),
            ),
            _ => {}
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_state_tracks_inflight_and_never_keeps_credentials() {
        let mut o = Observed::default();
        o.apply(
            "Network.requestWillBeSent",
            &json!({"requestId": "1", "method": "GET", "url": "https://a.test/x",
                "headers": [{"name": "Authorization", "value": "Bearer s3cr3t"}, {"name": "Accept", "value": "*/*"},
                            {"name": "X-Custom-Token", "value": "t"}, {"name": "Cookie", "value": "a=b"},
                            {"name": "apikey", "value": "k3y-1"}, {"name": "X-ApiKey", "value": "k3y-2"},
                            {"name": "x-auth-key", "value": "k3y-3"}, {"name": "X_Password", "value": "k3y-4"},
                            {"name": "X-Amz-Signature", "value": "k3y-5"}]}),
        );
        assert_eq!(o.inflight(), 1);
        o.apply(
            "Network.responseReceived",
            &json!({"requestId": "1", "status": 200, "statusText": "OK",
                "headers": [{"name": "Set-Cookie", "value": "sid=1"}, {"name": "Content-Type", "value": "text/html"},
                            {"name": "X-Session-Id", "value": "k3y-6"}]}),
        );
        o.apply(
            "Network.requestFinished",
            &json!({"requestId": "1", "transferSize": 10, "encodedBodySize": 5}),
        );
        assert_eq!(o.inflight(), 0);
        let all = o.requests();
        assert_eq!(all.len(), 1);
        let dump = all[0].to_string();
        assert!(
            !dump.contains("s3cr3t")
                && !dump.contains("sid=1")
                && !dump.contains("a=b")
                && !dump.contains("k3y-"),
            "{dump}"
        );
        assert_eq!(all[0]["requestHeaders"]["accept"], "*/*");
        assert_eq!(all[0]["responseHeaders"]["content-type"], "text/html");
        assert_eq!(all[0]["status"], 200);
    }

    #[test]
    fn addresses_in_headers_lose_their_query_and_fragment() {
        let kept = |name: &str, value: &str| {
            let headers = json!([{"name": name, "value": value}]);
            safe_headers(Some(&headers))[name.to_ascii_lowercase()]
                .as_str()
                .unwrap()
                .to_owned()
        };
        for (name, value, want) in [
            ("Location", "https://a.test/cb?code=S3", "https://a.test/cb"),
            ("location", "?code=S3", ""),
            ("Location", "/in#access_token=S3", "/in"),
            ("Content-Location", "x?sig=S3", "x"),
            (
                "Referer",
                "https://a.test/reset?t=S3",
                "https://a.test/reset",
            ),
            (
                "Refresh",
                "0; url=https://a.test/n?t=S3",
                "0; url=https://a.test/n",
            ),
            (
                "Link",
                "<https://a.test/1?s=S3>; rel=preload, </2#S3>; rel=\"next\"",
                "<https://a.test/1>; rel=preload, </2>; rel=\"next\"",
            ),
            (
                "X-Next-Page",
                "https://a.test/p?cursor=S3",
                "https://a.test/p",
            ),
            ("Accept", "text/html;q=0.9, */*", "text/html;q=0.9, */*"),
        ] {
            assert_eq!(kept(name, value), want, "{name}: {value}");
        }
    }

    #[test]
    fn rings_are_bounded_and_dialogs_are_reported_for_an_answer() {
        let mut o = Observed::default();
        for i in 0..(RING + 50) {
            o.apply(
                "Page.uncaughtError",
                &json!({"message": format!("e{i}"), "stack": ""}),
            );
            o.apply(
                "Network.requestWillBeSent",
                &json!({"requestId": i.to_string(), "method": "GET", "url": "u"}),
            );
        }
        assert_eq!(o.errors.len(), RING);
        assert_eq!(o.requests().len(), RING);
        assert_eq!(o.errors.front().unwrap()["message"], "e50");
        let d = o
            .apply(
                "Page.dialogOpened",
                &json!({"dialogId": "d1", "type": "confirm", "message": "sure?"}),
            )
            .expect("a dialog to answer");
        assert_eq!(d.kind, "confirm");
        assert_eq!(o.open_dialogs.len(), 1);
        o.apply("Page.dialogClosed", &json!({"dialogId": "d1"}));
        assert!(o.open_dialogs.is_empty());
        assert_eq!(o.dialogs.back().unwrap()["state"], "closed");
    }
}
