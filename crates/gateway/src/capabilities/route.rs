//! What a published dynamic tool is bound to, what its approval shows, and how its call is carried out.
//!
//! [`Route`] is the extension point of the dynamic namespace: `mcp__` tools are [`Route::Upstream`]; a route for
//! `custom__` and `workflow__` definitions is another variant, published by the same
//! [`republish`](super::Capabilities) and dispatched by the same branch of the pipeline.

use codemcp_capability_config::sha256_digest;
use codemcp_mcp::ToolDef;
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use codemcp_upstream::oauth::OAuthSession;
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
    /// A `custom__` or `workflow__` definition.
    Composite(super::custom::Composite),
}

/// What of a server a route reaches.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Target {
    /// `tools/call`.
    Tool,
    /// `prompts/get`; the arguments are the prompt's.
    Prompt,
    /// `resources/read`; the only argument is the `uri`, which the gateway built from its own listing.
    Resource,
}

/// The binding of an upstream tool, prompt or resource.
pub(crate) struct Upstream {
    pub(crate) alias: String,
    pub(crate) target: Target,
    /// The server's own name (or URI).
    pub(crate) original: String,
    pub(crate) definition_digest: String,
    pub(crate) schema_digest: String,
    /// Command line or URL.
    pub(crate) destination: String,
    /// `stdio` or `streamableHttp`.
    pub(crate) transport: &'static str,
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
    /// The tokens of an OAuth server.
    pub(crate) session: Option<OAuthSession>,
    pub(crate) slots: Arc<Semaphore>,
    /// Secret values the server holds; never passed back to a caller.
    pub(crate) secrets: Arc<[String]>,
}

/// Why a dispatched call failed, and whether it may have had its effect anyway.
pub(crate) struct Failure {
    pub(crate) error: ProtocolError,
    pub(crate) unknown: bool,
    /// What the failure says about the server, for [`Capabilities::call_failed`](super::Capabilities::call_failed).
    pub(crate) doubt: Doubt,
}

/// What a failed call says about its server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Doubt {
    None,
    /// It could not be reached.
    Unreached,
    /// It refused the credentials, which a renewed token may answer.
    Refused,
    /// It refused what the credentials allow.
    Forbidden,
}

pub(crate) fn schema_digest(schema: &Value) -> String {
    sha256_digest(codemcp_capability_config::canonical_json(schema).as_bytes())
}

impl Route {
    /// Everything an approval or a ticket is bound to besides the arguments.
    pub(crate) fn identity(&self) -> String {
        match self {
            Route::Upstream(u) => json!([
                u.alias,
                u.original,
                u.definition_digest,
                u.schema_digest,
                u.destination,
                u.generation,
                u.credential,
                u.workspace,
                u.lease_generation,
            ])
            .to_string(),
            Route::Composite(c) => json!([
                c.name,
                c.definition_digest,
                c.schema_digest,
                c.targets
                    .iter()
                    .map(|(name, identity, category)| json!([name, identity, category.as_str()]))
                    .collect::<Vec<_>>(),
                c.workspace,
                c.lease_generation,
            ])
            .to_string(),
        }
    }

    /// What the trace records of the binding: identities and digests only, never arguments, destinations or secrets.
    pub(crate) fn capability(&self) -> Value {
        let (alias, scope, definition, schema, transport, generation, origin) = match self {
            Route::Upstream(u) => (
                &u.alias,
                u.scope,
                &u.definition_digest,
                &u.schema_digest,
                u.transport,
                u.generation,
                "upstream",
            ),
            Route::Composite(c) => (
                &c.name,
                c.scope,
                &c.definition_digest,
                &c.schema_digest,
                "composite",
                c.lease_generation,
                c.body.origin(),
            ),
        };
        json!({"alias": alias, "scope": scope, "definitionDigest": definition, "schemaDigest": schema,
            "transport": transport, "runtimeGeneration": generation, "origin": origin})
    }

    pub(crate) fn timeout_ms(&self) -> u64 {
        match self {
            Route::Upstream(u) => u.timeout_ms,
            Route::Composite(c) => c.timeout_ms,
        }
    }

    /// The upstream server the route leads to.
    pub(crate) fn alias(&self) -> Option<&str> {
        match self {
            Route::Upstream(u) => Some(&u.alias),
            Route::Composite(_) => None,
        }
    }

    /// Whether the definition a request was validated against is the one this route was published with.
    pub(crate) fn matches(&self, tool: &ToolDef) -> bool {
        match self {
            Route::Upstream(u) => u.schema_digest == schema_digest(&tool.input_schema),
            Route::Composite(c) => c.schema_digest == schema_digest(&tool.input_schema),
        }
    }

    /// Whether the call is bound to the same lease the route was published under.
    pub(crate) fn bound_to(&self, workspace: &str, generation: u64) -> bool {
        match self {
            Route::Upstream(u) => u.workspace == workspace && u.lease_generation == generation,
            Route::Composite(c) => c.workspace == workspace && c.lease_generation == generation,
        }
    }

    /// The approval prompt's lines: server, destination and the complete arguments.
    pub(crate) fn summary(&self, args: &Value) -> Result<Vec<String>, ProtocolError> {
        let refuse = |m: &str| ProtocolError::new(ErrorCode::InvalidRequest, m);
        match self {
            Route::Upstream(u) => {
                let shown = serde_json::to_string_pretty(args)
                    .map_err(|_| refuse("the arguments cannot be shown"))?;
                // Pretty JSON breaks lines itself and escapes control characters, so only those breaks may remain.
                if shown.chars().count() > MAX_SHOWN_ARGS
                    || u.destination.chars().count() > MAX_SHOWN_DESTINATION
                    || !shown.split('\n').all(super::printable)
                    || !super::printable(&u.destination)
                    || !super::printable(&u.original)
                {
                    return Err(refuse(
                        "the call cannot be shown completely and faithfully in the approval prompt, so it is not asked about; pass smaller, plain arguments",
                    ));
                }
                Ok(vec![
                    format!("MCP server: {} ({} definition)", u.alias, u.scope),
                    format!(
                        "{}: {}",
                        match u.target {
                            Target::Tool => "Tool",
                            Target::Prompt => "Prompt",
                            Target::Resource => "Resource",
                        },
                        u.original
                    ),
                    format!("Destination: {}", u.destination),
                    format!("Arguments:\n{shown}"),
                ])
            }
            // Never asked about as a whole: each of its steps is.
            Route::Composite(_) => Err(refuse("a composite is approved step by step")),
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

fn scrubbed(mut v: Value, secrets: &[String]) -> Value {
    for s in secrets.iter().filter(|s| s.len() >= 4) {
        scrub(&mut v, s);
    }
    v
}

fn size(v: &Value) -> usize {
    serde_json::to_vec(v).map_or(usize::MAX, |v| v.len())
}

fn payload(result: CallResult, secrets: &[String]) -> Value {
    let is_error = result.is_error;
    let content: Vec<Value> = result
        .content
        .into_iter()
        .filter(Value::is_object)
        .collect();
    let mut out = json!({"content": content, "isError": is_error});
    if let Some(v) = result.structured.filter(Value::is_object) {
        out["structuredContent"] = v;
    }
    let out = scrubbed(out, secrets);
    let size = size(&out);
    if size > MAX_RESULT_BYTES {
        return json!({
            "content": [{"type": "text", "text": format!("The tool ran, but its result ({size} bytes) is too large to return. Do not repeat the call only to see it; ask for less.")}],
            "isError": is_error,
        });
    }
    out
}

/// A prompt or resource answer, which has no way to say it was cut.
fn read_payload(out: Value, secrets: &[String]) -> Result<Value, Failure> {
    let out = scrubbed(out, secrets);
    if size(&out) > MAX_RESULT_BYTES {
        return Err(Failure {
            error: ProtocolError::new(
                ErrorCode::PayloadTooLarge,
                "the server's answer is too large to return",
            ),
            unknown: false,
            doubt: Doubt::None,
        });
    }
    Ok(out)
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
        doubt: match e {
            UpstreamError::Unavailable(_) => Doubt::Unreached,
            UpstreamError::AuthRequired { forbidden, .. } if forbidden => Doubt::Forbidden,
            UpstreamError::AuthRequired { .. } => Doubt::Refused,
            _ => Doubt::None,
        },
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
            doubt: Doubt::None,
        };
        let _slot = self.slots.try_acquire().map_err(|_| {
            not_sent(
                ErrorCode::RateLimited,
                "this MCP server already has the most calls it may run at once",
            )
        })?;
        let Value::Object(mut args) = args else {
            return Err(not_sent(
                ErrorCode::InvalidRequest,
                "arguments must be an object",
            ));
        };
        let failed = |e| {
            let mut f = failure(e);
            // A read has no effect to be unsure about.
            f.unknown &= category.is_effectful();
            f
        };
        let cancelled = || not_sent(ErrorCode::Cancelled, "the read was abandoned");
        let answered = match self.target {
            Target::Tool => self
                .conn
                .call_tool(&self.original, args, cancel)
                .await
                .map(|r| payload(r, &self.secrets))
                .map_err(failed),
            Target::Prompt => {
                let r = tokio::select! {
                    r = self.conn.get_prompt(&self.original, args) => r.map_err(failed)?,
                    () = cancel.cancelled() => return Err(cancelled()),
                };
                read_payload(
                    json!({"description": r.description, "messages": r.messages}),
                    &self.secrets,
                )
            }
            Target::Resource => {
                let uri = match args.remove("uri") {
                    Some(Value::String(uri)) => uri,
                    _ => return Err(not_sent(ErrorCode::InvalidRequest, "uri is required")),
                };
                let contents = tokio::select! {
                    r = self.conn.read_resource(&uri) => r.map_err(failed)?,
                    () = cancel.cancelled() => return Err(cancelled()),
                };
                read_payload(json!({"contents": contents}), &self.secrets)
            }
        };
        if let (Ok(_), Some(session)) = (&answered, &self.session) {
            session.proved();
        }
        answered
    }
}
