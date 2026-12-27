//! The agent loop: request, stream, validate, execute tools, repeat.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use codemcp_llm_api::{
    ApiError, CancellationToken, ContentBlock, ErrorClass, Message, ModelClient, Request, Role,
    StopReason, StreamEvent, ThinkingConfig, ToolSpec, Usage,
};

use crate::budget::{Budget, BudgetKind};
use crate::clock::Clock;
use crate::context::{
    self, HIGH_WATER_PERCENT, LOW_WATER_PERCENT, estimate_fixed, estimate_messages,
};
use crate::exec::{Env, Finished, PendingCall};
use crate::port::{RunSink, ToolPort};
use crate::progress::Progress;
use crate::route::{RouteLabel, RouteSource};

/// The fixed user message sent once when the model ends its turn without completing.
pub const NUDGE_MESSAGE: &str = "You ended your turn without calling the completion tool. \
If the task is finished, call the completion tool now to report the result; otherwise continue \
working with the available tools.";

/// Everything a run needs.
pub struct RunInput {
    /// System prompt.
    pub instructions: String,
    /// The task (first user message).
    pub task: String,
    /// Continuation text appended to the first user message (after a blank line).
    pub checkpoint: Option<String>,
    /// Where requests go.
    pub route: Arc<dyn RouteSource>,
    /// Mandatory limits.
    pub budget: Budget,
    /// Reasoning effort override; the route's effort is used when `None`.
    pub effort: Option<String>,
    /// Thinking configuration.
    pub thinking: Option<ThinkingConfig>,
    /// Output cap per request.
    pub max_output_tokens: u32,
    /// Transcript of an earlier run (`RunOutcome::messages`). When non-empty the run starts
    /// from it and appends `task` as a new user message; `checkpoint` is then ignored and
    /// the budget, nudge and counters start fresh. Empty for a first run.
    pub history: Vec<Message>,
}

/// Why the run ended.
#[derive(Debug, Clone, PartialEq)]
pub enum Stop {
    /// A tool result with `ends_run`.
    Completed,
    /// The model ended its turn twice without calling the completion tool (one nudge sent).
    NoCompletion,
    /// A limit tripped.
    BudgetExhausted(BudgetKind),
    /// The cancellation token fired.
    Cancelled,
    /// The conversation does not fit the model even after eliding old tool results.
    ContextExceeded,
    /// The provider failed and no retry is left (or the error is not retryable).
    Provider(ApiError),
    /// A tool was dispatched but its outcome is unknown. Nothing was replayed.
    ToolFateUnknown {
        /// Tool name.
        tool: String,
        /// Port's message.
        message: String,
    },
    /// The model or route is unusable (no route, filtered response, malformed tool call ids).
    InvalidModel(String),
    /// The budget has a zero limit.
    InvalidBudget(String),
}

/// Result of a run.
#[derive(Debug, Clone, PartialEq)]
pub struct RunOutcome {
    /// Why it ended.
    pub stop: Stop,
    /// Tokens used over all requests (failed attempts that reported usage included).
    pub usage_total: Usage,
    /// Completed model requests.
    pub turns: u32,
    /// Tool calls dispatched to the port.
    pub tool_calls: u32,
    /// The full in-memory transcript at the end of the run (assistant blocks verbatim,
    /// elided placeholders as they stand). Pass it as `RunInput::history` to continue.
    pub messages: Vec<Message>,
}

/// Loop tuning (everything else is in [`RunInput`]).
#[derive(Debug, Clone, Copy)]
pub struct LoopConfig {
    /// Attempts per model request, the first included.
    pub max_attempts: u32,
    /// First backoff before retrying the same target.
    pub backoff_base: Duration,
    /// Upper bound of the exponential backoff.
    pub backoff_cap: Duration,
    /// Upper bound of a honored `Retry-After`.
    pub max_retry_after: Duration,
    /// Minimum time between progress lines.
    pub progress_interval: Duration,
    /// Concurrent read-only tool calls per turn.
    pub max_parallel_tools: usize,
}

impl Default for LoopConfig {
    fn default() -> Self {
        Self {
            max_attempts: 4,
            backoff_base: Duration::from_millis(500),
            backoff_cap: Duration::from_secs(30),
            max_retry_after: Duration::from_secs(60),
            progress_interval: Duration::from_secs(1),
            max_parallel_tools: 4,
        }
    }
}

/// Runs agents. Holds no per-run state.
pub struct AgentLoop {
    clock: Arc<dyn Clock>,
    cfg: LoopConfig,
}

#[derive(Default)]
struct Counters {
    usage: Usage,
    turns: u32,
    tool_calls: u32,
}

fn add_usage(t: &mut Usage, u: &Usage) {
    t.input += u.input;
    t.output += u.output;
    t.cache_read += u.cache_read;
    t.cache_write += u.cache_write;
    t.reasoning += u.reasoning;
}

fn total_tokens(u: &Usage) -> u64 {
    u.input + u.output + u.cache_read + u.cache_write
}

struct Turn {
    blocks: Vec<ContentBlock>,
    stop_reason: StopReason,
    usage: Usage,
    bad_args: HashMap<String, String>,
}

enum AttemptErr {
    Cancelled,
    Api(ApiError, Option<Usage>),
}

fn push_user_text(messages: &mut Vec<Message>, text: &str) {
    match messages.last_mut() {
        Some(m) if m.role == Role::User => m.content.push(ContentBlock::text(text)),
        _ => messages.push(Message::user_text(text)),
    }
}

fn retryable(e: &ApiError) -> bool {
    e.retryable
        && matches!(
            e.class,
            ErrorClass::RateLimited { .. }
                | ErrorClass::Overloaded
                | ErrorClass::Server
                | ErrorClass::Network
                | ErrorClass::Timeout
        )
}

impl AgentLoop {
    /// A loop with default tuning.
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self::with_config(clock, LoopConfig::default())
    }

    /// A loop with explicit tuning.
    pub fn with_config(clock: Arc<dyn Clock>, cfg: LoopConfig) -> Self {
        Self { clock, cfg }
    }

    /// Run to a stop condition. The transcript lives only in this call's memory.
    pub async fn run(
        &self,
        input: RunInput,
        port: &dyn ToolPort,
        sink: &dyn RunSink,
        cancel: &CancellationToken,
    ) -> RunOutcome {
        let mut acc = Counters::default();
        let mut messages = Vec::new();
        let stop = self
            .drive(&input, port, sink, cancel, &mut acc, &mut messages)
            .await;
        RunOutcome {
            messages,
            stop,
            usage_total: acc.usage,
            turns: acc.turns,
            tool_calls: acc.tool_calls,
        }
    }

    fn budget_hit(
        &self,
        b: &Budget,
        acc: &Counters,
        started: std::time::Instant,
    ) -> Option<BudgetKind> {
        if acc.turns >= b.max_turns {
            Some(BudgetKind::Turns)
        } else if total_tokens(&acc.usage) >= b.max_tokens {
            Some(BudgetKind::Tokens)
        } else if self.clock.now().saturating_duration_since(started) >= b.max_wall {
            Some(BudgetKind::WallTime)
        } else {
            None
        }
    }

    async fn drive(
        &self,
        input: &RunInput,
        port: &dyn ToolPort,
        sink: &dyn RunSink,
        cancel: &CancellationToken,
        acc: &mut Counters,
        messages: &mut Vec<Message>,
    ) -> Stop {
        if let Err(e) = input.budget.validate() {
            return Stop::InvalidBudget(e);
        }
        let started = self.clock.now();
        if input.history.is_empty() {
            let first = match &input.checkpoint {
                Some(c) => format!("{}\n\n{c}", input.task),
                None => input.task.clone(),
            };
            messages.push(Message::user_text(first));
        } else {
            messages.clone_from(&input.history);
            push_user_text(messages, &input.task);
        }
        let mut nudged = false;
        let mut last_label: Option<RouteLabel> = None;

        loop {
            if cancel.is_cancelled() {
                return Stop::Cancelled;
            }
            if let Some(k) = self.budget_hit(&input.budget, acc, started) {
                return Stop::BudgetExhausted(k);
            }
            let tools = port.tools();
            let specs: Vec<ToolSpec> = tools.iter().map(|t| t.spec.clone()).collect();

            let turn = match self
                .request(input, &specs, messages, sink, cancel, acc, &mut last_label)
                .await
            {
                Ok(t) => t,
                Err(stop) => return stop,
            };
            acc.turns += 1;

            if turn.stop_reason == StopReason::ContentFilter {
                return Stop::InvalidModel("the provider filtered or refused the response".into());
            }
            let mut calls = Vec::new();
            let mut seen = HashSet::new();
            for b in &turn.blocks {
                if let ContentBlock::ToolUse {
                    id, name, input, ..
                } = b
                {
                    if id.is_empty() || !seen.insert(id.clone()) {
                        return Stop::InvalidModel(
                            "the model produced an empty or duplicate tool call id".into(),
                        );
                    }
                    calls.push(PendingCall {
                        id: id.clone(),
                        name: name.clone(),
                        input: input.clone(),
                        arg_error: turn.bad_args.get(id).cloned(),
                    });
                }
            }
            if !turn.blocks.is_empty() {
                messages.push(Message::assistant(turn.blocks));
            }
            if calls.is_empty() {
                if nudged {
                    return Stop::NoCompletion;
                }
                nudged = true;
                sink.event("nudge", "asked the model to call the completion tool");
                push_user_text(messages, NUDGE_MESSAGE);
                continue;
            }
            let env = Env {
                port,
                sink,
                cancel,
                clock: self.clock.as_ref(),
                budget: &input.budget,
                started,
                max_parallel: self.cfg.max_parallel_tools,
            };
            match env.run(calls, &tools, &mut acc.tool_calls).await {
                Finished::Results(r) => messages.push(Message::tool_results(r)),
                Finished::Completed(r) => {
                    messages.push(Message::tool_results(r));
                    return Stop::Completed;
                }
                Finished::Stop(s) => return s,
            }
        }
    }

    /// One model request with route failover, retry and context management.
    #[allow(clippy::too_many_arguments)]
    async fn request(
        &self,
        input: &RunInput,
        specs: &[ToolSpec],
        messages: &mut [Message],
        sink: &dyn RunSink,
        cancel: &CancellationToken,
        acc: &mut Counters,
        last_label: &mut Option<RouteLabel>,
    ) -> Result<Turn, Stop> {
        let fixed = estimate_fixed(&input.instructions, specs);
        let mut route = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(Stop::Cancelled),
            r = input.route.first() => r,
        }
        .ok_or_else(|| Stop::InvalidModel("no model route is available".into()))?;
        let mut attempt = 1;
        loop {
            if last_label.as_ref() != Some(&route.label) {
                sink.routed(&route.label);
                *last_label = Some(route.label.clone());
            }
            if let Some(window) = route.context_window {
                let est = fixed + estimate_messages(messages);
                let high = window / 100 * HIGH_WATER_PERCENT;
                if est > high {
                    let low = window / 100 * LOW_WATER_PERCENT;
                    let (n, after) = context::elide_oldest(messages, est, low);
                    if n > 0 {
                        sink.event("elided", &format!("{n} old tool results"));
                    }
                    if after > high {
                        return Err(Stop::ContextExceeded);
                    }
                }
            }
            let req = Request {
                model: route.label.model.clone(),
                system: Some(input.instructions.clone()),
                messages: messages.to_vec(),
                tools: specs.to_vec(),
                max_output_tokens: Some(input.max_output_tokens),
                effort: input.effort.clone().or_else(|| route.label.effort.clone()),
                thinking: input.thinking.clone(),
                ..Request::default()
            };
            let began = self.clock.now();
            let result = self
                .attempt(route.client.as_ref(), &req, sink, cancel)
                .await;
            let latency = self.clock.now().saturating_duration_since(began);
            let err = match result {
                Ok(turn) => {
                    if let Some(l) = route.lease.take() {
                        l.success();
                    }
                    add_usage(&mut acc.usage, &turn.usage);
                    sink.usage(&turn.usage, latency);
                    return Ok(turn);
                }
                Err(AttemptErr::Cancelled) => return Err(Stop::Cancelled),
                Err(AttemptErr::Api(e, usage)) => {
                    if let Some(u) = usage {
                        add_usage(&mut acc.usage, &u);
                        sink.usage(&u, latency);
                    }
                    e
                }
            };
            if let Some(l) = route.lease.take() {
                l.failure(&err);
            }
            if cancel.is_cancelled() || err.class == ErrorClass::Cancelled {
                return Err(Stop::Cancelled);
            }
            if err.class == ErrorClass::ContextLength {
                // Not a plain retry: shrink the transcript first, give up when nothing is left.
                let (n, _) = context::elide_oldest(messages, u64::MAX, 0);
                if n == 0 {
                    return Err(Stop::ContextExceeded);
                }
                sink.event("elided", &format!("{n} old tool results"));
            } else if !retryable(&err) {
                return Err(Stop::Provider(err));
            }
            if attempt >= self.cfg.max_attempts {
                return Err(Stop::Provider(err));
            }
            let next = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(Stop::Cancelled),
                r = input.route.next(&err) => r,
            };
            let Some(next) = next else {
                return Err(Stop::Provider(err));
            };
            sink.event(
                "retry",
                &format!("attempt {attempt} failed: {:?}", err.class),
            );
            if next.same_target(&route.label) {
                let delay = self.backoff(attempt, &err);
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Err(Stop::Cancelled),
                    _ = tokio::time::sleep(delay) => {}
                }
            }
            attempt += 1;
            route = next;
        }
    }

    fn backoff(&self, attempt: u32, err: &ApiError) -> Duration {
        let exp = self
            .cfg
            .backoff_base
            .saturating_mul(1u32 << (attempt - 1).min(20))
            .min(self.cfg.backoff_cap);
        match &err.class {
            ErrorClass::RateLimited {
                retry_after: Some(ra),
            } => exp.max((*ra).min(self.cfg.max_retry_after)),
            _ => exp,
        }
    }

    /// Stream one response. Nothing is executed here, so any failure can be retried whole.
    async fn attempt(
        &self,
        client: &dyn ModelClient,
        req: &Request,
        sink: &dyn RunSink,
        cancel: &CancellationToken,
    ) -> Result<Turn, AttemptErr> {
        let mut stream = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(AttemptErr::Cancelled),
            r = client.stream(req, cancel) => r.map_err(|e| AttemptErr::Api(e, None))?,
        };
        let mut progress = Progress::new(sink, self.clock.as_ref(), self.cfg.progress_interval);
        let mut blocks: BTreeMap<usize, ContentBlock> = BTreeMap::new();
        let mut bad_args = HashMap::new();
        let mut usage: Option<Usage> = None;
        loop {
            let ev = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(AttemptErr::Cancelled),
                ev = stream.next() => ev,
            };
            match ev {
                // Not the model's reasoning: what it thinks is not for whoever reads the progress.
                Some(StreamEvent::TextDelta { text, .. }) => progress.push(&text),
                Some(StreamEvent::ToolUseError { id, message, .. }) => {
                    bad_args.insert(id, message);
                }
                Some(StreamEvent::BlockDone { index, block }) => {
                    blocks.insert(index, block);
                }
                Some(StreamEvent::Usage(u)) => usage = Some(u),
                Some(StreamEvent::Done { stop_reason }) => {
                    progress.flush();
                    return Ok(Turn {
                        blocks: blocks.into_values().collect(),
                        stop_reason,
                        usage: usage.unwrap_or_default(),
                        bad_args,
                    });
                }
                Some(StreamEvent::Error(e)) => {
                    progress.flush();
                    return Err(AttemptErr::Api(e, usage));
                }
                Some(_) => {}
                None => {
                    progress.flush();
                    return Err(AttemptErr::Api(
                        ApiError::new(ErrorClass::Network, "the stream ended without completing"),
                        usage,
                    ));
                }
            }
        }
    }
}
