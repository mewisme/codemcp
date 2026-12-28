//! The model's side of a run: the tools it is offered, its calls, and what it reports. Every call goes through the
//! gateway's one pipeline (`Backend::call_tool`) with the identity of the run's caller: scopes, profiles, policy, review,
//! approvals, audit and fencing are the ones of any other call. Nothing here reaches the workspace host.

use super::authority::{Delegation, PathClass, RunAuthority, classify, path_class};
use super::run::{MAX_RESULT_BYTES, Run, cut, waiting_text};
use super::service::SubagentService;
use async_trait::async_trait;
use codemcp_agent_runtime::{RouteLabel, RunSink, ToolCall, ToolInfo, ToolPort, ToolResult};
use codemcp_llm_api::{ApiError, CancellationToken, ToolSpec, Usage};
use codemcp_mcp::{Backend, RegistryHandle, Surface, ToolOutput};
use codemcp_protocol::{Category, ErrorCode};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

/// The tool the model ends its run with. It exists only inside a run; the gateway does not register it.
pub const RESULT_TOOL: &str = "report_result";
/// Longest tool result handed to the model, in bytes.
const MAX_TOOL_RESULT: usize = 64 * 1024;
const TRUNCATED: &str = "\n[truncated: the result exceeded 64 KiB]";
/// How long a stopped run waits for a dispatched call to say how it ended.
const SETTLE: Duration = Duration::from_secs(5);

fn result_tool() -> ToolInfo {
    ToolInfo {
        spec: ToolSpec {
            name: RESULT_TOOL.to_owned(),
            description: "Reports the result of the task and ends the run. Call it once, as the last tool call.".to_owned(),
            input_schema: json!({
                "type": "object",
                "properties": {"result": {"type": "string", "minLength": 1, "description": "What was done or found, what was not done, and what could not be verified."}},
                "required": ["result"], "additionalProperties": false,
            }),
        },
        effectful: true,
    }
}

/// The tools a run is offered: the delegable ones within its scopes and policy that the pipeline would show it, and
/// the one that ends it.
pub(super) fn offered(
    auth: &RunAuthority,
    ctx: &codemcp_mcp::CallCtx,
    registry: &RegistryHandle,
    backend: &dyn Backend,
) -> Vec<ToolInfo> {
    let snapshot = registry.load();
    let mut out: Vec<ToolInfo> = snapshot
        .tools()
        .filter(|d| ctx.allows(d.category) && backend.discoverable(ctx, d, Surface::Search))
        .filter(|d| {
            d.is_dynamic()
                || (classify(&d.name) == Some(Delegation::Allowed)
                    && d.category != Category::Control
                    && auth.scopes.contains(&d.category)
                    && auth.policy.as_ref().is_none_or(|p| {
                        p.permits_tool(&d.name)
                            && (!p.has_paths()
                                || matches!(
                                    path_class(&d.name),
                                    Some(PathClass::Aware | PathClass::Pure)
                                ))
                    }))
        })
        .map(|d| ToolInfo {
            spec: ToolSpec {
                name: d.name.to_string(),
                description: d.description.to_string(),
                input_schema: d.input_schema.clone(),
            },
            effectful: d.category.is_effectful(),
        })
        .collect();
    out.push(result_tool());
    out
}

/// A tool result as text: the text blocks, then the structured content compactly, capped.
pub(super) fn render(out: &ToolOutput) -> String {
    let mut text = String::new();
    let mut line = |s: &str| {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(s);
    };
    for block in &out.content {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    line(t);
                }
            }
            Some(other) => line(&format!("[{other} content omitted]")),
            None => {}
        }
    }
    if let Some(s) = &out.structured {
        line(&s.to_string());
    }
    let (mut text, was_cut) = cut(&text, MAX_TOOL_RESULT);
    if was_cut {
        text.push_str(TRUNCATED);
    }
    text
}

pub(super) struct Port {
    pub service: Weak<SubagentService>,
    pub run: Arc<Run>,
    pub tools: Weak<dyn Backend>,
    pub registry: RegistryHandle,
    pub calls: AtomicU64,
}

#[async_trait]
impl ToolPort for Port {
    fn tools(&self) -> Vec<ToolInfo> {
        self.run.live().offered.clone()
    }

    async fn call(&self, call: ToolCall, cancel: &CancellationToken) -> ToolResult {
        let error = |message: &str| ToolResult::Error {
            message: message.to_owned(),
        };
        if call.name == RESULT_TOOL {
            let text = call.input.get("result").and_then(Value::as_str);
            let Some(text) = text.map(str::trim).filter(|t| !t.is_empty()) else {
                return error("result must not be empty");
            };
            self.run.live().result = Some(cut(text, MAX_RESULT_BYTES));
            return ToolResult::Ok {
                content: "reported".to_owned(),
                ends_run: true,
            };
        }
        // One snapshot: the definition looked up is the one called.
        let snapshot = self.registry.load();
        let Some(def) = snapshot.tool(&call.name) else {
            return error("unknown tool");
        };
        let Some(backend) = self.tools.upgrade() else {
            return error("the gateway is shutting down");
        };
        let mut args = call.input;
        backend.normalize_args(&def.name, &mut args);
        let mut ctx = self.run.ctx.clone();
        ctx.request_id = format!("run-{}", self.calls.fetch_add(1, Ordering::Relaxed) + 1);
        let before = self.run.live().dispatched;
        // Only a call with effects that left the gateway can have an outcome nobody knows. Calls with effects run one
        // at a time, so a higher count is this call.
        let left = || def.category.is_effectful() && self.run.live().dispatched > before;
        let mut pending = backend.call_tool(&ctx, def, args);
        let result = tokio::select! {
            r = &mut pending => r,
            () = cancel.cancelled() => {
                // A call still waiting for the owner never ran: dropping it takes the question back.
                if !left() {
                    return error("cancelled before the call ran");
                }
                match tokio::time::timeout(SETTLE, &mut pending).await {
                    Ok(r) => r,
                    Err(_) => return ToolResult::Unknown { message: "cancelled while the call was in flight".to_owned() },
                }
            }
        };
        match result {
            Ok(out) if out.is_error => ToolResult::Error {
                message: render(&out),
            },
            Ok(out) => ToolResult::Ok {
                content: render(&out),
                ends_run: false,
            },
            Err(f) => {
                let message = format!("{}: {}", f.code, f.message);
                let lost = f.code == ErrorCode::RemoteDisconnected.to_string()
                    || f.code == ErrorCode::DeadlineExceeded.to_string()
                    // The window's link to the workspace broke; an upstream server says this only of a call it never sent.
                    || (f.code == ErrorCode::TransportUnavailable.to_string() && !def.is_dynamic());
                if lost && left() {
                    ToolResult::Unknown { message }
                } else {
                    ToolResult::Error { message }
                }
            }
        }
    }
}

impl RunSink for Port {
    fn progress(&self, line: &str) {
        self.run.live().progress = Some(cut(line, 512).0);
        self.changed();
    }

    fn usage(&self, u: &Usage, _latency: Duration) {
        {
            let mut l = self.run.live();
            l.requests += 1;
            l.usage.input += u.input;
            l.usage.output += u.output;
            l.usage.cache_read += u.cache_read;
            l.usage.cache_write += u.cache_write;
            l.usage.reasoning += u.reasoning;
        }
        self.changed();
    }

    fn routed(&self, route: &RouteLabel) {
        self.run.live().route = Some(route.clone());
        self.changed();
    }

    fn waiting(&self, limit: Option<(&ApiError, Duration)>) {
        let why = limit.map(|(e, wait)| waiting_text(e, wait));
        if let Some(why) = &why {
            self.run.event("waiting", why);
        }
        self.run.live().detail = why;
        self.changed();
    }

    fn event(&self, kind: &str, note: &str) {
        if kind == "tool" {
            self.run.live().tool_calls += 1;
        }
        self.run.event(kind, note);
        self.changed();
    }
}

impl Port {
    fn changed(&self) {
        if let Some(s) = self.service.upgrade() {
            s.changed();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn results_are_text_then_structured_and_capped() {
        let out = ToolOutput {
            content: vec![
                json!({"type": "text", "text": "hello"}),
                json!({"type": "image"}),
            ],
            structured: Some(json!({"a": 1})),
            task: None,
            is_error: false,
        };
        assert_eq!(render(&out), "hello\n[image content omitted]\n{\"a\":1}");
        let big = ToolOutput {
            content: vec![json!({"type": "text", "text": "é".repeat(MAX_TOOL_RESULT)})],
            ..ToolOutput::default()
        };
        let text = render(&big);
        assert!(text.ends_with(TRUNCATED));
        assert!(text.len() <= MAX_TOOL_RESULT + TRUNCATED.len());
    }

    #[test]
    fn the_ending_tool_is_not_a_tool_of_the_gateway() {
        assert!(crate::tools::tools().iter().all(|t| t.name != RESULT_TOOL));
    }
}
