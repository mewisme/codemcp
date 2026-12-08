//! Connects the MCP dispatcher to the hub: binds every call to the lease that is current when the request is admitted
//! and sends it to exactly that window. Handoffs after this point fail the call; they never redirect it.

use crate::hub::Hub;
use crate::tools::WORKSPACE_RESOURCE;
use codemcp_coordinator::State;
use codemcp_mcp::{Backend, BoxFuture, CallCtx, ToolDef, ToolFailure, ToolOutput};
use codemcp_protocol::{ErrorCode, ExecutionEnvelope, ProtocolError};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

/// Default time a tool call may take end to end.
const CALL_DEADLINE_MS: u64 = 30_000;

/// Backend over the hub.
pub struct HubBackend {
    hub: Arc<Hub>,
    seq: AtomicU64,
}

impl HubBackend {
    /// Creates the backend.
    pub fn new(hub: Arc<Hub>) -> Self {
        Self {
            hub,
            seq: AtomicU64::new(0),
        }
    }

    fn next(&self, prefix: &str) -> String {
        format!(
            "{prefix}-{}-{}",
            std::process::id(),
            self.seq.fetch_add(1, Ordering::Relaxed) + 1
        )
    }

    /// Builds the envelope from the CURRENT lease. This is the single place where "which workspace" is decided.
    fn bind(
        &self,
        ctx: &CallCtx,
        tool: &ToolDef,
        args: Value,
    ) -> Result<ExecutionEnvelope, ProtocolError> {
        let lease = self
            .hub
            .lease()
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "coordination storage error"))?;
        let (State::Active, Some(window), Some(workspace)) =
            (lease.state, lease.window_id, lease.workspace_identity)
        else {
            let msg = match lease.state {
                State::Blocked => "the active workspace is blocked and needs reconciliation",
                State::Transferring => "the active workspace is being handed to another window",
                _ => "no workspace is active",
            };
            return Err(ProtocolError::new(ErrorCode::NotActive, msg));
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0));
        Ok(ExecutionEnvelope {
            request_id: sanitize_id(&ctx.request_id, &self.next("req")),
            operation_id: self.next("op"),
            caller_id: sanitize_id(&ctx.caller, "caller"),
            window_instance_id: window,
            workspace_identity: workspace,
            activation_generation: u64::try_from(lease.generation).unwrap_or(0),
            task_id: None,
            tool: tool.name.to_owned(),
            category: tool.category,
            args,
            deadline_unix_ms: now + CALL_DEADLINE_MS,
            cancellation_id: None,
        })
    }

    async fn run(
        &self,
        ctx: &CallCtx,
        tool: &ToolDef,
        args: Value,
    ) -> Result<Value, ProtocolError> {
        let env = self.bind(ctx, tool, args)?;
        self.hub.execute(env).await
    }
}

fn sanitize_id(raw: &str, fallback: &str) -> String {
    // Unsupported characters (e.g. the '@' of an e-mail principal) become '_' rather than vanishing, so distinct
    // principals do not silently merge into one id.
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(100)
        .collect();
    if cleaned.is_empty() {
        fallback.to_owned()
    } else {
        cleaned
    }
}

fn failure(e: ProtocolError) -> ToolFailure {
    ToolFailure {
        code: e.code.to_string(),
        message: e.message,
    }
}

impl Backend for HubBackend {
    fn call_tool<'a>(
        &'a self,
        ctx: &'a CallCtx,
        tool: &'a ToolDef,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolFailure>> {
        Box::pin(async move {
            let payload = self.run(ctx, tool, args).await.map_err(failure)?;
            let content = payload
                .get("content")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if content.iter().any(|c| !c.is_object()) {
                return Err(ToolFailure {
                    code: ErrorCode::Internal.to_string(),
                    message: "workspace host returned malformed content".into(),
                });
            }
            Ok(ToolOutput {
                content,
                structured: payload.get("structuredContent").cloned(),
            })
        })
    }

    fn read_resource<'a>(
        &'a self,
        ctx: &'a CallCtx,
        uri: &'a str,
    ) -> BoxFuture<'a, Result<Vec<Value>, ToolFailure>> {
        Box::pin(async move {
            if uri != WORKSPACE_RESOURCE {
                return Err(ToolFailure {
                    code: ErrorCode::InvalidRequest.to_string(),
                    message: "unknown resource".into(),
                });
            }
            let tool = crate::tools::tools()
                .into_iter()
                .find(|t| t.name == "workspace_info");
            let Some(tool) = tool else {
                return Err(ToolFailure {
                    code: ErrorCode::Internal.to_string(),
                    message: "workspace_info is not registered".into(),
                });
            };
            let payload = self.run(ctx, &tool, json!({})).await.map_err(failure)?;
            let text = payload
                .get("structuredContent")
                .map_or_else(|| "{}".to_owned(), Value::to_string);
            Ok(vec![
                json!({"uri": uri, "mimeType": "application/json", "text": text}),
            ])
        })
    }
}
