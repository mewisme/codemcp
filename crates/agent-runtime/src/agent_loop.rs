//! The agent loop: request, stream, validate, execute tools, repeat.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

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
use crate::pool::RETRY_AFTER_CEILING;
use crate::port::{RunSink, ToolPort};
use crate::progress::Progress;
use crate::route::{NoRoute, Route, RouteLabel, RouteSource, is_refusal};

/// The fixed user message sent once when the model ends its turn without completing.
pub const NUDGE_MESSAGE: &str = "You ended your turn without calling the completion tool. \
If the task is finished, call the completion tool now to report the result; otherwise continue \
working with the available tools.";

/// Output cap of a request to a model that is known to allow at least this much.
pub const USUAL_OUTPUT: u32 = 16_384;
/// Output cap after an answer was cut off, when the model is known to allow it.
pub const RAISED_OUTPUT: u32 = 65_536;
/// Lowest output cap that is ever sent.
pub const MIN_OUTPUT: u32 = 256;

fn cut_off_message(limit: u32) -> String {
    format!(
        "Your answer was cut off at the output limit of {limit} tokens. Do not start over: go on with \
the next step in a shorter answer, and split long content over several smaller tool calls."
    )
}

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
    /// Output cap per request to a model whose own limit is not known.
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
    /// Two answers in a row were cut off at the output limit.
    OutputLimit {
        /// The limit of the last one, in tokens.
        limit: u32,
    },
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
    /// Attempts per model request, the first included. Waiting for a rate limited account and
    /// moving on after a refusal do not count: the budget and the number of routes bound them.
    pub max_attempts: u32,
    /// First backoff before retrying the same target.
    pub backoff_base: Duration,
    /// Upper bound of the exponential backoff.
    pub backoff_cap: Duration,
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
    /// The output cap the request was sent with.
    output_cap: u32,
}

/// What bounds the waits of a run.
struct Limits<'a> {
    budget: &'a Budget,
    started: Instant,
    cancel: &'a CancellationToken,
}

/// The output cap of a request over `route`, whose input is about `input` tokens.
fn output_cap(route: &Route, unknown: u32, raised: bool, input: u64) -> u32 {
    let Some(max) = route.max_output else {
        return unknown;
    };
    let most = |cap: u32| {
        u32::try_from(max)
            .unwrap_or(u32::MAX)
            .min(cap)
            .max(MIN_OUTPUT)
    };
    let usual = most(USUAL_OUTPUT);
    if !raised {
        return usual;
    }
    // Providers refuse a cap that does not fit the window beside the input. The estimate is rough.
    let room = route.context_window.map_or(u64::MAX, |w| {
        w.saturating_sub(input.saturating_add(input / 4))
    });
    most(RAISED_OUTPUT)
        .min(u32::try_from(room).unwrap_or(u32::MAX))
        .max(usual)
}

/// A turn without tool calls as it may be sent back: providers refuse reasoning that no answer
/// follows.
fn answered(mut blocks: Vec<ContentBlock>) -> Vec<ContentBlock> {
    let end = blocks
        .iter()
        .rposition(|b| matches!(b, ContentBlock::Text { .. }))
        .map_or(0, |i| i + 1);
    blocks.truncate(end);
    blocks
}

/// The transcript as `to` may read it. Items a provider made for its own replay (encrypted
/// reasoning, item ids) mean nothing to another account, which may refuse the request for them.
/// `origins` says which route produced the assistant message at an index; messages of an earlier run
/// have none and stay as they are.
fn readable_by(
    messages: &[Message],
    origins: &[(usize, RouteLabel)],
    to: &RouteLabel,
) -> Vec<Message> {
    let mut out = messages.to_vec();
    for (at, _) in origins.iter().filter(|(_, from)| !from.same_account(to)) {
        let content = &mut out[*at].content;
        content.retain(|b| !matches!(b, ContentBlock::Opaque { .. }));
        for b in content {
            if let ContentBlock::ToolUse { item_id, .. } = b {
                *item_id = None;
            }
        }
    }
    out
}

/// The rate limit that ends a run, with the time until an account can be tried again. The pool
/// cools an account for an hour at most; what the provider asked for beyond that is said as it was.
fn limited(mut e: ApiError, wait: Duration) -> ApiError {
    if let ErrorClass::RateLimited { retry_after } = &mut e.class {
        let asked = retry_after.filter(|d| *d > RETRY_AFTER_CEILING);
        *retry_after = Some(asked.unwrap_or(wait));
    }
    e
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
        // The last answer was cut off at the output limit.
        let mut cut_off = false;
        let mut last_label: Option<RouteLabel> = None;
        let mut origins = Vec::new();
        let limits = Limits {
            budget: &input.budget,
            started,
            cancel,
        };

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
                .request(
                    input,
                    &specs,
                    messages,
                    &origins,
                    sink,
                    &limits,
                    acc,
                    &mut last_label,
                    cut_off,
                )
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
            let at_limit = turn.stop_reason == StopReason::MaxTokens;
            if at_limit
                && let Some(last) = calls.last_mut()
                && last.arg_error.is_none()
                && last.input.as_object().is_none_or(|o| o.is_empty())
            {
                // Nobody can tell a call without arguments from one that lost them.
                last.arg_error = Some("the answer was cut off at the output limit".into());
            }
            let was_cut_off = std::mem::replace(
                &mut cut_off,
                at_limit && calls.last().is_none_or(|c| c.arg_error.is_some()),
            );
            if cut_off && was_cut_off {
                return Stop::OutputLimit {
                    limit: turn.output_cap,
                };
            }
            let blocks = if calls.is_empty() {
                answered(turn.blocks)
            } else {
                turn.blocks
            };
            if !blocks.is_empty() {
                origins.extend(last_label.clone().map(|from| (messages.len(), from)));
                messages.push(Message::assistant(blocks));
            }
            if calls.is_empty() && cut_off {
                sink.event("cut_off", "the answer reached the output limit");
                push_user_text(messages, &cut_off_message(turn.output_cap));
                continue;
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
                Finished::Results(r) => {
                    messages.push(Message::tool_results(r));
                    if cut_off {
                        sink.event("cut_off", "the answer reached the output limit");
                        push_user_text(messages, &cut_off_message(turn.output_cap));
                    }
                }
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
        origins: &[(usize, RouteLabel)],
        sink: &dyn RunSink,
        limits: &Limits<'_>,
        acc: &mut Counters,
        last_label: &mut Option<RouteLabel>,
        raise_output: bool,
    ) -> Result<Turn, Stop> {
        let cancel = limits.cancel;
        let source = input.route.as_ref();
        let fixed = estimate_fixed(&input.instructions, specs);
        let first = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(Stop::Cancelled),
            r = source.first() => r,
        };
        let (mut route, _) = self.settle(source, first, None, sink, limits).await?;
        let mut attempt = 1;
        loop {
            if last_label.as_ref() != Some(&route.label) {
                sink.routed(&route.label);
                *last_label = Some(route.label.clone());
            }
            let mut est = fixed + estimate_messages(messages);
            if let Some(window) = route.context_window {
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
                    est = after;
                }
            }
            let output_cap = output_cap(&route, input.max_output_tokens, raise_output, est);
            let req = Request {
                model: route.label.model.clone(),
                system: Some(input.instructions.clone()),
                messages: readable_by(messages, origins, &route.label),
                tools: specs.to_vec(),
                max_output_tokens: Some(output_cap),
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
                Ok(mut turn) => {
                    turn.output_cap = output_cap;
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
            // An account that is rate limited cools down in its pool, which paces the retries.
            let mut paced = false;
            if let Some(l) = route.lease.take() {
                paced = err.retryable && matches!(err.class, ErrorClass::RateLimited { .. });
                l.failure(&err);
            }
            let refused = is_refusal(&err);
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
            } else if !refused && !retryable(&err) {
                return Err(Stop::Provider(err));
            }
            if !refused && !paced {
                if attempt >= self.cfg.max_attempts {
                    return Err(Stop::Provider(err));
                }
                attempt += 1;
            }
            let next = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(Stop::Cancelled),
                r = source.next(&err) => r,
            };
            let (next, waited) = self.settle(source, next, Some(&err), sink, limits).await?;
            if !waited && next.same_target(&route.label) {
                if refused {
                    return Err(Stop::Provider(err));
                }
                self.pause(self.backoff(attempt.max(2) - 1, &err), &err, sink, limits)
                    .await?;
            }
            let status = err
                .status
                .map_or_else(String::new, |s| format!(" (HTTP {s})"));
            sink.event(
                "retry",
                &format!("a model request failed{status}: {}", err.message),
            );
            route = next;
        }
    }

    /// The route to use, waiting while every one is rate limited. Says whether it waited.
    /// `failed` is the failure the route is needed after.
    async fn settle(
        &self,
        source: &dyn RouteSource,
        mut found: Result<Route, NoRoute>,
        failed: Option<&ApiError>,
        sink: &dyn RunSink,
        limits: &Limits<'_>,
    ) -> Result<(Route, bool), Stop> {
        let mut waited = false;
        loop {
            match found {
                Ok(route) => return Ok((route, waited)),
                Err(NoRoute::Exhausted(cause)) => {
                    return Err(match failed.cloned().or(cause) {
                        Some(e) => Stop::Provider(e),
                        None => Stop::InvalidModel("no model route is available".into()),
                    });
                }
                Err(NoRoute::Cooling { until, cause }) => {
                    let wait = until.saturating_duration_since(self.clock.now());
                    self.pause(wait, &cause, sink, limits).await?;
                    waited = true;
                    found = tokio::select! {
                        biased;
                        _ = limits.cancel.cancelled() => return Err(Stop::Cancelled),
                        r = source.first() => r,
                    };
                }
            }
        }
    }

    /// Wait before the next request. A wait the budget does not allow ends the run now, with the
    /// reason for the wait instead of an exhausted budget later.
    async fn pause(
        &self,
        wait: Duration,
        why: &ApiError,
        sink: &dyn RunSink,
        limits: &Limits<'_>,
    ) -> Result<(), Stop> {
        let spent = self.clock.now().saturating_duration_since(limits.started);
        if wait >= limits.budget.max_wall.saturating_sub(spent) {
            return Err(Stop::Provider(limited(why.clone(), wait)));
        }
        let limit = matches!(why.class, ErrorClass::RateLimited { .. });
        if limit {
            sink.waiting(Some((why, wait)));
        }
        let done = tokio::select! {
            biased;
            _ = limits.cancel.cancelled() => Err(Stop::Cancelled),
            _ = tokio::time::sleep(wait) => Ok(()),
        };
        if limit {
            sink.waiting(None);
        }
        done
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
            } => exp.max(*ra),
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
                        output_cap: 0,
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
