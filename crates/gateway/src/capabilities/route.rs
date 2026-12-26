//! What a published dynamic tool is bound to, what its approval shows, and how its call is carried out.
//!
//! [`Route`] is the extension point of the dynamic namespace: `mcp__` tools are [`Route::Upstream`]; a route for
//! `custom__` and `workflow__` definitions is another variant, published by the same
//! [`republish`](super::Capabilities) and dispatched by the same branch of the pipeline.

use codemcp_capability_config::sha256_digest;
use codemcp_mcp::ToolDef;
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use codemcp_upstream::{CallResult, CancellationToken, Connection, UpstreamError};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Semaphore;

/// Longest pretty-printed arguments an approval prompt can show completely.
const MAX_SHOWN_ARGS: usize = 4500;
/// Longest destination an approval prompt can show completely.
const MAX_SHOWN_DESTINATION: usize = 2000;
/// Largest serialized result handed back: below the dispatcher's own limit, so a call that ran is never reported as
/// failed only because its answer is large.
const MAX_RESULT_BYTES: usize = 860 * 1024;

/// A dynamic tool's binding. A route is immutable: any change publishes a new one, which makes this one stale.
pub(crate) enum Route {
    Upstream(Upstream),
}

/// The binding of an upstream tool.
pub(crate) struct Upstream {
    pub(crate) alias: String,
    pub(crate) original: String,
    pub(crate) definition_digest: String,
    pub(crate) schema_digest: String,
    /// Command line or URL.
    pub(crate) destination: String,
    pub(crate) scope: &'static str,
    /// Connection generation of the server.
    pub(crate) generation: u64,
    /// Identity of the credential the connection was opened with; 0 without one.
    pub(crate) credential: u64,
    /// The lease the route was published under.
    pub(crate) workspace: String,
    pub(crate) lease_generation: u64,
    pub(crate) timeout_ms: u64,
    pub(crate) conn: Arc<Connection>,
    pub(crate) slots: Arc<Semaphore>,
    /// Secret values the server holds; never passed back to a caller.
    pub(crate) secret: Option<String>,
}

/// Why a dispatched call failed, and whether it may have had its effect anyway.
pub(crate) struct Failure {
    pub(crate) error: ProtocolError,
    pub(crate) unknown: bool,
}

pub(crate) fn schema_digest(schema: &Value) -> String {
    sha256_digest(codemcp_capability_config::canonical_json(schema).as_bytes())
}

/// Characters that would make a prompt show something other than what is sent.
fn hidden(c: char) -> bool {
    matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
}

impl Route {
    /// Everything an approval or a ticket is bound to besides the arguments.
    pub(crate) fn identity(&self) -> String {
        match self {
            Route::Upstream(u) => json!([
                u.alias,
                u.definition_digest,
                u.schema_digest,
                u.destination,
                u.generation,
                u.credential,
                u.workspace,
                u.lease_generation,
            ])
            .to_string(),
        }
    }

    pub(crate) fn timeout_ms(&self) -> u64 {
        match self {
            Route::Upstream(u) => u.timeout_ms,
        }
    }

    /// Whether the definition a request was validated against is the one this route was published with.
    pub(crate) fn matches(&self, tool: &ToolDef) -> bool {
        match self {
            Route::Upstream(u) => u.schema_digest == schema_digest(&tool.input_schema),
        }
    }

    /// Whether the call is bound to the same lease the route was published under.
    pub(crate) fn bound_to(&self, workspace: &str, generation: u64) -> bool {
        match self {
            Route::Upstream(u) => u.workspace == workspace && u.lease_generation == generation,
        }
    }

    /// The approval prompt's lines: server, destination and the complete arguments.
    pub(crate) fn summary(&self, args: &Value) -> Result<Vec<String>, ProtocolError> {
        let refuse = |m: &str| ProtocolError::new(ErrorCode::InvalidRequest, m);
        match self {
            Route::Upstream(u) => {
                let shown = serde_json::to_string_pretty(args)
                    .map_err(|_| refuse("the arguments cannot be shown"))?;
                if shown.chars().count() > MAX_SHOWN_ARGS
                    || u.destination.chars().count() > MAX_SHOWN_DESTINATION
                    || shown.chars().chain(u.destination.chars()).any(hidden)
                    || u.destination.chars().any(char::is_control)
                {
                    return Err(refuse(
                        "the call cannot be shown completely and faithfully in the approval prompt, so it is not asked about; pass smaller, plain arguments",
                    ));
                }
                Ok(vec![
                    format!("MCP server: {} ({} definition)", u.alias, u.scope),
                    format!("Tool: {}", u.original),
                    format!("Destination: {}", u.destination),
                    format!("Arguments:\n{shown}"),
                ])
            }
        }
    }
}

fn scrub(v: &mut Value, secret: &str) {
    match v {
        Value::String(s) if s.contains(secret) => *s = s.replace(secret, "***"),
        Value::Array(a) => a.iter_mut().for_each(|v| scrub(v, secret)),
        Value::Object(o) => o.values_mut().for_each(|v| scrub(v, secret)),
        _ => {}
    }
}

fn payload(result: CallResult, secret: Option<&str>) -> Value {
    let is_error = result.is_error;
    let mut content = Value::Array(
        result
            .content
            .into_iter()
            .filter(Value::is_object)
            .collect(),
    );
    let mut structured = result.structured.filter(Value::is_object);
    if let Some(s) = secret.filter(|s| s.len() >= 4) {
        scrub(&mut content, s);
        if let Some(v) = &mut structured {
            scrub(v, s);
        }
    }
    let mut out = json!({"content": content, "isError": is_error});
    if let Some(v) = structured {
        out["structuredContent"] = v;
    }
    let size = serde_json::to_vec(&out).map_or(usize::MAX, |v| v.len());
    if size > MAX_RESULT_BYTES {
        return json!({
            "content": [{"type": "text", "text": format!("The tool ran, but its result ({size} bytes) is too large to return. Do not repeat the call only to see it; ask for less.")}],
            "isError": is_error,
        });
    }
    out
}

fn failure(e: UpstreamError) -> Failure {
    let (code, unknown) = match &e {
        UpstreamError::UnknownOutcome(_)
        | UpstreamError::Timeout { sent: true }
        | UpstreamError::Cancelled { sent: true }
        | UpstreamError::TooLarge => (ErrorCode::RemoteDisconnected, true),
        UpstreamError::Cancelled { sent: false } => (ErrorCode::Cancelled, false),
        UpstreamError::IncompatibleProtocol { .. } => (ErrorCode::ProtocolMismatch, false),
        UpstreamError::Timeout { sent: false }
        | UpstreamError::Unavailable(_)
        | UpstreamError::AuthRequired { .. }
        | UpstreamError::Blocked(_) => (ErrorCode::TransportUnavailable, false),
        UpstreamError::Protocol(_) | UpstreamError::Remote { .. } => (ErrorCode::Internal, false),
    };
    let message = if unknown {
        format!("{e}; the call may have taken effect: check before repeating it")
    } else {
        e.to_string()
    };
    Failure {
        error: ProtocolError::new(code, message),
        unknown,
    }
}

impl Upstream {
    /// Sends the call exactly once.
    pub(crate) async fn call(
        &self,
        args: Value,
        category: Category,
        cancel: CancellationToken,
    ) -> Result<Value, Failure> {
        let not_sent = |code, message: &str| Failure {
            error: ProtocolError::new(code, message),
            unknown: false,
        };
        let _slot = self.slots.try_acquire().map_err(|_| {
            not_sent(
                ErrorCode::RateLimited,
                "this MCP server already has the most calls it may run at once",
            )
        })?;
        let Value::Object(args) = args else {
            return Err(not_sent(
                ErrorCode::InvalidRequest,
                "arguments must be an object",
            ));
        };
        match self.conn.call_tool(&self.original, args, cancel).await {
            Ok(r) => Ok(payload(r, self.secret.as_deref())),
            Err(e) => {
                let mut f = failure(e);
                // A read has no effect to be unsure about.
                f.unknown &= category.is_effectful();
                Err(f)
            }
        }
    }
}
