//! One run: what it was admitted with, what is known about it, and how it is shown. Everything lives in memory.

use super::authority::RunAuthority;
use super::request::Options;
use codemcp_agent_runtime::{BudgetKind, RouteLabel, RunOutcome, Stop, ToolInfo};
use codemcp_llm_api::{ApiError, CancellationToken, ErrorClass, Usage};
use codemcp_mcp::CallCtx;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// Longest result kept, in bytes.
pub const MAX_RESULT_BYTES: usize = 64 * 1024;
/// Events kept of one run.
const MAX_EVENTS: usize = 40;
/// Longest text of an event, in bytes.
const MAX_NOTE: usize = 400;
/// Longest text about a failure or a wait, in bytes.
const MAX_DETAIL: usize = 800;

/// Where a run is in its life.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    /// Admitted, waiting for a free place.
    Queued,
    /// The model is working.
    Running,
    /// The model reported a result.
    Completed,
    /// It ended without one.
    Failed,
    /// Its caller or the owner stopped it.
    Cancelled,
    /// The workspace was released or the gateway stopped.
    Interrupted,
    /// A call with effects was in flight and its outcome could not be verified.
    Unknown,
}

impl State {
    /// The wire word.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
            Self::Unknown => "unknown",
        }
    }

    /// Nothing more happens.
    pub fn ended(self) -> bool {
        !matches!(self, Self::Queued | Self::Running)
    }
}

/// Text cut at a character boundary, and whether anything was cut.
pub fn cut(text: &str, max: usize) -> (String, bool) {
    if text.len() <= max {
        return (text.to_owned(), false);
    }
    let mut at = max;
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    (text[..at].to_owned(), true)
}

/// Milliseconds since the epoch.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0))
}

/// What changes while a run works.
pub struct Live {
    /// State now.
    pub state: State,
    /// Set by whoever stops the run: how it ends when nothing else happened first.
    pub stopped: Option<(State, &'static str)>,
    /// Why it ended.
    pub reason: Option<String>,
    /// More about the reason; while the run works, what it waits for.
    pub detail: Option<String>,
    /// The report and whether it was cut.
    pub result: Option<(String, bool)>,
    /// Where the last request went.
    pub route: Option<RouteLabel>,
    /// Tokens so far.
    pub usage: Usage,
    /// Model requests so far.
    pub requests: u64,
    /// Tool calls so far.
    pub tool_calls: u64,
    /// The last progress line.
    pub progress: Option<String>,
    /// What happened, oldest first: time, kind, note.
    pub events: VecDeque<(u64, String, String)>,
    /// When it left the queue.
    pub started_ms: Option<u64>,
    /// When it ended.
    pub finished_ms: Option<u64>,
    /// The tools the model is offered.
    pub offered: Vec<ToolInfo>,
    /// Calls with effects dispatched so far.
    pub dispatched: u64,
}

/// One admitted task.
pub struct Run {
    /// Run id.
    pub id: String,
    /// What every tool call of the run carries: the caller as it was, with a session only this run has.
    pub ctx: CallCtx,
    /// The caller's name for it.
    pub title: Option<String>,
    /// What the model is told to do.
    pub task: String,
    /// What it may do.
    pub authority: RunAuthority,
    /// Model, effort, workload and budget.
    pub options: Options,
    /// Idempotency key of the request and the digest of its arguments.
    pub key: Option<(String, String)>,
    /// Stops the loop.
    pub cancel: CancellationToken,
    /// When it was admitted.
    pub created_ms: u64,
    live: Mutex<Live>,
}

impl Run {
    /// A queued run.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        id: String,
        ctx: CallCtx,
        title: Option<String>,
        task: String,
        authority: RunAuthority,
        options: Options,
        key: Option<(String, String)>,
    ) -> Self {
        Self {
            id,
            ctx,
            title,
            task,
            authority,
            options,
            key,
            cancel: CancellationToken::new(),
            created_ms: now_ms(),
            live: Mutex::new(Live {
                state: State::Queued,
                stopped: None,
                reason: None,
                detail: None,
                result: None,
                route: None,
                usage: Usage::default(),
                requests: 0,
                tool_calls: 0,
                progress: None,
                events: VecDeque::new(),
                started_ms: None,
                finished_ms: None,
                offered: Vec::new(),
                dispatched: 0,
            }),
        }
    }

    /// The changing part. Never held across an await.
    pub fn live(&self) -> MutexGuard<'_, Live> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The state now.
    pub fn state(&self) -> State {
        self.live().state
    }

    /// Asks the run to end as `(state, reason)`. A queued run ends at once. The first request counts.
    pub fn stop(&self, state: State, reason: &'static str) {
        {
            let mut l = self.live();
            if l.state.ended() {
                return;
            }
            if l.stopped.is_none() {
                l.stopped = Some((state, reason));
            }
            if l.state == State::Queued {
                l.state = state;
                l.reason = Some(reason.to_owned());
                l.finished_ms = Some(now_ms());
            }
        }
        self.cancel.cancel();
    }

    /// Records how the loop ended. A run that reported its result is completed even when it was asked to stop
    /// meanwhile; a call of unverified outcome is never hidden behind a cancellation.
    pub fn finish(&self, end: End) {
        let mut l = self.live();
        if l.state.ended() {
            return;
        }
        let (state, reason, detail) = match (end, l.stopped) {
            (End::Completed, _) if l.result.is_some() => (State::Completed, None, None),
            (End::Completed, _) => (
                State::Failed,
                Some("no_completion".to_owned()),
                Some("the model ended without a result".to_owned()),
            ),
            (End::Unknown { reason, detail }, _) => (State::Unknown, Some(reason), Some(detail)),
            (End::Failed { .. }, Some((s, r))) => (s, Some(r.to_owned()), None),
            (End::Failed { reason, detail }, None) => {
                let state = if reason == "cancelled" {
                    State::Cancelled
                } else {
                    State::Failed
                };
                (state, Some(reason), Some(detail))
            }
        };
        l.state = state;
        l.reason = reason;
        l.detail = detail.map(|d| cut(&d, MAX_DETAIL).0);
        l.finished_ms = Some(now_ms());
        l.offered = Vec::new();
    }

    /// Adds an event; the oldest go first.
    pub fn event(&self, kind: &str, note: &str) {
        let mut l = self.live();
        if l.events.len() >= MAX_EVENTS {
            l.events.pop_front();
        }
        l.events
            .push_back((now_ms(), kind.to_owned(), cut(note, MAX_NOTE).0));
    }

    /// The run without its result. The account is the owner's business only.
    pub fn view(&self, owner: bool) -> Value {
        let l = self.live();
        let u = &l.usage;
        let mut v = json!({
            "runId": self.id,
            "title": self.title,
            "state": l.state.as_str(),
            "principal": self.ctx.caller,
            "workload": super::request::workload_name(self.options.workload),
            "scopes": self.authority.scopes.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
            "route": l.route.as_ref().map(|r| json!({
                "endpoint": r.endpoint, "model": r.model, "effort": r.effort,
            })),
            "budget": self.options.budget.to_json(),
            "usage": {
                "requests": l.requests, "inputTokens": u.input, "outputTokens": u.output,
                "cacheReadTokens": u.cache_read, "cacheWriteTokens": u.cache_write,
                "reasoningTokens": u.reasoning, "toolCalls": l.tool_calls,
            },
            "progress": l.progress,
            "reason": l.reason,
            "detail": l.detail,
            "createdAtMs": self.created_ms,
            "startedAtMs": l.started_ms,
            "finishedAtMs": l.finished_ms,
        });
        if owner && let Some(r) = &l.route {
            v["route"]["account"] = json!(r.account);
        }
        v
    }

    /// The run with its result and events.
    pub fn detail(&self, owner: bool) -> Value {
        let mut v = self.view(owner);
        let l = self.live();
        v["result"] = l
            .result
            .as_ref()
            .map_or(Value::Null, |(t, c)| json!({"text": t, "truncated": c}));
        v["events"] = l
            .events
            .iter()
            .map(|(at, kind, note)| json!({"atMs": at, "kind": kind, "note": note}))
            .collect();
        v
    }
}

/// How the loop ended, before it is weighed against a request to stop.
#[derive(Debug, PartialEq, Eq)]
pub enum End {
    /// The model called the ending tool.
    Completed,
    /// It ended without a result.
    Failed {
        /// Reason code.
        reason: String,
        /// For people.
        detail: String,
    },
    /// A call with effects has no known outcome.
    Unknown {
        /// Reason code.
        reason: String,
        /// For people.
        detail: String,
    },
}

/// A time as people say it, rounded up.
fn span(d: Duration) -> String {
    let secs = d.as_secs() + u64::from(d.subsec_nanos() > 0);
    match secs {
        0..=119 => format!("{secs} s"),
        120..=7199 => format!("{} min", secs.div_ceil(60)),
        _ => format!("{} h", secs.div_ceil(3600)),
    }
}

fn status_text(e: &ApiError) -> String {
    e.status
        .map_or_else(String::new, |s| format!(" (HTTP {s})"))
}

/// What a run waits for while the provider limits its requests.
pub(super) fn waiting_text(e: &ApiError, wait: Duration) -> String {
    cut(
        &format!(
            "Waiting {} because the provider limits the rate{}: {}",
            span(wait),
            status_text(e),
            e.message
        ),
        MAX_DETAIL,
    )
    .0
}

/// Why the provider's answer ended a run. The time to retry comes first: a long message is cut.
fn provider_text(e: &ApiError) -> String {
    let again = match &e.class {
        ErrorClass::RateLimited {
            retry_after: Some(d),
        } => format!(" It can be tried again in {}.", span(*d)),
        _ => String::new(),
    };
    let what = match (&e.class, e.status) {
        (ErrorClass::RateLimited { .. }, _) => "the provider limits the requests",
        (_, Some(_)) => "the provider refused or failed",
        (_, None) => "the request to the provider failed",
    };
    format!("{what}{}.{again} It says: {}", status_text(e), e.message)
}

impl End {
    /// A failure.
    pub fn failed(reason: &str, detail: impl Into<String>) -> Self {
        Self::Failed {
            reason: reason.to_owned(),
            detail: detail.into(),
        }
    }

    /// From the loop's outcome.
    pub fn of(outcome: &RunOutcome) -> Self {
        match &outcome.stop {
            Stop::Completed => Self::Completed,
            Stop::NoCompletion => Self::failed(
                "no_completion",
                "the model ended its turn twice without reporting a result",
            ),
            Stop::OutputLimit { limit } => Self::failed(
                "output_limit",
                format!(
                    "two answers in a row were cut off at the output limit of {limit} tokens; ask for a shorter result or smaller steps, or let the owner set a larger answer for the model"
                ),
            ),
            Stop::BudgetExhausted(k) => Self::failed(
                "budget_exhausted",
                format!(
                    "the budget of {} ran out",
                    match k {
                        BudgetKind::Turns => "model requests",
                        BudgetKind::ToolCalls => "tool calls",
                        BudgetKind::Tokens => "tokens",
                        BudgetKind::WallTime => "time",
                    }
                ),
            ),
            Stop::Cancelled => Self::failed("cancelled", "the run was cancelled"),
            Stop::ContextExceeded => Self::failed(
                "context_exceeded",
                "the conversation no longer fits the model",
            ),
            Stop::InvalidModel(m) => Self::failed("invalid_model", m.clone()),
            Stop::InvalidBudget(m) => Self::failed("invalid_budget", m.clone()),
            Stop::Provider(e) => Self::failed(
                &format!("provider_{}", crate::model_api::state::class_name(&e.class)),
                provider_text(e),
            ),
            Stop::ToolFateUnknown { tool, message } => Self::Unknown {
                reason: "tool_fate_unknown".to_owned(),
                detail: format!("the outcome of {tool} is unknown: {message}"),
            },
        }
    }
}
