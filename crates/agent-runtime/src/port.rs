//! The two traits the host implements: tool execution and run observation.

use std::time::Duration;

use async_trait::async_trait;
use codemcp_llm_api::{ApiError, CancellationToken, ToolSpec, Usage};
use serde_json::Value;

use crate::route::RouteLabel;

/// A tool the model may call, as the host exposes it.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolInfo {
    /// Name, description and argument schema sent to the model.
    pub spec: ToolSpec,
    /// True when the tool has side effects or must not run concurrently with others. Calls of
    /// effectful tools run one at a time in model order; read-only calls of one turn may run
    /// concurrently.
    pub effectful: bool,
}

/// One tool call requested by the model.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolCall {
    /// Call id (pairs the result with the `tool_use` block).
    pub id: String,
    /// Tool name.
    pub name: String,
    /// Arguments, already validated against the tool's schema.
    pub input: Value,
}

/// The outcome of one tool call.
#[derive(Debug, Clone, PartialEq)]
pub enum ToolResult {
    /// The call ran.
    Ok {
        /// Text handed back to the model.
        content: String,
        /// True when the port accepted the completion tool: the run is over.
        ends_run: bool,
    },
    /// The call was refused or failed with a known outcome; the model sees the message.
    Error {
        /// What went wrong.
        message: String,
    },
    /// The call was dispatched but its outcome could not be verified. The run stops: nothing
    /// is replayed and the model is not asked to continue.
    Unknown {
        /// What is known about the failure.
        message: String,
    },
}

/// Executes the model's native tool calls. The agent loop only ever calls this port; whatever
/// authorization, approval and audit the host applies lives behind it.
#[async_trait]
pub trait ToolPort: Send + Sync {
    /// The tools offered to the model right now (asked before every request).
    fn tools(&self) -> Vec<ToolInfo>;

    /// Run one call. `cancel` is the run's token; a cancelled call should return promptly.
    async fn call(&self, call: ToolCall, cancel: &CancellationToken) -> ToolResult;
}

/// Where a run reports what it does. Callbacks must not block and must not panic.
pub trait RunSink: Send + Sync {
    /// A short user-facing progress line (reasoning or text), at most 512 bytes, rate limited.
    fn progress(&self, line: &str);
    /// Usage of one model request and how long it took.
    fn usage(&self, usage: &Usage, latency: Duration);
    /// The route changed (also reported once for the first route).
    fn routed(&self, route: &RouteLabel);
    /// The run starts to wait because every route is rate limited (`Some`: the limit and how
    /// long the wait is), or the wait is over (`None`).
    fn waiting(&self, limit: Option<(&ApiError, Duration)>);
    /// A notable run event. `kind` is one of `retry`, `elided`, `nudge`, `tool`; `note` never
    /// contains tool arguments or results.
    fn event(&self, kind: &str, note: &str);
}
