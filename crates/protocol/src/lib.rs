//! Versioned, bounded message envelope shared by every CodeMCP component.
//!
//! The same contract is implemented in TypeScript (`packages/protocol`); both sides are tested against
//! `packages/protocol/fixtures/cases.json`. An optional field that is null counts as absent in both. JSON numbers differ in one
//! way no sender uses: `1.0` is not an integer here and is one in TypeScript.

use codemcp_path_policy::{
    MAX_LAYERS, MAX_PATTERN_BYTES, MAX_PATTERNS, MAX_ROOT_KEY_BYTES, MAX_SPEC_BYTES, PolicySpec,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;

/// Wire protocol major version. Components with different values refuse to talk.
pub const PROTOCOL_VERSION: u32 = 1;
/// Hard upper bound for one encoded envelope.
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
/// Maximum length of identifiers (request, window, correlation, cancellation ids).
pub const MAX_ID_LEN: usize = 128;
/// Maximum length of a method name.
pub const MAX_METHOD_LEN: usize = 64;
/// Most levels of objects and arrays in a frame, the frame itself included: beyond it the JSON parser refuses the text.
pub const MAX_DEPTH: usize = 127;
/// The largest integer both sides hold exactly (JavaScript's `Number.MAX_SAFE_INTEGER`).
pub const MAX_INTEGER: u64 = (1 << 53) - 1;

/// Error taxonomy shared by every component. Serialized as its variant name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ErrorCode {
    /// The workspace is not the active one (or the caller holds no lease).
    NotActive,
    /// The active workspace/generation changed after the request was created.
    WorkspaceChanged,
    /// The workspace is not trusted.
    UntrustedWorkspace,
    /// The user (or policy) denied approval.
    ApprovalDenied,
    /// The operation was cancelled.
    Cancelled,
    /// The deadline passed.
    DeadlineExceeded,
    /// The remote workspace host disconnected; effects may be unknown.
    RemoteDisconnected,
    /// The capability is not supported by this editor, host or build.
    UnsupportedCapability,
    /// A transport (IPC, command bridge, tunnel) is not available.
    TransportUnavailable,
    /// Components speak different protocol versions or builds.
    ProtocolMismatch,
    /// The frame exceeds [`MAX_FRAME_BYTES`].
    PayloadTooLarge,
    /// The frame is not a valid envelope.
    InvalidRequest,
    /// The method is not known to the callee.
    UnknownMethod,
    /// The target changed since the caller last saw it (stale document version, existing destination).
    Conflict,
    /// The caller exceeded its request rate.
    RateLimited,
    /// Unexpected internal failure (message is sanitized).
    Internal,
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let name = serde_json::to_value(self)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default();
        f.write_str(&name)
    }
}

/// Typed protocol error. `message` never carries secrets or absolute paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[error("{code}: {message}")]
#[serde(deny_unknown_fields)]
pub struct ProtocolError {
    /// Machine-readable code.
    pub code: ErrorCode,
    /// Human-readable, sanitized description.
    pub message: String,
}

impl ProtocolError {
    /// Builds an error.
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Envelope kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Caller → callee, expects a response.
    Request,
    /// Callee → caller, correlated to a request.
    Response,
    /// One-way notification.
    Event,
}

/// The message envelope.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Envelope {
    /// Protocol version; must equal [`PROTOCOL_VERSION`].
    pub v: u32,
    /// Message kind.
    pub kind: Kind,
    /// Unique id of this message.
    pub id: String,
    /// Window instance the message belongs to (binding).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_instance_id: Option<String>,
    /// For responses: id of the request answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    /// Absolute deadline, milliseconds since the Unix epoch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_unix_ms: Option<u64>,
    /// Identifier used to cancel an in-flight request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancellation_id: Option<String>,
    /// Pairing secret of the workspace bridge (UI host to workspace host only). Never logged or echoed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proof: Option<String>,
    /// Method (requests and events).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// Method arguments or result.
    #[serde(default = "empty_object")]
    pub payload: Value,
    /// Failure (responses only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ProtocolError>,
}

fn empty_object() -> Value {
    Value::Object(serde_json::Map::new())
}

fn valid_ident(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn has_forbidden_key(v: &Value) -> bool {
    match v {
        Value::Object(m) => m.iter().any(|(k, v)| {
            matches!(k.as_str(), "__proto__" | "constructor" | "prototype") || has_forbidden_key(v)
        }),
        Value::Array(a) => a.iter().any(has_forbidden_key),
        _ => false,
    }
}

/// Whether `v` has more than `levels` levels of objects and arrays.
fn deeper_than(v: &Value, levels: usize) -> bool {
    match v {
        Value::Object(m) => levels == 0 || m.values().any(|v| deeper_than(v, levels - 1)),
        Value::Array(a) => levels == 0 || a.iter().any(|v| deeper_than(v, levels - 1)),
        _ => false,
    }
}

impl Envelope {
    /// Creates a request.
    pub fn request(id: &str, method: &str, payload: Value) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            kind: Kind::Request,
            id: id.to_owned(),
            window_instance_id: None,
            correlation_id: None,
            deadline_unix_ms: None,
            cancellation_id: None,
            proof: None,
            method: Some(method.to_owned()),
            payload,
            error: None,
        }
    }

    /// Creates a success response to `request`.
    pub fn ok_response(request: &Envelope, id: &str, payload: Value) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            kind: Kind::Response,
            id: id.to_owned(),
            window_instance_id: request.window_instance_id.clone(),
            correlation_id: Some(request.id.clone()),
            deadline_unix_ms: None,
            cancellation_id: None,
            proof: None,
            method: None,
            payload,
            error: None,
        }
    }

    /// Creates an error response to the request id `correlation` (which may be unknown).
    pub fn error_response(correlation: Option<&str>, id: &str, error: ProtocolError) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            kind: Kind::Response,
            id: id.to_owned(),
            window_instance_id: None,
            correlation_id: correlation.map(str::to_owned),
            deadline_unix_ms: None,
            cancellation_id: None,
            proof: None,
            method: None,
            payload: empty_object(),
            error: Some(error),
        }
    }

    /// Creates an event.
    pub fn event(id: &str, method: &str, payload: Value) -> Self {
        Self {
            kind: Kind::Event,
            ..Self::request(id, method, payload)
        }
    }

    /// Serializes to a single JSON line (no trailing newline), enforcing the frame bounds: the other side could not read a
    /// frame beyond them, so nobody would answer it.
    pub fn encode(&self) -> Result<String, ProtocolError> {
        if deeper_than(&self.payload, MAX_DEPTH - 1) {
            return Err(ProtocolError::new(
                ErrorCode::PayloadTooLarge,
                "the message is nested too deeply",
            ));
        }
        let s = serde_json::to_string(self)
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "encode failed"))?;
        if s.len() > MAX_FRAME_BYTES {
            return Err(ProtocolError::new(
                ErrorCode::PayloadTooLarge,
                "encoded frame too large",
            ));
        }
        Ok(s)
    }

    /// Encodes a response. One that cannot be sent is replaced by an error response to the same request, so the caller
    /// learns why instead of waiting for its deadline.
    pub fn encode_response(&self) -> Result<String, ProtocolError> {
        self.encode()
            .or_else(|e| Self::error_response(self.correlation_id.as_deref(), &self.id, e).encode())
    }
}

/// Parses and validates one envelope. Order matters: size first, so oversize input is never parsed.
pub fn parse_envelope(raw: &[u8]) -> Result<Envelope, ProtocolError> {
    if raw.len() > MAX_FRAME_BYTES {
        return Err(ProtocolError::new(
            ErrorCode::PayloadTooLarge,
            "frame exceeds the size limit",
        ));
    }
    let invalid = |m: &str| ProtocolError::new(ErrorCode::InvalidRequest, m);
    let value: Value =
        serde_json::from_slice(raw).map_err(|_| invalid("frame is not valid JSON"))?;
    if has_forbidden_key(&value) {
        return Err(invalid("forbidden object key"));
    }
    // Report a version problem as such even when other fields are from a newer contract.
    if let Some(v) = value.get("v")
        && v.as_u64() != Some(u64::from(PROTOCOL_VERSION))
    {
        return Err(ProtocolError::new(
            ErrorCode::ProtocolMismatch,
            format!("unsupported protocol version (expected {PROTOCOL_VERSION})"),
        ));
    }
    let env: Envelope =
        serde_json::from_value(value).map_err(|_| invalid("frame is not a valid envelope"))?;
    if !valid_ident(&env.id, MAX_ID_LEN) {
        return Err(invalid("invalid id"));
    }
    if env.deadline_unix_ms.is_some_and(|d| d > MAX_INTEGER) {
        return Err(invalid("deadline out of range"));
    }
    for s in [
        &env.window_instance_id,
        &env.correlation_id,
        &env.cancellation_id,
        &env.proof,
    ]
    .into_iter()
    .flatten()
    {
        if !valid_ident(s, MAX_ID_LEN) {
            return Err(invalid("invalid identifier field"));
        }
    }
    if env
        .method
        .as_deref()
        .is_some_and(|m| !valid_ident(m, MAX_METHOD_LEN))
    {
        return Err(invalid("invalid method"));
    }
    if !env.payload.is_object() {
        return Err(invalid("payload must be an object"));
    }
    match env.kind {
        Kind::Request | Kind::Event => {
            if env.method.is_none() {
                return Err(invalid("method is required"));
            }
            if env.error.is_some() || env.correlation_id.is_some() {
                return Err(invalid(
                    "requests and events carry neither error nor correlationId",
                ));
            }
        }
        Kind::Response => {
            if env.correlation_id.is_none() && env.error.is_none() {
                return Err(invalid("correlationId is required on successful responses"));
            }
            if env.method.is_some() {
                return Err(invalid("responses carry no method"));
            }
        }
    }
    Ok(env)
}

/// Longest accepted `intent`.
pub const MAX_INTENT_CHARS: usize = 200;

/// Tool privilege category.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Category {
    /// Observes only; safe to cancel.
    Read,
    /// Modifies files.
    Write,
    /// Runs processes.
    Execute,
    /// Uses the network.
    Network,
    /// Controls agents, approvals or settings.
    Control,
}

impl Category {
    /// Stable lowercase name.
    pub fn as_str(self) -> &'static str {
        match self {
            Category::Read => "read",
            Category::Write => "write",
            Category::Execute => "execute",
            Category::Network => "network",
            Category::Control => "control",
        }
    }

    /// Everything except reads can change state, so its outcome must be known before a handoff.
    pub fn is_effectful(self) -> bool {
        self != Category::Read
    }
}

/// Everything a tool call is bound to. Admission and final execution both re-validate every field; an
/// activation change fences the call, it is never re-routed to the newly active workspace.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionEnvelope {
    /// Id of the originating request.
    pub request_id: String,
    /// Unique id of this operation; never reused, never replayed.
    pub operation_id: String,
    /// Authenticated caller or scoped tunnel identity.
    pub caller_id: String,
    /// Window instance the call was authorized for.
    pub window_instance_id: String,
    /// Workspace identity the call was authorized for.
    pub workspace_identity: String,
    /// Activation generation the call was authorized for.
    pub activation_generation: u64,
    /// Owning task, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    /// Tool name.
    pub tool: String,
    /// Tool privilege category.
    pub category: Category,
    /// Tool arguments.
    pub args: Value,
    /// Absolute deadline in milliseconds since the Unix epoch.
    pub deadline_unix_ms: u64,
    /// Cancellation handle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancellation_id: Option<String>,
    /// Logical agent on whose behalf the call runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// Physical attempt of that agent; calls from an older attempt are refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt_generation: Option<u64>,
    /// Isolated child workspace the call targets; it is owned by the active workspace, never activated itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_workspace_id: Option<String>,
    /// Revision of the source text the caller based the call on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_revision: Option<String>,
    /// Short description of what the caller intends; shown in approvals and the journal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
    /// Caller-chosen key; an effectful operation with a used key is refused, never re-run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    /// Operation of the `eval` call whose code made this call through the capability bridge. The gateway sets it; a child
    /// call is always decided on its own and is never covered by the approval of its parent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_operation_id: Option<String>,
    /// Path confinement the workspace host enforces for this call, set by the gateway for agents
    /// that carry a path policy. A path is allowed only when every layer allows it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_policy: Option<PathPolicy>,
    /// What the workspace host leaves out of skills and definition rules for this caller, on top of the workspace's own
    /// choice.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_filter: Option<ContextFilter>,
    /// The ordered workspace folders the call was admitted against. The workspace host refuses the call when its live
    /// folders differ, so a folder index never names another project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roots: Option<RootBinding>,
}

/// The folders of a window at admission, in the editor's order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootBinding {
    /// Token of the ordered folder list (`t1:…`).
    pub topology: String,
    /// Stable root id (`r1:…`) per folder index.
    pub ids: Vec<String>,
    /// Display name per folder index; never an absolute path.
    pub names: Vec<String>,
}

/// Most folders in a [`RootBinding`].
pub const MAX_ROOTS: usize = 64;

/// The narrowing of one caller's skills and definition rules, attached to an [`ExecutionEnvelope`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextFilter {
    /// Selector lists (exact name or `prefix*`); a skill has to match every one of them.
    pub skills: Vec<Vec<String>>,
    /// Definition rules that are left out, by name.
    pub excluded_rules: Vec<String>,
}

/// Layers of path policy attached to an [`ExecutionEnvelope`]. The protocol checks counts and
/// lengths only; the host compiles the patterns and refuses a layer it cannot compile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PathPolicy {
    /// Conjunction of policies, at most [`MAX_LAYERS`]; an empty list restricts nothing.
    pub layers: Vec<PolicySpec>,
}

impl PathPolicy {
    /// True when the layers fit the protocol caps (layer count, list sizes, pattern length and
    /// each layer's JSON size).
    fn within_caps(&self) -> bool {
        self.layers.len() <= MAX_LAYERS
            && self.layers.iter().all(|l| {
                let scoped = l.roots.iter().flatten();
                lists_within_caps(&l.read, &l.write, &l.deny)
                    && l.roots.as_ref().is_none_or(|r| r.len() <= MAX_ROOTS)
                    && scoped.into_iter().all(|(key, r)| {
                        key.len() <= MAX_ROOT_KEY_BYTES
                            && !key.chars().any(char::is_control)
                            && lists_within_caps(&r.read, &r.write, &r.deny)
                    })
                    && serde_json::to_string(l).is_ok_and(|j| j.len() <= MAX_SPEC_BYTES)
            })
    }
}

fn lists_within_caps(
    read: &Option<Vec<String>>,
    write: &Option<Vec<String>>,
    deny: &[String],
) -> bool {
    [read.as_deref(), write.as_deref(), Some(deny)]
        .into_iter()
        .flatten()
        .all(|list| list.len() <= MAX_PATTERNS && list.iter().all(|p| p.len() <= MAX_PATTERN_BYTES))
}

/// Validates an execution envelope carried in a request payload.
pub fn parse_execution(payload: &Value) -> Result<ExecutionEnvelope, ProtocolError> {
    let invalid = |m: &str| ProtocolError::new(ErrorCode::InvalidRequest, m);
    let env: ExecutionEnvelope = serde_json::from_value(payload.clone())
        .map_err(|_| invalid("not a valid execution envelope"))?;
    let idents = [
        &env.request_id,
        &env.operation_id,
        &env.caller_id,
        &env.window_instance_id,
        &env.workspace_identity,
    ];
    if idents.iter().any(|s| !valid_ident(s, MAX_ID_LEN))
        || !valid_ident(&env.tool, MAX_METHOD_LEN)
        || env
            .task_id
            .as_deref()
            .is_some_and(|s| !valid_ident(s, MAX_ID_LEN))
        || env
            .cancellation_id
            .as_deref()
            .is_some_and(|s| !valid_ident(s, MAX_ID_LEN))
        || [
            &env.agent_id,
            &env.execution_workspace_id,
            &env.idempotency_key,
            &env.parent_operation_id,
        ]
        .iter()
        .any(|o| o.as_deref().is_some_and(|s| !valid_ident(s, MAX_ID_LEN)))
        || env
            .source_revision
            .as_deref()
            .is_some_and(|s| !valid_ident(s, MAX_ID_LEN))
        || env.attempt_generation.is_some_and(|g| g > MAX_INTEGER)
        || env.intent.as_deref().is_some_and(|s| {
            s.is_empty() || s.chars().count() > MAX_INTENT_CHARS || s.chars().any(char::is_control)
        })
    {
        return Err(invalid("invalid identifier in execution envelope"));
    }
    if env.path_policy.as_ref().is_some_and(|p| !p.within_caps()) {
        return Err(invalid("path policy exceeds the allowed size"));
    }
    if env.roots.as_ref().is_some_and(|r| {
        !valid_ident(&r.topology, MAX_ID_LEN)
            || r.ids.len() > MAX_ROOTS
            || r.ids.len() != r.names.len()
            || r.ids.iter().any(|s| !valid_ident(s, MAX_ID_LEN))
            || r.names
                .iter()
                .any(|s| s.len() > 256 || s.chars().any(char::is_control))
    }) {
        return Err(invalid("invalid root binding"));
    }
    if !env.args.is_object() {
        return Err(invalid("args must be an object"));
    }
    if env.activation_generation > MAX_INTEGER || env.deadline_unix_ms > MAX_INTEGER {
        return Err(invalid("generation or deadline out of range"));
    }
    Ok(env)
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_bridge_proof_round_trips_and_is_strictly_validated() {
        let ok = br#"{"v":1,"kind":"request","id":"a","method":"hello","proof":"0123456789abcdef0123456789abcdef","payload":{}}"#;
        let e = super::parse_envelope(ok).unwrap();
        assert_eq!(e.proof.as_deref(), Some("0123456789abcdef0123456789abcdef"));
        assert!(serde_json::to_string(&e).unwrap().contains("proof"));
        for bad in [
            br#"{"v":1,"kind":"request","id":"a","method":"hello","proof":"has space","payload":{}}"#.as_slice(),
            br#"{"v":1,"kind":"request","id":"a","method":"hello","proof":7,"payload":{}}"#.as_slice(),
        ] {
            assert!(super::parse_envelope(bad).is_err());
        }
        let long = format!(
            r#"{{"v":1,"kind":"request","id":"a","method":"hello","proof":"{}","payload":{{}}}}"#,
            "x".repeat(300)
        );
        assert!(super::parse_envelope(long.as_bytes()).is_err());
    }

    use super::*;
    use serde::Deserialize;

    #[test]
    fn a_response_that_is_too_large_is_answered_with_an_error() {
        let req = Envelope::request("u7", "trace.get", empty_object());
        let small = Envelope::ok_response(&req, "g1", serde_json::json!({"a": 1}));
        assert_eq!(small.encode_response(), small.encode());
        let big = serde_json::json!({"text": "x".repeat(MAX_FRAME_BYTES)});
        let line = Envelope::ok_response(&req, "g1", big)
            .encode_response()
            .unwrap();
        let got = parse_envelope(line.as_bytes()).unwrap();
        assert_eq!(got.correlation_id.as_deref(), Some("u7"));
        assert_eq!(got.error.unwrap().code, ErrorCode::PayloadTooLarge);
    }

    #[derive(Deserialize)]
    struct Case {
        name: String,
        raw: String,
        expect: String,
    }

    /// Shared with the TypeScript implementation: both must classify every case identically.
    #[test]
    fn shared_fixtures_agree_with_typescript() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/protocol/fixtures/cases.json"
        );
        let cases: Vec<Case> =
            serde_json::from_slice(&std::fs::read(path).expect("fixtures")).expect("cases.json");
        assert!(cases.len() >= 20, "fixture file unexpectedly small");
        for c in cases {
            let got = match parse_envelope(c.raw.as_bytes()) {
                Ok(_) => "ok".to_owned(),
                Err(e) => e.code.to_string(),
            };
            assert_eq!(got, c.expect, "case {}", c.name);
        }
    }

    #[derive(Deserialize)]
    struct ExecCase {
        name: String,
        raw: String,
        expect: String,
    }

    #[test]
    fn execution_fixtures_agree_with_typescript() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/protocol/fixtures/execution-cases.json"
        );
        let cases: Vec<ExecCase> =
            serde_json::from_slice(&std::fs::read(path).expect("fixtures")).expect("json");
        assert!(cases.len() >= 10);
        for c in cases {
            let v: Value = serde_json::from_str(&c.raw).unwrap_or(Value::Null);
            let got = match parse_execution(&v) {
                Ok(_) => "ok".to_owned(),
                Err(e) => e.code.to_string(),
            };
            assert_eq!(got, c.expect, "case {}", c.name);
        }
    }

    #[test]
    fn oversize_is_rejected_before_parsing() {
        let big = vec![b'{'; MAX_FRAME_BYTES + 1];
        assert_eq!(
            parse_envelope(&big).unwrap_err().code,
            ErrorCode::PayloadTooLarge
        );
    }

    #[test]
    fn round_trip_preserves_request_fields() {
        let mut req = Envelope::request("r1", "ping", serde_json::json!({"a": 1}));
        req.window_instance_id = Some("w1".into());
        req.deadline_unix_ms = Some(1_700_000_000_000);
        let parsed = parse_envelope(req.encode().unwrap().as_bytes()).unwrap();
        assert_eq!(parsed, req);
        let resp = Envelope::ok_response(&parsed, "r2", serde_json::json!({"pong": true}));
        let back = parse_envelope(resp.encode().unwrap().as_bytes()).unwrap();
        assert_eq!(back.correlation_id.as_deref(), Some("r1"));
        assert_eq!(back.window_instance_id.as_deref(), Some("w1"));
    }

    #[test]
    fn deeply_nested_input_does_not_overflow_the_stack() {
        let nested = format!("{}1{}", "[".repeat(100_000), "]".repeat(100_000));
        let raw = format!(r#"{{"v":1,"kind":"request","id":"a","method":"m","payload":{nested}}}"#);
        assert_eq!(
            parse_envelope(raw.as_bytes()).unwrap_err().code,
            ErrorCode::InvalidRequest
        );
    }
}
