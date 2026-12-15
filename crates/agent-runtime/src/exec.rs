//! Running the tool calls of one model turn.

use std::collections::HashMap;
use std::time::Instant;

use codemcp_llm_api::{CancellationToken, ContentBlock};
use futures_util::StreamExt;
use futures_util::stream;
use serde_json::Value;

use crate::agent_loop::Stop;
use crate::budget::{Budget, BudgetKind};
use crate::clock::Clock;
use crate::port::{RunSink, ToolCall, ToolInfo, ToolPort, ToolResult};

/// One `tool_use` block of the model turn.
pub(crate) struct PendingCall {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) input: Value,
    /// Set when the stream reported unparsable arguments.
    pub(crate) arg_error: Option<String>,
}

enum Slot {
    Resolved(ContentBlock),
    Run { call: ToolCall, effectful: bool },
}

fn error_block(id: &str, text: String) -> ContentBlock {
    ContentBlock::ToolResult {
        tool_use_id: id.to_owned(),
        content: vec![ContentBlock::text(text)],
        is_error: true,
    }
}

fn clip(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_owned();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

fn resolve(call: PendingCall, tools: &HashMap<&str, &ToolInfo>) -> Slot {
    if let Some(msg) = call.arg_error {
        return Slot::Resolved(error_block(
            &call.id,
            format!(
                "the arguments of `{}` were not valid JSON: {msg}",
                call.name
            ),
        ));
    }
    let Some(info) = tools.get(call.name.as_str()) else {
        return Slot::Resolved(error_block(
            &call.id,
            format!("unknown tool `{}`", call.name),
        ));
    };
    let validator = match jsonschema::validator_for(&info.spec.input_schema) {
        Ok(v) => v,
        Err(_) => {
            return Slot::Resolved(error_block(
                &call.id,
                format!("the input schema of `{}` could not be compiled", call.name),
            ));
        }
    };
    if let Some(e) = validator.iter_errors(&call.input).next() {
        return Slot::Resolved(error_block(
            &call.id,
            format!(
                "invalid arguments for `{}`: {}",
                call.name,
                clip(&e.to_string(), 300)
            ),
        ));
    }
    Slot::Run {
        call: ToolCall {
            id: call.id,
            name: call.name,
            input: call.input,
        },
        effectful: info.effectful,
    }
}

pub(crate) struct Env<'a> {
    pub(crate) port: &'a dyn ToolPort,
    pub(crate) sink: &'a dyn RunSink,
    pub(crate) cancel: &'a CancellationToken,
    pub(crate) clock: &'a dyn Clock,
    pub(crate) budget: &'a Budget,
    pub(crate) started: Instant,
    pub(crate) max_parallel: usize,
}

pub(crate) enum Finished {
    /// All results in `tool_use` order; the run continues.
    Results(Vec<ContentBlock>),
    /// The port accepted the completion tool; results of all calls (calls that did not run
    /// get an error result) so the transcript stays well formed.
    Completed(Vec<ContentBlock>),
    /// Stop with this reason.
    Stop(Stop),
}

enum Outcome {
    Done(ContentBlock),
    Ends(ContentBlock),
    Unknown(String, String),
}

fn outcome(call: &ToolCall, r: ToolResult) -> Outcome {
    match r {
        ToolResult::Ok { content, ends_run } => {
            if ends_run {
                Outcome::Ends(ContentBlock::tool_result_text(&call.id, content))
            } else {
                Outcome::Done(ContentBlock::tool_result_text(&call.id, content))
            }
        }
        ToolResult::Error { message } => Outcome::Done(error_block(&call.id, message)),
        ToolResult::Unknown { message } => Outcome::Unknown(call.name.clone(), message),
    }
}

impl Env<'_> {
    fn before_calls(&self, n: usize, dispatched: u32) -> Option<Stop> {
        if self.cancel.is_cancelled() {
            return Some(Stop::Cancelled);
        }
        if u64::from(dispatched) + n as u64 > u64::from(self.budget.max_tool_calls) {
            return Some(Stop::BudgetExhausted(BudgetKind::ToolCalls));
        }
        if self.clock.now().saturating_duration_since(self.started) >= self.budget.max_wall {
            return Some(Stop::BudgetExhausted(BudgetKind::WallTime));
        }
        None
    }

    /// Validate and run `calls`. Read-only calls between two effectful ones form a batch run
    /// concurrently (at most `max_parallel`); effectful calls run alone, in model order.
    pub(crate) async fn run(
        &self,
        calls: Vec<PendingCall>,
        tools: &[ToolInfo],
        dispatched: &mut u32,
    ) -> Finished {
        let by_name: HashMap<&str, &ToolInfo> =
            tools.iter().map(|t| (t.spec.name.as_str(), t)).collect();
        let slots: Vec<Slot> = calls.into_iter().map(|c| resolve(c, &by_name)).collect();
        let mut results: Vec<Option<ContentBlock>> = vec![None; slots.len()];
        let mut completed = false;
        let mut unknown: Option<(String, String)> = None;
        let mut i = 0;
        while i < slots.len() {
            match &slots[i] {
                Slot::Resolved(b) => {
                    results[i] = Some(b.clone());
                    i += 1;
                }
                Slot::Run {
                    call,
                    effectful: true,
                } => {
                    if let Some(stop) = self.before_calls(1, *dispatched) {
                        return Finished::Stop(stop);
                    }
                    *dispatched += 1;
                    self.sink.event("tool", &call.name);
                    match outcome(call, self.port.call(call.clone(), self.cancel).await) {
                        Outcome::Done(b) => results[i] = Some(b),
                        Outcome::Ends(b) => {
                            results[i] = Some(b);
                            completed = true;
                        }
                        Outcome::Unknown(t, m) => unknown = Some((t, m)),
                    }
                    if completed || unknown.is_some() {
                        break;
                    }
                    i += 1;
                }
                Slot::Run { .. } => {
                    let mut end = i;
                    let mut batch: Vec<(usize, &ToolCall)> = Vec::new();
                    while end < slots.len() {
                        match &slots[end] {
                            Slot::Resolved(b) => results[end] = Some(b.clone()),
                            Slot::Run {
                                call,
                                effectful: false,
                            } => batch.push((end, call)),
                            Slot::Run { .. } => break,
                        }
                        end += 1;
                    }
                    if let Some(stop) = self.before_calls(batch.len(), *dispatched) {
                        return Finished::Stop(stop);
                    }
                    *dispatched += batch.len() as u32;
                    for (_, c) in &batch {
                        self.sink.event("tool", &c.name);
                    }
                    // Owned calls: a closure that returns a future borrowing its argument cannot be shown `Send`
                    // for every lifetime by the compiler once the loop is boxed behind a trait object.
                    let owned: Vec<(usize, ToolCall)> = batch
                        .iter()
                        .map(|&(idx, call)| (idx, call.clone()))
                        .collect();
                    let outs: Vec<(usize, Outcome)> = stream::iter(owned)
                        .map(|(idx, call)| async move {
                            let r = self.port.call(call.clone(), self.cancel).await;
                            (idx, outcome(&call, r))
                        })
                        .buffered(self.max_parallel.max(1))
                        .collect()
                        .await;
                    for (idx, o) in outs {
                        match o {
                            Outcome::Done(b) => results[idx] = Some(b),
                            Outcome::Ends(b) => {
                                results[idx] = Some(b);
                                completed = true;
                            }
                            Outcome::Unknown(t, m) => {
                                unknown.get_or_insert((t, m));
                            }
                        }
                    }
                    if completed || unknown.is_some() {
                        break;
                    }
                    i = end;
                }
            }
        }
        if let Some((tool, message)) = unknown {
            return Finished::Stop(Stop::ToolFateUnknown { tool, message });
        }
        if completed {
            let filled = results
                .into_iter()
                .zip(&slots)
                .map(|(r, slot)| {
                    r.unwrap_or_else(|| match slot {
                        Slot::Run { call, .. } => error_block(
                            &call.id,
                            "not run: the run was already complete".to_owned(),
                        ),
                        Slot::Resolved(b) => b.clone(),
                    })
                })
                .collect();
            return Finished::Completed(filled);
        }
        if self.cancel.is_cancelled() {
            return Finished::Stop(Stop::Cancelled);
        }
        Finished::Results(results.into_iter().flatten().collect())
    }
}
