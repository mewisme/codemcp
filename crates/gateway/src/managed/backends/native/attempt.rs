//! One attempt of the model-API backend: an in-process child. It claims its agent with a synthetic session (a
//! principal of its own and a random session id), then every tool call the model makes goes through the gateway's one
//! pipeline (`Backend::call_tool` of the MCP server), exactly like a call from a connected child: delegation table,
//! scopes, policy, review, approvals, audit, fencing. The transcript stays in memory.

use crate::managed::ManagedRuntime;
use crate::managed::backends::{
    AttemptSpec, BackendHost, BoxFut, LiveAttempt, Progress, TurnFailure, TurnOutput,
};
use crate::managed_authority::{Delegation, PathClass, classify, is_child_tool, path_class};
use crate::model_api::state::{ModelEndpoints, class_name};
use crate::subagent::config::BudgetDefaults;
use crate::subagent::request::{self as route, Candidate, Options};
use async_trait::async_trait;
use codemcp_agent_runtime::{
    AgentLoop, BudgetKind, RouteLabel, RunInput, RunOutcome, RunSink, Stop, SystemClock, ToolCall,
    ToolInfo, ToolPort, ToolResult,
};
use codemcp_agents::managed::{
    AttemptUsage, ChildAuthority, ExitInfo, Manager, Route as AttemptRoute, SessionKey,
};
use codemcp_llm_api::{CancellationToken, ContentBlock, Message, Role, ToolSpec, Usage};
use codemcp_mcp::{Backend, CallCtx, Era, RegistryHandle, ToolDef, ToolFailure, ToolOutput};
use codemcp_protocol::{Category, ErrorCode};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, PoisonError, RwLock, Weak};
use std::time::Duration;

/// Longest tool result handed to the model, in bytes.
pub const MAX_RESULT_BYTES: usize = 64 * 1024;
const TRUNCATED: &str = "\n[truncated: the result exceeded 64 KiB]";
/// Output cap of a request when no model says better.
const DEFAULT_MAX_OUTPUT: u32 = 8192;

/// The text of a section of the model-API guide (`## <heading>` up to the next heading).
fn guide_section(heading: &str) -> String {
    let Some(g) = codemcp_prompts::guide("agents/model-api") else {
        return String::new();
    };
    let body = g.body.replace("\r\n", "\n");
    let marker = format!("## {heading}\n");
    let Some(start) = body.find(&marker) else {
        return String::new();
    };
    let rest = &body[start + marker.len()..];
    let end = rest.find("\n## ").unwrap_or(rest.len());
    rest[..end].trim().to_owned()
}

fn fail(reason: &str, detail: impl Into<String>, retryable: bool) -> TurnFailure {
    TurnFailure {
        info: ExitInfo {
            retryable,
            reason: Some(reason.to_owned()),
            detail: Some(detail.into()),
            ..ExitInfo::default()
        },
        soft: false,
    }
}

/// Everything an attempt's port and sink share.
pub(super) struct Shared {
    runtime: Weak<ManagedRuntime>,
    tools: Weak<dyn Backend>,
    registry: RegistryHandle,
    agent_id: String,
    attempt: i64,
    principal: String,
    session: String,
    key: SessionKey,
    offered: RwLock<Vec<ToolInfo>>,
    calls: AtomicU64,
}

impl Shared {
    fn ctx(&self, request: &str) -> CallCtx {
        CallCtx {
            caller: self.principal.clone(),
            transport: "model-api".to_owned(),
            era: Era::Legacy,
            request_id: request.to_owned(),
            scopes: None,
            session: Some(self.session.clone()),
            tasks: false,
            // A child is offered its tools by name.
            mode: codemcp_mcp::McpMode::Direct,
        }
    }

    fn manager(&self) -> Option<Arc<Manager>> {
        self.runtime.upgrade().and_then(|r| r.manager().cloned())
    }
}

/// The tools a claimed child is offered: the delegated ones within its scopes and policy, and the child tools.
fn offered_tools<'a>(
    auth: &ChildAuthority,
    defs: impl Iterator<Item = &'a ToolDef>,
    delegated: impl Fn(&ToolDef) -> bool,
) -> Vec<ToolInfo> {
    defs.filter(|d| {
        // An upstream tool is offered when the gateway would show it to this child.
        if d.is_dynamic() {
            return delegated(d);
        }
        if is_child_tool(&d.name) {
            return true;
        }
        if classify(&d.name) != Some(Delegation::Allowed)
            || d.category == Category::Control
            || !auth.scopes.contains(&d.category)
        {
            return false;
        }
        match &auth.policy {
            None => true,
            Some(p) => {
                p.permits_tool(&d.name)
                    && (!p.has_paths()
                        || matches!(
                            path_class(&d.name),
                            Some(PathClass::Aware | PathClass::Pure)
                        ))
            }
        }
    })
    .map(|d| ToolInfo {
        spec: ToolSpec {
            name: d.name.to_string(),
            description: d.description.to_string(),
            input_schema: d.input_schema.clone(),
        },
        effectful: d.category.is_effectful(),
    })
    .collect()
}

/// A tool result as text: the text blocks, then the structured content compactly, capped.
pub(super) fn render(out: &ToolOutput) -> String {
    let mut text = String::new();
    for block in &out.content {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(t);
                }
            }
            Some(other) => {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(&format!("[{other} content omitted]"));
            }
            None => {}
        }
    }
    if let Some(s) = &out.structured {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&s.to_string());
    }
    if text.len() > MAX_RESULT_BYTES {
        let mut cut = MAX_RESULT_BYTES;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push_str(TRUNCATED);
    }
    text
}

/// A failed call as the model sees it. A dispatched effectful call whose outcome is unknown (the host went away, the
/// deadline passed) is `Unknown`: the run stops and nothing is replayed.
pub(super) fn classify_failure(f: &ToolFailure, effectful: bool) -> ToolResult {
    let unknown = effectful
        && (f.code == ErrorCode::RemoteDisconnected.to_string()
            || f.code == ErrorCode::DeadlineExceeded.to_string());
    let message = format!("{}: {}", f.code, f.message);
    if unknown {
        ToolResult::Unknown { message }
    } else {
        ToolResult::Error { message }
    }
}

struct Port(Arc<Shared>);

#[async_trait]
impl ToolPort for Port {
    fn tools(&self) -> Vec<ToolInfo> {
        self.0
            .offered
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    async fn call(&self, call: ToolCall, cancel: &CancellationToken) -> ToolResult {
        let s = &self.0;
        // One snapshot: the definition looked up is the one called.
        let snapshot = s.registry.load();
        let Some(def) = snapshot.tool(&call.name) else {
            return ToolResult::Error {
                message: format!("unknown tool {}", call.name),
            };
        };
        let Some(backend) = s.tools.upgrade() else {
            return ToolResult::Error {
                message: "the gateway is shutting down".to_owned(),
            };
        };
        let mut args = call.input;
        backend.normalize_args(&def.name, &mut args);
        let ctx = s.ctx(&format!(
            "mapi-{}",
            s.calls.fetch_add(1, Ordering::Relaxed) + 1
        ));
        let effectful = def.category.is_effectful();
        let result = tokio::select! {
            r = backend.call_tool(&ctx, def, args) => r,
            () = cancel.cancelled() => {
                let message = "cancelled while the call was in flight".to_owned();
                return if effectful { ToolResult::Unknown { message } } else { ToolResult::Error { message } };
            }
        };
        match result {
            Ok(out) if out.is_error => ToolResult::Error {
                message: render(&out),
            },
            Ok(out) => ToolResult::Ok {
                content: render(&out),
                ends_run: call.name == "agent_complete",
            },
            Err(f) => classify_failure(&f, effectful),
        }
    }
}

struct Sink(Arc<Shared>);

impl RunSink for Sink {
    fn progress(&self, line: &str) {
        if let Some(m) = self.0.manager() {
            let _ = m.reasoning(&self.0.key, line);
        }
    }

    fn usage(&self, u: &Usage, latency: Duration) {
        if let Some(m) = self.0.manager() {
            let _ = m.attempt_usage(
                &self.0.agent_id,
                self.0.attempt,
                &AttemptUsage {
                    requests: 1,
                    input_tokens: u.input,
                    output_tokens: u.output,
                    cache_read_tokens: u.cache_read,
                    cache_write_tokens: u.cache_write,
                    reasoning_tokens: u.reasoning,
                    tool_calls: 0,
                    latency_ms: u64::try_from(latency.as_millis()).unwrap_or(u64::MAX),
                },
            );
        }
    }

    fn routed(&self, route: &RouteLabel) {
        if let Some(m) = self.0.manager() {
            let _ = m.attempt_routed(
                &self.0.agent_id,
                self.0.attempt,
                &AttemptRoute {
                    endpoint: Some(route.endpoint.clone()),
                    account: Some(route.account.clone()),
                    model: Some(route.model.clone()),
                    effort: route.effort.clone(),
                },
            );
        }
    }

    fn event(&self, kind: &str, note: &str) {
        if let Some(m) = self.0.manager() {
            if kind == "tool" {
                let _ = m.attempt_usage(
                    &self.0.agent_id,
                    self.0.attempt,
                    &AttemptUsage {
                        tool_calls: 1,
                        ..AttemptUsage::default()
                    },
                );
            }
            let _ = m.record_note(&self.0.agent_id, kind, note);
        }
    }
}

/// The text of the last assistant message: what the model last said (untrusted).
fn last_text(messages: &[Message]) -> String {
    messages
        .iter()
        .rev()
        .find(|m| m.role == Role::Assistant)
        .map(|m| {
            m.content
                .iter()
                .filter_map(|b| match b {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn budget_word(k: BudgetKind) -> &'static str {
    match k {
        BudgetKind::Turns => "model requests",
        BudgetKind::ToolCalls => "tool calls",
        BudgetKind::Tokens => "tokens",
        BudgetKind::WallTime => "time",
    }
}

/// How a run ended, as the manager is told. Provider failures keep their own retryability (so the manager can move on
/// to the next backend); everything else is final; a tool of unknown fate is never replayed.
pub(super) fn map_outcome(outcome: &RunOutcome) -> Result<TurnOutput, TurnFailure> {
    match &outcome.stop {
        Stop::Completed => Ok(TurnOutput {
            visible: last_text(&outcome.messages),
        }),
        Stop::NoCompletion => Err(fail(
            "no_completion",
            "the model ended its turn twice without reporting a completion",
            false,
        )),
        Stop::BudgetExhausted(k) => Err(fail(
            "budget_exhausted",
            format!("the budget of {} ran out", budget_word(*k)),
            false,
        )),
        Stop::Cancelled => Err(fail("cancelled", "the run was cancelled", false)),
        Stop::ContextExceeded => Err(fail(
            "context_exceeded",
            "the conversation no longer fits the model",
            false,
        )),
        Stop::InvalidModel(m) => Err(fail("invalid_model", m.clone(), false)),
        Stop::InvalidBudget(m) => Err(fail("invalid_budget", m.clone(), false)),
        Stop::Provider(e) => Err(fail(
            &format!("provider_{}", class_name(&e.class)),
            e.message.clone(),
            e.retryable,
        )),
        Stop::ToolFateUnknown { tool, message } => Err(TurnFailure {
            info: ExitInfo {
                retryable: false,
                ambiguous_submission: true,
                reason: Some("tool_fate_unknown".to_owned()),
                detail: Some(format!("the outcome of {tool} is unknown: {message}")),
                ..ExitInfo::default()
            },
            soft: false,
        }),
    }
}

fn random_hex() -> Option<String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).ok()?;
    Some(b.iter().map(|x| format!("{x:02x}")).collect())
}

/// What the backend hands an attempt.
pub(super) struct Setup {
    pub host: BackendHost,
    pub endpoints: Arc<ModelEndpoints>,
    pub defaults: BudgetDefaults,
    pub tap: Option<super::Tap>,
}

/// The running attempt.
pub(super) struct Live {
    shared: Arc<Shared>,
    endpoints: Arc<ModelEndpoints>,
    options: Options,
    cancel: CancellationToken,
    history: tokio::sync::Mutex<Vec<Message>>,
    endpoint: String,
    runner: AgentLoop,
    tap: Option<super::Tap>,
    _progress: Progress,
}

/// Starts an attempt: resolves the route and builds the synthetic identity. Nothing is claimed or sent yet.
pub(super) fn open(spec: &AttemptSpec, setup: Setup, progress: Progress) -> Result<Live, ExitInfo> {
    let refuse = |reason: &str, detail: &str, retryable: bool| ExitInfo {
        retryable,
        reason: Some(reason.to_owned()),
        detail: Some(detail.to_owned()),
        ..ExitInfo::default()
    };
    let options = route::parse_options(spec.options.as_ref(), setup.defaults);
    let candidates =
        route::plan(&setup.endpoints, &options).map_err(|why| refuse("no_route", &why, true))?;
    let principal = format!("model-api:{}", spec.agent_id);
    let session = random_hex().ok_or_else(|| refuse("no_randomness", "no OS randomness", false))?;
    let key = SessionKey::new(&principal, &session)
        .ok_or_else(|| refuse("invalid_identity", "the agent id is not usable", false))?;
    let endpoint = candidates
        .first()
        .map(|c: &Candidate| c.endpoint.clone())
        .unwrap_or_default();
    Ok(Live {
        shared: Arc::new(Shared {
            runtime: setup.host.runtime,
            tools: setup.host.tools,
            registry: setup.host.registry,
            agent_id: spec.agent_id.clone(),
            attempt: spec.attempt,
            principal,
            session,
            key,
            offered: RwLock::default(),
            calls: AtomicU64::new(0),
        }),
        endpoints: setup.endpoints,
        options,
        cancel: CancellationToken::new(),
        history: tokio::sync::Mutex::new(Vec::new()),
        endpoint,
        runner: AgentLoop::new(Arc::new(SystemClock)),
        tap: setup.tap,
        _progress: progress,
    })
}

impl Live {
    fn claim(&self, spec: &AttemptSpec) -> Result<(), TurnFailure> {
        let unavailable = || fail("backend_unavailable", "the gateway is shutting down", false);
        let rt = self.shared.runtime.upgrade().ok_or_else(unavailable)?;
        let m = rt.manager().ok_or_else(unavailable)?;
        let generation = spec
            .generation
            .and_then(|g| i64::try_from(g).ok())
            .ok_or_else(|| {
                fail(
                    "claim_rejected",
                    "the agent has no workspace generation",
                    false,
                )
            })?;
        let auth = m
            .claim_checked(
                &self.shared.key,
                &spec.agent_id,
                &spec.claim_secret,
                Some((&spec.workspace_identity, generation)),
            )
            .map_err(|f| fail("claim_rejected", f.reason.as_str(), false))?;
        rt.note_binding(
            &spec.agent_id,
            &self.shared.principal,
            "model-api",
            auth.attempt,
        );
        let backend = self.shared.tools.upgrade();
        let ctx = self.shared.ctx("offer");
        *self
            .shared
            .offered
            .write()
            .unwrap_or_else(PoisonError::into_inner) =
            offered_tools(&auth, self.shared.registry.load().tools(), |d| {
                backend
                    .as_ref()
                    .is_some_and(|b| b.discoverable(&ctx, d, codemcp_mcp::Surface::Search))
            });
        if let (Some(tap), Some(tools)) = (&self.tap, self.shared.tools.upgrade()) {
            tap(super::ChildHandle {
                agent_id: spec.agent_id.clone(),
                ctx: self.shared.ctx("tap"),
                backend: tools,
                registry: self.shared.registry.clone(),
            });
        }
        Ok(())
    }

    async fn turn(
        &self,
        task: String,
        recovery: Option<String>,
    ) -> Result<TurnOutput, TurnFailure> {
        let request = route::route_request(&self.endpoints, &self.options)
            .map_err(|why| fail("no_route", why, true))?;
        let candidates = route::plan(&self.endpoints, &self.options)
            .map_err(|why| fail("no_route", why, true))?;
        let source = self
            .endpoints
            .router()
            .source(&request)
            .map_err(|e| fail("no_route", e.to_string(), true))?;
        let max_output = candidates
            .iter()
            .filter_map(|c| c.max_output)
            .min()
            .map_or(DEFAULT_MAX_OUTPUT, |n| {
                u32::try_from(n.clamp(256, 16_384)).unwrap_or(DEFAULT_MAX_OUTPUT)
            });
        let mut history = self.history.lock().await;
        let input = RunInput {
            instructions: guide_section("Instructions"),
            task,
            checkpoint: recovery,
            route: Arc::new(source),
            budget: self.options.loop_budget(),
            // Each route carries the effort its model accepts; the spawn's own is part of the request above.
            effort: None,
            thinking: None,
            max_output_tokens: max_output,
            history: std::mem::take(&mut *history),
        };
        let outcome = self
            .runner
            .run(
                input,
                &Port(self.shared.clone()),
                &Sink(self.shared.clone()),
                &self.cancel,
            )
            .await;
        history.clone_from(&outcome.messages);
        map_outcome(&outcome)
    }
}

impl LiveAttempt for Live {
    fn resource(&self) -> Value {
        json!({"endpoint": self.endpoint})
    }

    fn start<'a>(&'a self, spec: &'a AttemptSpec) -> BoxFut<'a, Result<TurnOutput, TurnFailure>> {
        Box::pin(async move {
            self.claim(spec)?;
            let recovery = (spec.attempt > 1).then(|| guide_section("Recovery"));
            self.turn(spec.task_prompt.clone(), recovery).await
        })
    }

    fn follow_up<'a>(&'a self, message: String) -> BoxFut<'a, Result<TurnOutput, TurnFailure>> {
        Box::pin(async move { self.turn(message, None).await })
    }

    fn cancel(&self) -> BoxFut<'_, ()> {
        Box::pin(async move { self.cancel.cancel() })
    }

    fn release(&self) -> BoxFut<'_, bool> {
        // Nothing outlives the attempt: the transcript is dropped with it.
        Box::pin(async move { true })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codemcp_llm_api::{ApiError, ErrorClass};

    fn outcome(stop: Stop) -> RunOutcome {
        RunOutcome {
            stop,
            usage_total: Usage::default(),
            turns: 1,
            tool_calls: 0,
            messages: vec![
                Message::user_text("task"),
                Message {
                    role: Role::Assistant,
                    content: vec![ContentBlock::text("all done")],
                },
            ],
        }
    }

    fn failure(stop: Stop) -> ExitInfo {
        map_outcome(&outcome(stop)).err().expect("a failure").info
    }

    #[test]
    fn a_completed_run_shows_the_last_assistant_text() {
        let out = map_outcome(&outcome(Stop::Completed)).ok().expect("output");
        assert_eq!(out.visible, "all done");
    }

    #[test]
    fn final_stops_are_not_retried_and_have_stable_reasons() {
        for (stop, reason) in [
            (Stop::NoCompletion, "no_completion"),
            (
                Stop::BudgetExhausted(BudgetKind::Tokens),
                "budget_exhausted",
            ),
            (Stop::Cancelled, "cancelled"),
            (Stop::ContextExceeded, "context_exceeded"),
            (Stop::InvalidModel("x".into()), "invalid_model"),
        ] {
            let info = failure(stop);
            assert!(!info.retryable && !info.ambiguous_submission);
            assert_eq!(info.reason.as_deref(), Some(reason));
        }
    }

    #[test]
    fn provider_failures_keep_their_retryability_so_the_manager_can_fail_over() {
        let limited = ApiError::new(ErrorClass::RateLimited { retry_after: None }, "slow down");
        let info = failure(Stop::Provider(limited));
        assert!(info.retryable);
        assert_eq!(info.reason.as_deref(), Some("provider_rate_limited"));
        let denied = ApiError::new(ErrorClass::Auth, "bad key");
        assert!(!failure(Stop::Provider(denied)).retryable);
    }

    #[test]
    fn a_tool_of_unknown_fate_is_never_replayed() {
        let info = failure(Stop::ToolFateUnknown {
            tool: "write_file".into(),
            message: "host went away".into(),
        });
        assert!(info.ambiguous_submission && !info.retryable);
    }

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
            content: vec![json!({"type": "text", "text": "é".repeat(MAX_RESULT_BYTES)})],
            ..ToolOutput::default()
        };
        let text = render(&big);
        assert!(text.ends_with(TRUNCATED));
        assert!(text.len() <= MAX_RESULT_BYTES + TRUNCATED.len());
    }

    #[test]
    fn only_an_effectful_call_that_may_have_run_is_unknown() {
        let gone = ToolFailure {
            code: ErrorCode::RemoteDisconnected.to_string(),
            message: "disconnected".into(),
        };
        assert!(matches!(
            classify_failure(&gone, true),
            ToolResult::Unknown { .. }
        ));
        assert!(matches!(
            classify_failure(&gone, false),
            ToolResult::Error { .. }
        ));
        let denied = ToolFailure {
            code: ErrorCode::ApprovalDenied.to_string(),
            message: "no".into(),
        };
        assert!(matches!(
            classify_failure(&denied, true),
            ToolResult::Error { .. }
        ));
    }

    #[test]
    fn the_prompt_comes_from_the_guide() {
        assert!(guide_section("Instructions").contains("agent_complete"));
        assert!(guide_section("Recovery").contains("earlier attempt"));
    }
}
