//! How managed agents are shown to their parent: the MCP Task object, the text and structured replies, the agent
//! tree, `agent_get`/`agent_poll`/`agent_list` and the MCP Tasks operations.

use super::runtime::ManagedRuntime;
use super::tools::{invalid, managed_error};
use codemcp_agents::managed::{ListFilter, ManagedError};
use codemcp_mcp::CallCtx;
use codemcp_protocol::{ExecutionEnvelope, ProtocolError};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Text part of a tool result.
pub(super) fn text(t: impl Into<String>) -> Value {
    json!({"type": "text", "text": t.into()})
}

pub(super) fn reply(t: impl Into<String>, structured: Value) -> Value {
    json!({"content": [text(t)], "structuredContent": structured})
}

pub(super) fn iso(ms: i64) -> String {
    // RFC 3339 without a date library: civil-from-days on the Unix epoch.
    let secs = ms.div_euclid(1000);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// The MCP Task object of a managed agent.
pub fn task_view(v: &Value) -> Value {
    let state = v["state"].as_str().unwrap_or("");
    let status = match state {
        "queued" | "starting" | "working" | "backoff" | "fencing" | "completion_pending" => {
            "working"
        }
        "idle" | "completed" | "partial" | "blocked" => "completed",
        "cancelled" => "cancelled",
        _ => "failed",
    };
    let mut t = json!({
        "taskId": format!("{}.{}", v["id"].as_str().unwrap_or(""), v["turn"].as_i64().unwrap_or(1)),
        "status": status,
        "createdAt": iso(v["createdMs"].as_i64().unwrap_or(0)),
        "lastUpdatedAt": iso(v["updatedMs"].as_i64().unwrap_or(0)),
        "ttlMs": 3_600_000,
        "pollIntervalMs": if status == "working" { 2000 } else { 10_000 },
    });
    match status {
        "completed" => {
            t["result"] = reply(agent_text(v), agent_structured(v));
            t["result"]["isError"] = json!(false);
        }
        "failed" => {
            let why = v["statusReason"].as_str().unwrap_or(state);
            t["error"] = json!({"code": -32603, "message": format!("the managed agent ended {state} ({why})"), "data": {"state": state}});
        }
        _ => {}
    }
    t
}

/// Text of an agent view for the parent. A completion is labelled as what it is: reported by the child.
pub fn agent_text(v: &Value) -> String {
    let mut out = format!(
        "Managed agent {}: {} (attempt {}, turn {}){}",
        v["id"].as_str().unwrap_or(""),
        v["state"].as_str().unwrap_or(""),
        v["attempt"],
        v["turn"],
        v["statusReason"]
            .as_str()
            .map(|r| format!(" - {r}"))
            .unwrap_or_default()
    );
    let lines: Vec<&str> = v["progress"]["reasoning"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if !lines.is_empty() {
        out.push_str(&format!("\nProgress: {}", lines.join(" | ")));
    }
    if let Some(r) = v["result"].as_object() {
        out.push_str(&format!(
            "\n\n[CHILD-ATTESTED RESULT: reported by the delegated agent itself; CodeMCP has not verified it]\nStatus: {}\nSummary: {}\n\n{}",
            r.get("status").and_then(Value::as_str).unwrap_or(""),
            r.get("summary").and_then(Value::as_str).unwrap_or(""),
            r.get("resultMarkdown").and_then(Value::as_str).unwrap_or("")
        ));
    }
    let kids: Vec<String> = v["children"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| {
            format!(
                "{} {}",
                c["id"].as_str().unwrap_or(""),
                c["state"].as_str().unwrap_or("")
            )
        })
        .collect();
    if !kids.is_empty() {
        out.push_str(&format!("\nChildren: {}", kids.join(", ")));
    }
    out
}

/// Structured part of an agent view for the parent.
pub fn agent_structured(v: &Value) -> Value {
    let mut s = v.clone();
    s["agentId"] = v["id"].clone();
    s["provider"] = v["backend"].clone();
    s["managed"] = json!(true);
    s["automation"] = json!("unattended");
    match v["result"].as_object() {
        Some(r) => {
            for k in ["status", "summary", "resultMarkdown", "provenance"] {
                if let Some(x) = r.get(k) {
                    s[k] = x.clone();
                }
            }
        }
        None => s["status"] = v["state"].clone(),
    }
    s
}

/// Longest time one `agent_poll` waits. Kept under the time an MCP client lets one tool call run, so that the call is
/// answered before it is given up on.
pub const POLL_MAX_MS: u64 = 30_000;
/// Default wait of `agent_poll`.
pub const POLL_DEFAULT_MS: u64 = 25_000;

/// The agent ids of an `agent_poll` call, without repeats, in the order given.
pub fn poll_ids(args: &Value) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for id in args
        .get("agentIds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if !ids.iter().any(|i| i == id) {
            ids.push(id.to_owned());
        }
    }
    ids
}

/// The answer of `agent_poll`: one entry per agent, whether all are over, which are not, and what to do next. The
/// instruction is part of the data because a model reads it with the result, where a tool description is long gone.
fn poll_reply(views: &[Value], over: &[bool], timed_out: bool) -> Value {
    let pending: Vec<&str> = views
        .iter()
        .zip(over)
        .filter(|(_, o)| !**o)
        .filter_map(|(v, _)| v["id"].as_str())
        .collect();
    let next = if pending.is_empty() {
        "All agents are over. Read each result (it is the agent's own report, not verified: open the files it cites), then write your own answer.".to_owned()
    } else {
        format!(
            "NOT FINISHED: {} agent(s) still working. Call agent_poll again now with agentIds {} and do not answer the user yet: an answer given now ends the session without their results.",
            pending.len(),
            json!(pending)
        )
    };
    let mut lines = Vec::new();
    for (v, o) in views.iter().zip(over) {
        lines.push(format!(
            "--- {} [{}]{}\n{}",
            v["id"].as_str().unwrap_or(""),
            v["state"].as_str().unwrap_or(""),
            if *o { "" } else { " (no result yet)" },
            agent_text(v)
        ));
    }
    let agents: Vec<Value> = views.iter().map(agent_structured).collect();
    reply(
        format!("{}\n\n{next}", lines.join("\n\n")),
        json!({
            "agents": agents,
            "allDone": pending.is_empty(),
            "pending": pending.len(),
            "pendingIds": pending,
            "timedOut": timed_out,
            "next": next,
        }),
    )
}

pub(super) fn is_final_for_wait(state: &str) -> bool {
    !matches!(
        state,
        "queued" | "starting" | "working" | "fencing" | "backoff"
    )
}

impl ManagedRuntime {
    /// One of the caller's agents with its place in the graph: its parent and a summary of every child.
    pub(super) fn parent_view(&self, ctx: &CallCtx, id: &str) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let mut v = m
            .get(&ctx.caller, id)
            .ok_or_else(|| invalid("no such agent"))?;
        if let Some((at, t)) = self.visible_reply(id) {
            v["lastVisibleReply"] = json!({"text": t, "atMs": at, "untrusted": true, "note": "Read from the agent's session; it is not the result."});
        }
        v["parent"] = v["parentId"]
            .as_str()
            .and_then(|p| m.get(&ctx.caller, p))
            .map_or(Value::Null, |p| tree_node(&p));
        let children = m.list(
            &ctx.caller,
            &ListFilter {
                parent_id: Some(id.to_owned()),
                ..ListFilter::default()
            },
        );
        v["children"] = json!(children.iter().map(tree_node).collect::<Vec<_>>());
        Ok(v)
    }

    // ---- wait and list -------------------------------------------------------------------------------------------

    /// `agent_poll` of managed agents: the state of every listed agent. It returns at once when all of them are over,
    /// and otherwise when one that was still going at the start ends, or when the wait runs out. A listed agent that
    /// was over already is reported but does not end the wait, so polling again never returns instantly for it.
    pub(super) async fn poll(
        &self,
        ctx: &CallCtx,
        env: &ExecutionEnvelope,
    ) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let ids = poll_ids(&env.args);
        let ms = env
            .args
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(POLL_DEFAULT_MS)
            .clamp(1000, POLL_MAX_MS);
        let end = Instant::now() + Duration::from_millis(ms);
        let notify = m.subscribe();
        let mut over_at_start: Option<Vec<bool>> = None;
        loop {
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let views = ids
                .iter()
                .map(|id| self.parent_view(ctx, id))
                .collect::<Result<Vec<_>, _>>()?;
            let over: Vec<bool> = views
                .iter()
                .map(|v| is_final_for_wait(v["state"].as_str().unwrap_or("")))
                .collect();
            let first = over_at_start.get_or_insert_with(|| over.clone());
            let all = over.iter().all(|o| *o);
            let progressed = over
                .iter()
                .zip(first.iter())
                .any(|(now, then)| *now && !*then);
            let left = end.saturating_duration_since(Instant::now());
            if all || progressed || left.is_zero() {
                return Ok(poll_reply(&views, &over, !all && !progressed));
            }
            tokio::select! {
                () = &mut notified => {}
                () = tokio::time::sleep(left) => {}
            }
        }
    }

    /// Adds the managed agents to the host's `agent_list` answer. When the host cannot answer, the managed ones are
    /// still returned.
    pub fn merge_list(
        &self,
        ctx: &CallCtx,
        args: &Value,
        host: Result<Value, ProtocolError>,
    ) -> Result<Value, ProtocolError> {
        let Some(m) = self.manager() else {
            return host;
        };
        let state = args
            .get("state")
            .and_then(Value::as_str)
            .and_then(codemcp_agents::managed::AgentState::parse);
        let wants_state = args.get("state").is_some();
        let limit = args
            .get("limit")
            .and_then(Value::as_u64)
            .map_or(50, |n| usize::try_from(n).unwrap_or(50))
            .clamp(1, 100);
        let mut views = if wants_state && state.is_none() {
            Vec::new()
        } else {
            m.list(
                &ctx.caller,
                &ListFilter {
                    state,
                    parent_id: args
                        .get("parentId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    ..ListFilter::default()
                },
            )
        };
        views.reverse();
        views.truncate(limit);
        let managed: Vec<Value> = views.iter().map(agent_structured).collect();
        let tree = args.get("tree").and_then(Value::as_bool) == Some(true);
        let nested = if tree { nest(&views) } else { Vec::new() };
        let lines: Vec<String> = if tree {
            let mut out = Vec::new();
            for node in &nested {
                tree_lines(node, &mut out);
            }
            out
        } else {
            managed
                .iter()
                .map(|v| {
                    format!(
                        "{} [managed, {}] {} - {}",
                        v["id"].as_str().unwrap_or(""),
                        v["backend"].as_str().unwrap_or(""),
                        v["state"].as_str().unwrap_or(""),
                        v["summary"].as_str().unwrap_or("")
                    )
                })
                .collect()
        };
        match host {
            Ok(mut p) => {
                if !lines.is_empty()
                    && let Some(c) = p["content"].as_array_mut()
                {
                    c.push(text(format!("Managed agents:\n{}", lines.join("\n"))));
                }
                if !p["structuredContent"].is_object() {
                    p["structuredContent"] = json!({});
                }
                p["structuredContent"]["managedAgents"] = json!(managed);
                if tree {
                    p["structuredContent"]["managedTree"] = json!(nested);
                }
                Ok(p)
            }
            Err(_) => Ok(reply(
                if lines.is_empty() {
                    "No managed agents.".to_owned()
                } else {
                    format!("Managed agents:\n{}", lines.join("\n"))
                },
                {
                    let mut st = json!({"agents": [], "managedAgents": managed});
                    if tree {
                        st["managedTree"] = json!(nested);
                    }
                    st
                },
            )),
        }
    }

    // ---- MCP Tasks -----------------------------------------------------------------------------------------------

    /// A Tasks operation on a managed task. A task id is the agent id, optionally followed by `.<turn>`: the handle
    /// of one turn. A handle of an earlier turn can still be read (it shows that turn's recorded outcome) but can
    /// neither be updated nor cancel the newer turn; a bare agent id means the current turn. A foreign agent, an
    /// unknown one, one of another workspace and a stale handle are all "unknown task".
    pub async fn task_op(
        self: &Arc<Self>,
        ctx: &CallCtx,
        op: codemcp_mcp::TaskOp,
        id: &str,
        workspace: &str,
    ) -> Result<Value, ProtocolError> {
        let unknown = || invalid("unknown task");
        self.deny_task_to_child(ctx)?;
        let m = self.manager_or_err()?;
        let (agent_id, turn) = parse_task_id(id).ok_or_else(unknown)?;
        let v = m.get(&ctx.caller, agent_id).ok_or_else(unknown)?;
        if m.owner_get(agent_id)
            .and_then(|o| o["workspaceIdentity"].as_str().map(str::to_owned))
            != Some(workspace.to_owned())
        {
            return Err(unknown());
        }
        let stale = turn.is_some_and(|t| Some(t) != v["turn"].as_i64());
        match op {
            codemcp_mcp::TaskOp::Get if !stale => Ok(task_view(&v)),
            codemcp_mcp::TaskOp::Get => archived_task(&v, turn.unwrap_or(0)).ok_or_else(unknown),
            _ if stale => Err(unknown()),
            codemcp_mcp::TaskOp::Update => Ok(json!({})),
            codemcp_mcp::TaskOp::Cancel => {
                // The same fence-first cancel as agent_cancel; the turn is checked inside its transaction.
                let out = m
                    .cancel_turn(&ctx.caller, agent_id, turn)
                    .map_err(|e| match e {
                        ManagedError::Conflict(c) if c == "stale_turn" => unknown(),
                        other => managed_error(other),
                    })?;
                self.execute(out.effects);
                Ok(json!({}))
            }
        }
    }
}

/// Splits a task id into the agent id and the optional turn of the handle.
fn parse_task_id(id: &str) -> Option<(&str, Option<i64>)> {
    match id.split_once('.') {
        None => id.starts_with("magent-").then_some((id, None)),
        Some((agent, turn)) => {
            let turn: i64 = turn.parse().ok().filter(|n| *n >= 1)?;
            agent.starts_with("magent-").then_some((agent, Some(turn)))
        }
    }
}

/// The read-only task of an earlier turn, from the outcome recorded for it.
fn archived_task(v: &Value, turn: i64) -> Option<Value> {
    let r = v["resultHistory"]
        .as_array()?
        .iter()
        .find(|r| r["turn"].as_i64() == Some(turn))?;
    let snapshot = json!({
        "id": v["id"], "turn": turn, "state": r["status"], "attempt": r["attempt"],
        "createdMs": v["createdMs"], "updatedMs": r["at"], "result": r, "progress": {},
    });
    Some(task_view(&snapshot))
}

/// One agent in the parent-child graph: lifecycle, progress, revision and the provenance of its result.
fn tree_node(v: &Value) -> Value {
    json!({
        "id": v["id"], "parentId": v["parentId"], "rootId": v["rootId"], "depth": v["depth"],
        "backend": v["backend"], "attempt": v["attempt"], "turn": v["turn"],
        "lifecycle": v["state"], "state": v["state"], "revision": v["revision"],
        "summary": v["summary"], "statusReason": v["statusReason"], "progress": v["progress"],
        "result": v["result"].as_object().map(|r| json!({
            "status": r.get("status"), "summary": r.get("summary"), "provenance": r.get("provenance"),
            "turn": r.get("turn"), "attempt": r.get("attempt"), "atMs": r.get("at"),
        })),
    })
}

/// The agents as a forest: an agent whose parent is not in the set is a root of its own.
fn nest(views: &[Value]) -> Vec<Value> {
    fn build(i: usize, views: &[Value]) -> Value {
        let mut node = tree_node(&views[i]);
        let id = views[i]["id"].as_str();
        let kids: Vec<Value> = views
            .iter()
            .enumerate()
            .filter(|(j, v)| {
                *j != i && v["parentId"].as_str().is_some() && v["parentId"].as_str() == id
            })
            .map(|(j, _)| build(j, views))
            .collect();
        node["children"] = json!(kids);
        node
    }
    views
        .iter()
        .enumerate()
        .filter(|(_, v)| {
            v["parentId"]
                .as_str()
                .is_none_or(|p| !views.iter().any(|o| o["id"].as_str() == Some(p)))
        })
        .map(|(i, _)| build(i, views))
        .collect()
}

fn tree_lines(node: &Value, out: &mut Vec<String>) {
    let depth = usize::try_from(node["depth"].as_i64().unwrap_or(0)).unwrap_or(0);
    out.push(format!(
        "{}{} [managed, {}] {} (attempt {}) - {}",
        "  ".repeat(depth),
        node["id"].as_str().unwrap_or(""),
        node["backend"].as_str().unwrap_or(""),
        node["state"].as_str().unwrap_or(""),
        node["attempt"],
        node["summary"].as_str().unwrap_or("")
    ));
    for child in node["children"].as_array().into_iter().flatten() {
        tree_lines(child, out);
    }
}
