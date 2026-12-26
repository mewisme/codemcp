//! The run of a `workflow__` definition: a bounded walk of its acyclic steps.
//!
//! A step starts when its dependencies ended. A failed or refused step stops the run unless it says `continue`; steps
//! already running finish. Nothing is ever repeated, and nothing that depends on a step of unknown outcome runs.

use super::Failure;
use super::custom::{Called, Run, call_target, interrupted};
use codemcp_capability_config::{OnError, Workflow, render_arguments};
use codemcp_protocol::{ErrorCode, ProtocolError};
use codemcp_upstream::CancellationToken;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::task::JoinSet;

/// Room the step results may use of the report, below the dispatcher's own result limit.
const MAX_RESULT_BYTES: usize = 700 * 1024;
/// Longest error message of a step kept in the report.
const MAX_ERROR_CHARS: usize = 500;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Status {
    Pending,
    Running,
    Succeeded,
    Failed,
    Denied,
    Cancelled,
    Unknown,
    Skipped,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::Pending | Status::Skipped => "skipped",
            Status::Running => "unknown",
            Status::Succeeded => "succeeded",
            Status::Failed => "failed",
            Status::Denied => "denied",
            Status::Cancelled => "cancelled",
            Status::Unknown => "unknown",
        }
    }
}

struct State {
    status: Status,
    error: Option<String>,
    /// What later steps may refer to.
    value: Option<Value>,
}

/// `structuredContent` when the call gave one, else its `{text, content, isError}`.
fn step_value(mut payload: Value) -> Value {
    if let Some(s) = payload
        .get_mut("structuredContent")
        .map(Value::take)
        .filter(|s| !s.is_null())
    {
        return s;
    }
    let content = payload
        .get_mut("content")
        .map(Value::take)
        .unwrap_or_else(|| json!([]));
    let text: Vec<&str> = content
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["text"].as_str())
        .collect();
    let text = text.join("\n");
    json!({"text": text, "content": content, "isError": payload["isError"] == true})
}

fn record(state: &mut State, called: Called) {
    match called.result {
        Ok(payload) => {
            state.status = if payload["isError"] == true {
                Status::Failed
            } else {
                Status::Succeeded
            };
            state.value = Some(step_value(payload));
        }
        Err(e) => {
            state.status = if called.unknown {
                Status::Unknown
            } else {
                match e.code {
                    ErrorCode::ApprovalDenied => Status::Denied,
                    ErrorCode::Cancelled => Status::Cancelled,
                    _ => Status::Failed,
                }
            };
            state.error = Some(format!(
                "{}: {}",
                e.code,
                super::clip(&e.message, MAX_ERROR_CHARS)
            ));
        }
    }
}

pub(super) async fn execute(
    run: &Arc<Run>,
    workflow: &Workflow,
    args: &Map<String, Value>,
    cancel: &CancellationToken,
) -> Result<Value, Failure> {
    let steps = &workflow.steps;
    let index: BTreeMap<&str, usize> = steps
        .iter()
        .enumerate()
        .map(|(i, s)| (s.id.as_str(), i))
        .collect();
    let mut states: Vec<State> = steps
        .iter()
        .map(|_| State {
            status: Status::Pending,
            error: None,
            value: None,
        })
        .collect();
    let limit = usize::try_from(workflow.max_concurrency)
        .unwrap_or(1)
        .max(1);
    let mut running: JoinSet<(usize, Called)> = JoinSet::new();
    let mut tasks = std::collections::HashMap::new();
    let mut stopped = false;
    loop {
        let mut changed = false;
        for (i, step) in steps.iter().enumerate() {
            if states[i].status != Status::Pending || cancel.is_cancelled() {
                continue;
            }
            let dependencies = || {
                step.depends_on
                    .iter()
                    .filter_map(|d| index.get(d.as_str()))
                    .map(|d| states[*d].status)
            };
            if dependencies()
                .any(|s| matches!(s, Status::Skipped | Status::Cancelled | Status::Unknown))
            {
                states[i].status = Status::Skipped;
                changed = true;
                continue;
            }
            if stopped
                || running.len() >= limit
                || dependencies().any(|s| matches!(s, Status::Pending | Status::Running))
            {
                continue;
            }
            // Only the values the template may name are handed to it.
            let values: BTreeMap<String, Value> = step_references(&step.arguments.0)
                .into_iter()
                .filter_map(|id| {
                    let value = states[*index.get(id)?].value.clone()?;
                    Some((id.to_owned(), value))
                })
                .collect();
            changed = true;
            match render_arguments(&step.arguments, args, &values) {
                Ok(rendered) => {
                    states[i].status = Status::Running;
                    let (run, cancel) = (Arc::clone(run), cancel.clone());
                    let (id, tool) = (step.id.clone(), step.tool.clone());
                    let task = running.spawn(async move {
                        let called =
                            call_target(&run, &id, &tool, Value::Object(rendered), &cancel).await;
                        (i, called)
                    });
                    tasks.insert(task.id(), i);
                }
                Err(e) => {
                    record(
                        &mut states[i],
                        Called::refused(ProtocolError::new(
                            ErrorCode::InvalidRequest,
                            e.to_string(),
                        )),
                    );
                    stopped |= step.on_error == OnError::Stop;
                }
            }
        }
        if changed {
            continue;
        }
        let Some(finished) = running.join_next().await else {
            break;
        };
        let i = match finished {
            Ok((i, called)) => {
                record(&mut states[i], called);
                i
            }
            // A step that panicked may have done anything.
            Err(e) => {
                let Some(&i) = tasks.get(&e.id()) else {
                    continue;
                };
                states[i].status = Status::Unknown;
                states[i].error = Some("the step ended unexpectedly".into());
                i
            }
        };
        stopped |= states[i].status != Status::Succeeded && steps[i].on_error == OnError::Stop;
    }

    let any = |s: Status| states.iter().any(|x| x.status == s);
    let unknown = any(Status::Unknown);
    let status = if unknown {
        "unknown"
    } else if cancel.is_cancelled() {
        "cancelled"
    } else if states.iter().all(|s| s.status == Status::Succeeded) {
        "completed"
    } else {
        "failed"
    };
    let summary = steps
        .iter()
        .zip(&states)
        .map(|(step, s)| match &s.error {
            Some(e) => format!("{}: {} ({e})", step.id, s.status.as_str()),
            None => format!("{}: {}", step.id, s.status.as_str()),
        })
        .collect::<Vec<_>>()
        .join("\n");
    if cancel.is_cancelled() || (status != "completed" && super::custom::expired(&run.env)) {
        return Err(interrupted(&run.env, unknown, &format!("\n{summary}")));
    }
    let mut room = MAX_RESULT_BYTES;
    let report: Vec<Value> = steps
        .iter()
        .zip(states)
        .map(|(step, s)| {
            let mut entry = json!({"id": step.id, "tool": step.tool, "status": s.status.as_str()});
            if let Some(e) = s.error {
                entry["error"] = json!(e);
            }
            if let Some(value) = s.value {
                let size = serde_json::to_vec(&value).map_or(usize::MAX, |v| v.len());
                if size <= room {
                    room -= size;
                    entry["result"] = value;
                } else {
                    entry["resultOmitted"] = json!(true);
                }
            }
            entry
        })
        .collect();
    let warning = if unknown {
        "\nA step may have taken effect: check before running it again."
    } else {
        ""
    };
    Ok(json!({
        "content": [{"type": "text", "text": format!("Workflow {status}.\n{summary}{warning}")}],
        "structuredContent": {"status": status, "steps": report},
        "isError": status != "completed",
    }))
}

/// The ids of the steps a template refers to.
fn step_references(template: &Value) -> Vec<&str> {
    fn walk<'a>(v: &'a Value, out: &mut Vec<&'a str>) {
        match v {
            Value::Object(o) => match o.get("$step").and_then(Value::as_str) {
                Some(id) => out.push(id),
                None => o.values().for_each(|v| walk(v, out)),
            },
            Value::Array(a) => a.iter().for_each(|v| walk(v, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(template, &mut out);
    out
}
