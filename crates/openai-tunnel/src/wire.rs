//! Serde types and pure helpers for the tunnel wire protocol (see `fixtures/SOURCE.md` for the pinned revision).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::time::Duration;

/// `X-Tunnel-Client-Wire-Protocol-Version` value this client implements.
pub const WIRE_PROTOCOL_VERSION: &str = "2026-08-25";

/// Response headers the control plane accepts (case-insensitive).
pub const RESPONSE_HEADER_ALLOWLIST: [&str; 6] = [
    "content-type",
    "mcp-session-id",
    "mcp-protocol-version",
    "last-event-id",
    "access-control-expose-headers",
    "www-authenticate",
];

/// One entry of a poll response, after discriminating on `command_type`.
#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    /// A raw JSON-RPC request or notification for the MCP server.
    JsonRpc(Polled, Value),
    /// Close the MCP session named by the `Mcp-Session-Id` header.
    SessionTermination(Polled),
}

/// Fields common to every command.
#[derive(Debug, Clone, PartialEq)]
pub struct Polled {
    /// Opaque correlation id, echoed in the response body.
    pub request_id: String,
    /// Opaque routing token, echoed only as the `X-Tunnel-Shard-Token` header.
    pub shard_token: String,
    /// Logical channel; `main` when absent.
    pub channel: String,
    /// Valid relative `response_timeout`; `None` means legacy no-deadline (also for malformed values).
    pub response_timeout: Option<Duration>,
    /// Multi-valued request headers, names lower-cased.
    pub headers: BTreeMap<String, Vec<String>>,
}

impl Polled {
    /// First value of a header (name must be lower-case).
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(name)
            .and_then(|v| v.first())
            .map(String::as_str)
    }
}

/// Outcome of decoding one poll item.
#[derive(Debug, PartialEq)]
pub enum Decoded {
    /// A command we understand.
    Command(Command),
    /// Unknown `command_type` (logged by id only, never reinterpreted) or a structurally unusable item.
    Skipped {
        /// Opaque id when one could be read.
        request_id: Option<String>,
        /// Static reason, safe to log.
        reason: &'static str,
    },
}

/// Decodes a poll body. Unknown fields are ignored; unknown command types are skipped, never treated as JSON-RPC.
pub fn decode_poll(body: &[u8]) -> Result<Vec<Decoded>, serde_json::Error> {
    #[derive(Deserialize)]
    struct List {
        commands: Vec<Value>,
    }
    let list: List = serde_json::from_slice(body)?;
    Ok(list.commands.into_iter().map(decode_command).collect())
}

fn text(m: &Map<String, Value>, k: &str) -> Option<String> {
    m.get(k).and_then(Value::as_str).map(str::to_owned)
}

fn decode_command(v: Value) -> Decoded {
    let Value::Object(m) = v else {
        return Decoded::Skipped {
            request_id: None,
            reason: "not an object",
        };
    };
    let request_id = text(&m, "request_id");
    let (Some(rid), Some(shard)) = (request_id.clone(), text(&m, "shard_token")) else {
        return Decoded::Skipped {
            request_id,
            reason: "missing request_id or shard_token",
        };
    };
    let mut headers: BTreeMap<String, Vec<String>> = BTreeMap::new();
    if let Some(Value::Object(h)) = m.get("headers") {
        for (k, v) in h {
            let vals: Vec<String> = match v {
                Value::Array(a) => a
                    .iter()
                    .filter_map(|x| x.as_str().map(str::to_owned))
                    .collect(),
                Value::String(s) => vec![s.clone()],
                _ => Vec::new(),
            };
            headers
                .entry(k.to_ascii_lowercase())
                .or_default()
                .extend(vals);
        }
    }
    let polled = Polled {
        request_id: rid.clone(),
        shard_token: shard,
        channel: text(&m, "channel").unwrap_or_else(|| "main".to_owned()),
        response_timeout: m
            .get("response_timeout")
            .and_then(Value::as_str)
            .and_then(parse_timeout),
        headers,
    };
    match m
        .get("command_type")
        .and_then(Value::as_str)
        .unwrap_or("jsonrpc")
    {
        "jsonrpc" => match m.get("jsonrpc") {
            Some(j @ Value::Object(_)) => Decoded::Command(Command::JsonRpc(polled, j.clone())),
            _ => Decoded::Skipped {
                request_id: Some(rid),
                reason: "jsonrpc command without payload",
            },
        },
        "session_termination" => Decoded::Command(Command::SessionTermination(polled)),
        _ => Decoded::Skipped {
            request_id: Some(rid),
            reason: "unknown command_type",
        },
    }
}

/// Parses `^[0-9]+(ns|us|ms|s|m|h)$`. Anything else (fractions, signs, spaces, compounds, unknown units, overflow)
/// is `None`, which the protocol defines as "fail open to legacy no-deadline".
pub fn parse_timeout(s: &str) -> Option<Duration> {
    let split = s.find(|c: char| !c.is_ascii_digit())?;
    let (num, unit) = s.split_at(split);
    if num.is_empty() {
        return None;
    }
    let n: u64 = num.parse().ok()?;
    match unit {
        "ns" => Some(Duration::from_nanos(n)),
        "us" => Some(Duration::from_micros(n)),
        "ms" => Some(Duration::from_millis(n)),
        "s" => Some(Duration::from_secs(n)),
        "m" => n.checked_mul(60).map(Duration::from_secs),
        "h" => n.checked_mul(3600).map(Duration::from_secs),
        _ => None,
    }
}

/// Payload discriminator of a posted response.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RespType {
    /// Terminal JSON-RPC result or error.
    JsonrpcResponse,
    /// Terminal acknowledgement of a notification.
    NotifyAck,
    /// Terminal acknowledgement of a session termination.
    SessionTerminationResponse,
}

/// Body of `POST /response` (the shard token travels in a header, never here).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ResponsePayload {
    /// Echo of the command's request id.
    pub request_id: String,
    /// Echo of the command's channel.
    pub channel: String,
    /// JSON-RPC payload, absent for acknowledgements.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resp_json: Option<Value>,
    /// Allow-listed multi-valued headers.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub resp_headers: BTreeMap<String, Vec<String>>,
    /// HTTP-style status of the MCP interaction.
    pub resp_code: u16,
    /// Payload discriminator.
    pub resp_type: RespType,
}

/// Keeps only allow-listed headers with non-empty values, canonicalising names.
pub fn filter_response_headers(headers: &[(String, String)]) -> BTreeMap<String, Vec<String>> {
    let mut out: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (k, v) in headers {
        let lk = k.to_ascii_lowercase();
        if v.is_empty() || !RESPONSE_HEADER_ALLOWLIST.contains(&lk.as_str()) {
            continue;
        }
        let canon = match lk.as_str() {
            "content-type" => "Content-Type",
            "mcp-session-id" => "Mcp-Session-Id",
            "mcp-protocol-version" => "Mcp-Protocol-Version",
            "last-event-id" => "Last-Event-ID",
            "access-control-expose-headers" => "Access-Control-Expose-Headers",
            _ => "WWW-Authenticate",
        };
        out.entry(canon.to_owned()).or_default().push(v.clone());
    }
    out
}

/// `X-Tunnel-MCP-Server-Info` (version 2): one stateless channel whose legacy sessions live in this process.
pub fn server_info_header() -> String {
    serde_json::json!({"version": 2, "channels": [{"name": "main", "stateless": true, "proc_affinity": true}]}).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeout_grammar_matches_the_documented_abnf() {
        assert_eq!(parse_timeout("30s"), Some(Duration::from_secs(30)));
        assert_eq!(parse_timeout("4500ms"), Some(Duration::from_millis(4500)));
        assert_eq!(parse_timeout("0s"), Some(Duration::ZERO));
        assert_eq!(parse_timeout("2h"), Some(Duration::from_secs(7200)));
        for bad in [
            "4.5s",
            "-1s",
            "+1s",
            "1m30s",
            " 1s",
            "1s ",
            "1e3s",
            "30d",
            "999999999999999999999999h",
            "",
            "s",
            "30",
            "1S",
        ] {
            assert_eq!(parse_timeout(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn headers_are_filtered_and_multi_valued() {
        let h = filter_response_headers(&[
            ("content-type".into(), "application/json".into()),
            ("Set-Cookie".into(), "x=1".into()),
            ("mcp-session-id".into(), "abc".into()),
            ("WWW-Authenticate".into(), "Bearer".into()),
            ("WWW-Authenticate".into(), "Basic".into()),
            ("Mcp-Protocol-Version".into(), String::new()),
        ]);
        assert_eq!(
            h.keys().map(String::as_str).collect::<Vec<_>>(),
            ["Content-Type", "Mcp-Session-Id", "WWW-Authenticate"]
        );
        assert_eq!(h["WWW-Authenticate"], ["Bearer", "Basic"]);
    }
}
