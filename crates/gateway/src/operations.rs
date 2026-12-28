//! The operation registry: one read model over everything CodeMCP is running or has just run for the active workspace.
//!
//! There are two different things behind the word "operation", and they are never merged into one row:
//! a **call** is one MCP tool request (short, bounded by a deadline, journalled in the coordinator's SQLite table), and a
//! **resource** is something a call created and that outlives it: a process, a test run, a debug session (workspace host),
//! a browser session (this gateway) or a chat task (agents engine). Each resource stays in the registry that owns it; a
//! resource row links to the call that created it with `parentId`. Nothing here is a second source of truth: every view
//! is built from those registries when asked, and every stop goes back to the owner of the resource.
//!
//! Requested is not confirmed: a stop is reported `cancel_requested`/`terminating` until the owner observed the end.
//! An operation whose outcome is unknown is listed as such and is never cleared by stopping others.

use crate::hub::Hub;
use codemcp_browser::SessionSummary;
use codemcp_coordinator::{OpFilter, OpRow, State};
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

/// Caller id of the gateway's own requests on behalf of the local UI. It is never a credential.
pub const UI_CALLER: &str = "ui-operations";

/// What a request to move a connection to the active workspace is called in the list of pending approvals.
pub(crate) const MOVE_CONNECTION: &str = "move_connection";

/// How long "stop eligible" waits for the owners to confirm.
const CONFIRM_WAIT: Duration = Duration::from_secs(10);
const PAGE_DEFAULT: usize = 50;
const PAGE_MAX: usize = 200;

/// Why something the owner asked for from outside the editor was refused. The bot says it in its own language.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// No workspace is active.
    NoWorkspace,
    /// Another activation is in force than the one the person was looking at.
    WorkspaceChanged,
    /// The workspace host did not say whether work is running.
    HostSilent,
    /// Work is running; `names` holds up to three one-line summaries.
    Running { count: usize, names: String },
    /// The active workspace is blocked until it is reconciled.
    Blocked,
    /// The workspace is being handed to another window.
    Transferring,
    /// The chosen workspace is the active one.
    AlreadyActive,
    /// The chosen window was closed.
    WindowGone,
    /// The chosen window has no folder or no workspace host.
    WindowNotReady,
    /// A call waits for an approval.
    ApprovalWaiting,
    /// The handover did not complete.
    HandoverIncomplete,
    /// The subagent run is no longer kept.
    RunGone,
    /// Any other failure, in the words of the part that failed.
    Other(String),
}

impl From<ProtocolError> for Refusal {
    fn from(e: ProtocolError) -> Self {
        Self::Other(e.message)
    }
}

/// A pending approval prompt (metadata only: no arguments, no paths).
#[derive(Debug, Clone)]
pub struct PendingApproval {
    /// Tool.
    pub tool: String,
    /// Caller.
    pub principal: String,
    /// The subagent run that made the call, if one did.
    pub agent_id: Option<String>,
    /// Ingress.
    pub ingress: String,
    /// Created, ms since the epoch.
    pub created_ms: u64,
    /// Expires, ms since the epoch.
    pub expires_ms: u64,
}

/// In-memory side of the registry: quiescing, stop signals of gateway-local calls, call annotations, pending approvals.
#[derive(Default)]
pub struct Operations {
    /// Number of deactivation attempts that currently hold the fence. Quiescing lasts until the last one ends.
    quiescing: AtomicUsize,
    /// The gateway is ending: nothing that changes something starts any more.
    closing: AtomicBool,
    cancels: Mutex<HashMap<String, Arc<Notify>>>,
    notes: Mutex<HashMap<String, (String, String)>>,
    approvals: Mutex<BTreeMap<String, PendingApproval>>,
}

/// Releases one hold on the quiesce fence when dropped, whatever the path out. The fence stays up while any other
/// hold exists, so an overlapping deactivation can never open it early.
pub struct QuiesceGuard<'a>(&'a Operations);

impl Drop for QuiesceGuard<'_> {
    fn drop(&mut self) {
        self.0.quiescing.fetch_sub(1, Ordering::SeqCst);
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Operations {
    /// No new effectful call is admitted while the workspace is being emptied for deactivation.
    pub fn quiescing(&self) -> bool {
        self.quiescing.load(Ordering::SeqCst) > 0
    }

    /// Takes one hold on the fence (starts quiescing when it is the first).
    pub fn quiesce(&self) -> QuiesceGuard<'_> {
        self.quiescing.fetch_add(1, Ordering::SeqCst);
        QuiesceGuard(self)
    }

    /// The gateway is ending. Never taken back.
    pub(crate) fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
    }

    /// Why no new effectful call is admitted now, if none is.
    pub(crate) fn refusal(&self) -> Option<ProtocolError> {
        if self.closing.load(Ordering::SeqCst) {
            return Some(ProtocolError::new(
                ErrorCode::TransportUnavailable,
                "the CodeMCP gateway is ending; nothing ran, try again in a moment",
            ));
        }
        self.quiescing().then(|| {
            ProtocolError::new(
                ErrorCode::NotActive,
                "the workspace is being released; no new work is accepted",
            )
        })
    }

    /// Registers the stop signal of a call that runs inside the gateway.
    pub fn register_cancel(&self, op: &str) -> Arc<Notify> {
        let n = Arc::new(Notify::new());
        lock(&self.cancels).insert(op.to_owned(), Arc::clone(&n));
        n
    }

    /// Forgets it.
    pub fn unregister_cancel(&self, op: &str) {
        lock(&self.cancels).remove(op);
    }

    /// Signals a gateway-local call to stop. False when no such call runs here.
    pub fn cancel_local(&self, op: &str) -> bool {
        lock(&self.cancels).get(op).is_some_and(|n| {
            n.notify_one();
            true
        })
    }

    /// Remembers ingress and a safe one-line summary for the journal row the admission is about to write.
    pub fn annotate(&self, op: &str, ingress: &str, summary: &str) {
        lock(&self.notes).insert(op.to_owned(), (ingress.to_owned(), summary.to_owned()));
    }

    /// Takes them (once).
    pub fn take_note(&self, op: &str) -> Option<(String, String)> {
        lock(&self.notes).remove(op)
    }

    /// Records a pending approval; it is removed when the guard drops.
    pub fn pending(&self, id: &str, p: PendingApproval) -> PendingGuard<'_> {
        lock(&self.approvals).insert(id.to_owned(), p);
        PendingGuard {
            ops: self,
            id: id.to_owned(),
        }
    }

    /// `approvals.pending` answer.
    pub fn pending_json(&self) -> Value {
        json!({"pending": lock(&self.approvals).iter().map(|(id, p)| json!({
            "approvalId": id, "tool": p.tool, "principal": p.principal, "agentId": p.agent_id, "ingress": p.ingress,
            "createdAt": p.created_ms, "expiresAt": p.expires_ms,
        })).collect::<Vec<_>>()})
    }

    /// Number of tool calls whose prompt waits for the person.
    pub(crate) fn prompts(&self) -> usize {
        lock(&self.approvals)
            .values()
            .filter(|p| p.tool != MOVE_CONNECTION)
            .count()
    }

    /// Number of prompts waiting for the person.
    pub fn pending_count(&self) -> usize {
        lock(&self.approvals).len()
    }
}

/// Removes a pending approval when dropped.
pub struct PendingGuard<'a> {
    ops: &'a Operations,
    id: String,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        lock(&self.ops.approvals).remove(&self.id);
    }
}

/// A one-line description that is safe to keep and show: the tool, and for commands only the program's name.
/// Arguments, paths and output never go into it.
pub fn safe_summary(tool: &str, args: &Value) -> String {
    let program = match tool {
        "run_command" | "process_start" | "test_run" => args
            .get("command")
            .and_then(Value::as_str)
            .and_then(|c| c.split_whitespace().next())
            .map(|p| p.rsplit(['/', '\\']).next().unwrap_or(p))
            .filter(|p| !p.contains('=') && p.len() <= 40 && p.chars().all(|c| !c.is_control())),
        "execute" => args
            .get("language")
            .and_then(Value::as_str)
            .filter(|l| matches!(*l, "py" | "js" | "ts")),
        _ => None,
    };
    match program {
        Some(p) => format!("{tool}: {p} …"),
        None => tool.to_owned(),
    }
}

fn ingress_label(raw: Option<&str>) -> &'static str {
    match raw {
        Some("local-http") => "http",
        Some("openai-tunnel") => "openai-tunnel",
        Some("cloudflare-named") => "cloudflare-named",
        Some("cloudflare-quick") => "cloudflare-quick",
        Some("local") => "local",
        _ => "unknown",
    }
}

fn clean(s: &str, n: usize) -> String {
    s.chars()
        .filter(|c| !c.is_control())
        .take(n)
        .collect::<String>()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

pub(crate) fn short_workspace(id: &str) -> String {
    // Identity strings are `ws1:<hash>`: the hash tail is enough to tell workspaces apart and says nothing about paths.
    let tail: String = id
        .chars()
        .rev()
        .take(8)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("workspace …{tail}")
}

/// Everything the views need about the lease at the moment they are built.
#[derive(Clone)]
struct Scope {
    generation: i64,
    /// New work is admitted, so the workspace host can be asked.
    active: bool,
    /// The generation still runs, so its work can be stopped (also while a handoff waits for it, or stopped waiting).
    held: bool,
    workspace: String,
    window: Option<String>,
}

fn call_view(r: &OpRow, s: &Scope) -> Value {
    let current = s.held && r.generation == s.generation;
    let open = matches!(r.state.as_str(), "dispatched" | "unknown");
    let effectful = r.category != "read";
    let state = match (r.state.as_str(), r.cancel_requested) {
        ("dispatched", true) => "cancel_requested",
        ("dispatched", false) => "running",
        // Shown like any unknown outcome; only an open one blocks the workspace.
        ("uncertain", _) => "unknown",
        (other, _) => other,
    };
    let (cancellable, why) = if r.state == "dispatched" && current && !r.cancel_requested {
        (true, None)
    } else if r.state == "unknown" {
        (
            false,
            Some(
                "Its outcome is unknown. Check the result yourself, then reconcile the workspace.",
            ),
        )
    } else if r.state == "uncertain" {
        (
            false,
            Some("Its outcome is unknown. Check the result yourself before repeating it."),
        )
    } else if r.cancel_requested && r.state == "dispatched" {
        (
            false,
            Some("A stop was already requested; waiting for the tool to end."),
        )
    } else if open {
        (false, Some("It belongs to an earlier activation."))
    } else {
        (false, Some("It has ended."))
    };
    let started = u64::try_from(r.started_ms.unwrap_or(0)).unwrap_or(0);
    let updated = u64::try_from(r.updated_ms.unwrap_or(0)).unwrap_or(0);
    let end = if open { now_ms() } else { updated };
    json!({
        "id": r.op_id,
        "kind": "call",
        "tool": r.tool,
        "summary": clean(r.summary.as_deref().unwrap_or(&r.tool), 120),
        "principal": clean(r.caller.as_deref().unwrap_or(""), 64),
        "ingress": ingress_label(r.ingress.as_deref()),
        "workspace": if current { s.workspace.clone() } else { "an earlier activation".to_owned() },
        "generation": r.generation,
        "startedAt": started,
        "updatedAt": updated,
        "durationMs": end.saturating_sub(started),
        "state": state,
        "effectful": effectful,
        "blocking": effectful && open && r.generation == s.generation,
        "cancellable": cancellable,
        "terminable": false,
        "stopDisabledReason": why,
        "parentId": r.parent_op,
        "owner": "mcp",
        "outcome": match r.state.as_str() {
            "completed" | "failed" | "cancelled" | "unknown" | "reconciled" => Some(r.state.as_str()),
            "uncertain" => Some("unknown"),
            _ => None,
        },
        "confirmed": if matches!(r.state.as_str(), "completed" | "failed" | "cancelled") { Some(true) } else { None },
    })
}

/// What the person sees for a resource: for commands only the program's name (the host's own summary may begin with
/// paths or arguments); for the others the host's short, already-neutral description.
fn resource_summary(kind: &str, tool: &str, host: &str) -> String {
    if matches!(kind, "process" | "test") {
        let args = json!({"command": host});
        return safe_summary(if kind == "test" { "test_run" } else { tool }, &args);
    }
    clean(host, 120)
}

/// What the person is told about a process's stored output: its size and state only. The artifact id is never part of the
/// operations view (an id only names a stored output; reading it takes the owning caller's own tool call).
fn stored_output(o: &Value) -> Option<Value> {
    let state = match o.get("state")?.as_str()? {
        s @ ("writing" | "ready" | "failed") => s,
        _ => return None,
    };
    Some(json!({
        "bytes": o.get("bytes")?.as_u64()?,
        "complete": o.get("complete")?.as_bool()?,
        "capped": o.get("capped").and_then(Value::as_bool).unwrap_or(false),
        "state": state,
    }))
}

/// A host resource whose end CodeMCP cannot vouch for: an unknown state, an unknown stop, or an ended one without proof
/// that it is gone. Such a resource blocks deactivation until it is proven gone or the person reconciles it.
fn is_unverified(r: &Value) -> bool {
    let state = r.get("state").and_then(Value::as_str).unwrap_or("");
    let live = matches!(
        state,
        "pending" | "running" | "cancel_requested" | "terminating"
    );
    state == "unknown"
        || r.get("cancel").and_then(Value::as_str) == Some("unknown")
        || (!live
            && r.get("proof")
                .and_then(Value::as_str)
                .is_some_and(|p| p != "gone"))
}

fn host_view(r: &Value, s: &Scope) -> Option<Value> {
    let kind = r.get("kind")?.as_str()?;
    if !matches!(
        kind,
        "process" | "test" | "debug" | "eval_kernel" | "eval_cell" | "asset"
    ) {
        return None;
    }
    let state = r.get("state")?.as_str()?;
    let started = r.get("startedAt").and_then(Value::as_u64).unwrap_or(0);
    let updated = r
        .get("updatedAt")
        .and_then(Value::as_u64)
        .unwrap_or(started);
    let live = matches!(
        state,
        "pending" | "running" | "cancel_requested" | "terminating"
    );
    let unverified = is_unverified(r);
    let owner = if r.get("owner").and_then(Value::as_str) == Some("user") {
        "user"
    } else {
        "mcp"
    };
    let terminable = r.get("terminable").and_then(Value::as_bool) == Some(true) && live;
    let cancellable = r.get("cancellable").and_then(Value::as_bool) == Some(true) && live;
    let why = if terminable || cancellable {
        None
    } else {
        r.get("stopDisabledReason")
            .and_then(Value::as_str)
            .map(|x| clean(x, 160))
            .or_else(|| {
                Some(
                    if live {
                        "A stop was already requested; waiting for it to end."
                    } else {
                        "It has ended."
                    }
                    .to_owned(),
                )
            })
    };
    Some(json!({
        "id": clean(r.get("id")?.as_str()?, 96),
        "kind": kind,
        "tool": clean(r.get("tool").and_then(Value::as_str).unwrap_or(kind), 48),
        "summary": resource_summary(kind, r.get("tool").and_then(Value::as_str).unwrap_or(kind), r.get("summary").and_then(Value::as_str).unwrap_or(kind)),
        "principal": clean(r.get("principal").and_then(Value::as_str).unwrap_or(""), 64),
        "ingress": "unknown",
        "workspace": s.workspace,
        "generation": s.generation,
        "parentId": r.get("parentId").and_then(Value::as_str).map(|p| clean(p, 96)),
        "startedAt": started,
        "updatedAt": updated,
        "durationMs": (if live { now_ms() } else { updated }).saturating_sub(started),
        "state": state,
        "effectful": true,
        "blocking": (live || unverified) && owner == "mcp" && kind != "asset",
        "cancellable": cancellable,
        "terminable": terminable,
        "stopDisabledReason": why,
        "owner": owner,
        "output": r.get("output").and_then(stored_output),
        "outcome": match state { "completed" | "failed" | "cancelled" | "unknown" => Some(state), _ => None },
        // Confirmed only on proof: "not running any more" is not evidence that nothing of it is left.
        "confirmed": match (r.get("proof").and_then(Value::as_str), state, r.get("cancel").and_then(Value::as_str)) {
            (Some(proof), _, _) => (!live && proof == "gone").then_some(true),
            (None, "completed" | "failed" | "cancelled", _) | (None, _, Some("confirmed")) => Some(true),
            _ => None,
        },
    }))
}

fn browser_view(b: &SessionSummary, s: &Scope) -> Value {
    json!({
        "id": b.id,
        "kind": "browser",
        "tool": "browser",
        "summary": "browser session",
        "principal": clean(&b.owner, 64),
        "ingress": "unknown",
        "workspace": s.workspace,
        "generation": b.generation,
        "startedAt": b.created_ms,
        "updatedAt": b.last_used_ms,
        "durationMs": now_ms().saturating_sub(b.created_ms),
        "state": if b.status == "closing" { "terminating" } else { "running" },
        "effectful": true,
        "blocking": b.status != "closing",
        "cancellable": false,
        "terminable": b.status != "closing",
        "stopDisabledReason": if b.status == "closing" { Some("It is already closing.") } else { None },
        "owner": "mcp",
    })
}

/// A subagent run that has not ended. It never holds the workspace: it ends with its generation, and a call it dispatched
/// is a row of its own.
fn subagent_view(generation: u64, v: &Value, s: &Scope) -> Value {
    let started = v["createdAtMs"].as_u64().unwrap_or(0);
    let title = v["title"].as_str().unwrap_or("subagent run");
    json!({
        "id": clean(v["runId"].as_str().unwrap_or(""), 96),
        "kind": "subagent",
        "tool": "subagent_start",
        "summary": clean(title, 120),
        "principal": clean(v["principal"].as_str().unwrap_or(""), 64),
        "ingress": "unknown",
        "workspace": s.workspace,
        "generation": generation,
        "parentId": Value::Null,
        "startedAt": started,
        "updatedAt": v["startedAtMs"].as_u64().unwrap_or(started),
        "durationMs": now_ms().saturating_sub(started),
        "state": if v["state"] == "queued" { "pending" } else { "running" },
        "effectful": true,
        "blocking": false,
        "cancellable": true,
        "terminable": false,
        "stopDisabledReason": Value::Null,
        "owner": "mcp",
        "outcome": Value::Null,
        "confirmed": Value::Null,
    })
}

/// The newest journal rows for history, plus EVERY open row however old: an old call that is still running must never
/// fall off a page of recent history and out of the blockers.
fn journal_rows_in(
    coord: &mut codemcp_coordinator::Coordinator,
) -> Result<Vec<OpRow>, codemcp_coordinator::CoordError> {
    const PAGE: usize = 500;
    let mut rows = coord.list_operations(&OpFilter {
        limit: PAGE,
        ..OpFilter::default()
    })?;
    if rows.len() >= PAGE {
        let mut before = rows.last().map(|r| r.seq);
        loop {
            let page = coord.list_operations(&OpFilter {
                open_only: true,
                before,
                limit: PAGE,
                ..OpFilter::default()
            })?;
            let full = page.len() >= PAGE;
            before = page.last().map(|r| r.seq);
            rows.extend(page);
            if !full {
                break;
            }
        }
    }
    Ok(rows)
}

fn is_internal(r: &OpRow) -> bool {
    r.caller.as_deref() == Some(UI_CALLER) || r.tool.starts_with("operations_")
}

fn bad(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

fn filter_str<'a>(p: &'a Value, k: &str) -> Option<&'a str> {
    p.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

impl Hub {
    fn scope(&self) -> Result<Scope, ProtocolError> {
        let lease = self
            .lease()
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "coordination storage error"))?;
        Ok(Scope {
            generation: lease.generation,
            active: lease.state == State::Active,
            held: self.held_generation() == Some(lease.generation),
            workspace: lease
                .workspace_identity
                .as_deref()
                .map_or_else(|| "no workspace".to_owned(), short_workspace),
            window: lease.window_id,
        })
    }

    /// The scope of the active workspace, for a request from the window that holds it. Stopping work is the holder's
    /// say, never another window's.
    fn holder_scope(&self, window: &str) -> Result<Scope, ProtocolError> {
        let s = self.scope()?;
        if !s.held {
            return Err(ProtocolError::new(
                ErrorCode::NotActive,
                "no workspace is active",
            ));
        }
        if s.window.as_deref() != Some(window) {
            return Err(ProtocolError::new(
                ErrorCode::NotActive,
                "this window does not hold the active workspace",
            ));
        }
        Ok(s)
    }

    /// Resources of the workspace host. `None` when no workspace is active or the host does not answer (the list then
    /// says so rather than pretending nothing runs).
    async fn host_resources(self: &Arc<Self>, s: &Scope) -> Option<Vec<Value>> {
        if !s.active {
            return None;
        }
        let v = self
            .internal_call("operations_snapshot", Category::Read, json!({}), 8_000)
            .await
            .ok()?;
        Some(
            v.get("resources")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        )
    }

    fn browser_views(&self, s: &Scope) -> Vec<Value> {
        self.browser
            .summaries()
            .iter()
            .filter(|b| b.generation.is_some() && b.generation == u64::try_from(s.generation).ok())
            .map(|b| browser_view(b, s))
            .collect()
    }

    fn journal_rows(&self) -> Result<Vec<OpRow>, ProtocolError> {
        journal_rows_in(&mut self.lock().coord)
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "coordination storage error"))
    }

    async fn all_views(
        self: &Arc<Self>,
        s: &Scope,
        include_calls: bool,
    ) -> Result<(Vec<Value>, bool), ProtocolError> {
        let rows = self.journal_rows()?;
        let host = self.host_resources(s).await;
        let host_known = host.is_some();
        let mut items: Vec<Value> = Vec::new();
        let resource_parents: std::collections::HashSet<String> = host
            .iter()
            .flatten()
            .filter_map(|r| r.get("parentId").and_then(Value::as_str).map(str::to_owned))
            .collect();
        for r in rows.iter().filter(|r| !is_internal(r)) {
            let open = matches!(r.state.as_str(), "dispatched" | "unknown");
            // A finished call that started a resource is represented by that resource: no duplicate row.
            if !include_calls && !open && resource_parents.contains(&r.op_id) {
                continue;
            }
            if !include_calls && !open && r.category == "read" {
                continue;
            }
            if !include_calls && !open && matches!(r.state.as_str(), "completed") {
                continue;
            }
            items.push(call_view(r, s));
        }
        for r in host.iter().flatten() {
            if let Some(v) = host_view(r, s) {
                items.push(v);
            }
        }
        items.extend(
            self.subagents
                .open_views()
                .iter()
                .map(|(g, v)| subagent_view(*g, v, s)),
        );
        items.extend(self.browser_views(s));
        items.sort_by(|a, b| {
            let (x, y) = (
                a["startedAt"].as_u64().unwrap_or(0),
                b["startedAt"].as_u64().unwrap_or(0),
            );
            y.cmp(&x)
                .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
        });
        Ok((items, host_known))
    }

    /// `operations.list`
    pub async fn operations_list(self: &Arc<Self>, p: &Value) -> Result<Value, ProtocolError> {
        let s = self.scope()?;
        let limit = p
            .get("limit")
            .and_then(Value::as_u64)
            .map_or(PAGE_DEFAULT, |l| usize::try_from(l).unwrap_or(PAGE_DEFAULT))
            .clamp(1, PAGE_MAX);
        let offset = match p.get("cursor") {
            None | Some(Value::Null) => 0,
            Some(c) => c
                .as_str()
                .and_then(|c| c.parse::<usize>().ok())
                .ok_or_else(|| bad("cursor is not one this list returned"))?,
        };
        let kind = filter_str(p, "kind");
        if let Some(k) = kind
            && !matches!(
                k,
                "call"
                    | "process"
                    | "test"
                    | "debug"
                    | "browser"
                    | "subagent"
                    | "eval_kernel"
                    | "eval_cell"
                    | "asset"
            )
        {
            return Err(bad("unknown kind"));
        }
        let state = filter_str(p, "state");
        let principal = filter_str(p, "principal");
        let blocking_only = p.get("blockingOnly").and_then(Value::as_bool) == Some(true);
        let include_calls =
            kind == Some("call") || p.get("includeCalls").and_then(Value::as_bool) == Some(true);
        let (all, host_known) = self.all_views(&s, include_calls).await?;
        let counts = json!({
            "running": all.iter().filter(|v| matches!(v["state"].as_str(), Some("running" | "pending" | "cancel_requested" | "terminating"))).count(),
            "blocking": all.iter().filter(|v| v["blocking"] == true).count(),
            "unknown": all.iter().filter(|v| v["state"] == "unknown").count(),
            "total": all.len(),
        });
        let filtered: Vec<&Value> = all
            .iter()
            .filter(|v| kind.is_none_or(|k| v["kind"] == k))
            .filter(|v| state.is_none_or(|x| v["state"] == x))
            .filter(|v| principal.is_none_or(|x| v["principal"] == x))
            .filter(|v| !blocking_only || v["blocking"] == true)
            .collect();
        let page: Vec<Value> = filtered
            .iter()
            .skip(offset)
            .take(limit)
            .map(|v| (*v).clone())
            .collect();
        let next =
            (offset + page.len() < filtered.len()).then(|| (offset + page.len()).to_string());
        Ok(json!({
            "items": page,
            "nextCursor": next,
            "counts": counts,
            "quiescing": self.ops.quiescing(),
            "hostAnswered": host_known,
        }))
    }

    /// On the person's say-so that they checked outside CodeMCP: asks the workspace host to drop every resource it could
    /// not prove gone (`blocking` and not stoppable by us). Returns how many it dropped. A host that does not answer drops nothing.
    pub(crate) async fn reconcile_host(self: &Arc<Self>) -> usize {
        let Ok(s) = self.scope() else { return 0 };
        let Some(resources) = self.host_resources(&s).await else {
            return 0;
        };
        let mut dropped = 0;
        for r in resources.iter().filter(|r| is_unverified(r)) {
            let (Some(kind), Some(id)) = (
                r.get("kind").and_then(Value::as_str),
                r.get("id").and_then(Value::as_str),
            ) else {
                continue;
            };
            if !matches!(kind, "process" | "test" | "eval_kernel" | "eval_cell") {
                continue;
            }
            let ok = self
                .internal_call(
                    "operations_stop",
                    Category::Control,
                    json!({"kind": kind, "id": id, "acknowledged": true}),
                    10_000,
                )
                .await
                .is_ok();
            dropped += usize::from(ok);
        }
        dropped
    }

    /// `operations.get`
    pub async fn operations_get(self: &Arc<Self>, p: &Value) -> Result<Value, ProtocolError> {
        let id = filter_str(p, "id").ok_or_else(|| bad("id required"))?;
        let s = self.scope()?;
        let (all, _) = self.all_views(&s, true).await?;
        let op = all
            .iter()
            .find(|v| v["id"] == id)
            .cloned()
            .ok_or_else(|| bad("no such operation (it may have been removed)"))?;
        let children: Vec<Value> = all
            .iter()
            .filter(|v| v["parentId"] == id)
            .cloned()
            .collect();
        Ok(json!({"operation": op, "children": children}))
    }

    /// What stops a deactivation right now.
    async fn blocker_views(
        self: &Arc<Self>,
        s: &Scope,
    ) -> Result<(Vec<Value>, bool), ProtocolError> {
        let (all, known) = self.all_views(s, false).await?;
        Ok((
            all.into_iter().filter(|v| v["blocking"] == true).collect(),
            known,
        ))
    }

    /// `operations.blockers`
    pub async fn operations_blockers(self: &Arc<Self>) -> Result<Value, ProtocolError> {
        let s = self.scope()?;
        let (blockers, known) = self.blocker_views(&s).await?;
        Ok(json!({
            "blockers": blockers,
            "canDeactivate": blockers.is_empty(),
            "generation": s.generation,
            "quiescing": self.ops.quiescing(),
            "hostAnswered": known,
        }))
    }

    /// Requests the stop of one operation and says how far it got. Never touches anything that is not CodeMCP's own
    /// work for the current activation.
    async fn stop_one(self: &Arc<Self>, s: &Scope, view: &Value) -> Result<Value, ProtocolError> {
        let id = view["id"].as_str().unwrap_or_default().to_owned();
        let kind = view["kind"].as_str().unwrap_or_default();
        if view["owner"] == "user" {
            return Err(bad(
                "this belongs to you, not to CodeMCP; CodeMCP does not stop it",
            ));
        }
        if view["cancellable"] != true && view["terminable"] != true {
            let why = view["stopDisabledReason"]
                .as_str()
                .unwrap_or("it cannot be stopped");
            return Err(bad(why));
        }
        match kind {
            "call" => {
                let marked = self.lock().coord.set_cancel_requested(&id).map_err(|_| {
                    ProtocolError::new(ErrorCode::Internal, "coordination storage error")
                })?;
                if !marked {
                    return Err(bad("it is no longer running"));
                }
                let generation = u64::try_from(s.generation).unwrap_or(0);
                self.stop_operation(s.window.as_deref().unwrap_or_default(), generation, &id)
                    .await;
                Ok(json!({"state": "cancel_requested", "confirmed": false}))
            }
            "browser" => {
                let owner = self
                    .browser
                    .summaries()
                    .into_iter()
                    .find(|b| b.id == id)
                    .map(|b| b.owner)
                    .ok_or_else(|| bad("no such browser session"))?;
                self.browser.close(&owner, &id).await;
                Ok(json!({"state": "cancelled", "confirmed": !self.browser.is_alive(&id)}))
            }
            "subagent" => {
                let run = self
                    .subagents
                    .cancel_run(&id)
                    .ok_or_else(|| bad("no such subagent run"))?;
                // A call in flight may take a moment to say how it ended.
                let ended = run["state"] != "running";
                Ok(
                    json!({"state": if ended { "cancelled" } else { "cancel_requested" }, "confirmed": ended}),
                )
            }
            "process" | "test" | "debug" | "eval_kernel" | "eval_cell" | "asset" => {
                let r = self
                    .internal_call(
                        "operations_stop",
                        Category::Control,
                        json!({"kind": kind, "id": id}),
                        15_000,
                    )
                    .await?;
                Ok(json!({
                    "state": r.get("state").cloned().unwrap_or(json!("terminating")),
                    "confirmed": r.get("confirmed").and_then(Value::as_bool) == Some(true),
                }))
            }
            _ => Err(bad("unknown kind")),
        }
    }

    /// `operations.stop`
    pub async fn operations_stop(
        self: &Arc<Self>,
        window: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let id = filter_str(p, "id").ok_or_else(|| bad("id required"))?;
        let s = self.holder_scope(window)?;
        let (all, _) = self.all_views(&s, true).await?;
        let view = all
            .iter()
            .find(|v| v["id"] == id)
            .cloned()
            .ok_or_else(|| bad("no such operation (it may have ended already)"))?;
        let r = self.stop_one(&s, &view).await?;
        let (after, _) = self.all_views(&s, true).await?;
        let operation = after.into_iter().find(|v| v["id"] == id).unwrap_or(view);
        Ok(json!({"operation": operation, "state": r["state"], "confirmed": r["confirmed"]}))
    }

    /// `operations.stopEligible`: asks every blocker that can be stopped to stop, then waits (bounded) for the owners to
    /// confirm. What cannot be stopped, and what did not confirm, stays in `blockers`.
    pub async fn operations_stop_eligible(
        self: &Arc<Self>,
        window: &str,
    ) -> Result<Value, ProtocolError> {
        let s = self.holder_scope(window)?;
        self.stop_eligible_in(&s).await
    }

    async fn stop_eligible_in(self: &Arc<Self>, s: &Scope) -> Result<Value, ProtocolError> {
        let (blockers, _) = self.blocker_views(s).await?;
        // All at once: one owner that is slow to end must not hold up the others, nor add its time to theirs.
        let mut stops = tokio::task::JoinSet::new();
        for v in blockers
            .into_iter()
            .filter(|v| v["cancellable"] == true || v["terminable"] == true)
        {
            let (hub, s) = (Arc::clone(self), s.clone());
            stops.spawn(async move {
                match hub.stop_one(&s, &v).await {
                    Ok(r) => json!({"id": v["id"], "state": r["state"], "confirmed": r["confirmed"]}),
                    Err(e) => {
                        json!({"id": v["id"], "state": v["state"], "confirmed": false, "error": e.message})
                    }
                }
            });
        }
        let results = stops.join_all().await;
        let deadline = Instant::now() + CONFIRM_WAIT;
        let remaining = loop {
            let (left, _) = self.blocker_views(s).await?;
            let pending = left.iter().any(|v| {
                matches!(
                    v["state"].as_str(),
                    Some("cancel_requested" | "terminating")
                ) || v["cancellable"] == true
                    || v["terminable"] == true
            });
            if !pending || Instant::now() >= deadline {
                break left;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        };
        Ok(json!({"results": results, "blockers": remaining}))
    }

    /// Refuses, naming it, when anything of the active workspace still runs or its host cannot say.
    pub(crate) async fn refuse_running_work(self: &Arc<Self>) -> Result<(), Refusal> {
        let s = self.scope()?;
        let (blockers, known) = self.blocker_views(&s).await?;
        if !known {
            return Err(Refusal::HostSilent);
        }
        if blockers.is_empty() {
            return Ok(());
        }
        let names: Vec<&str> = blockers
            .iter()
            .take(3)
            .map(|v| v["summary"].as_str().unwrap_or("work"))
            .collect();
        Err(Refusal::Running {
            count: blockers.len(),
            names: names.join(", "),
        })
    }

    /// `coordinator.deactivate`: the workspace is quiesced (no new effectful call is admitted) for the whole attempt;
    /// with `stopEligible` the eligible work is stopped and confirmed first. The lease is released only when a fresh
    /// look at the coordinator AND the workspace host finds nothing left. A host that does not answer is a refusal,
    /// never an empty answer, and without `stopEligible` running work refuses the deactivation instead of being killed
    /// behind the person's back.
    pub async fn deactivate_checked(
        self: &Arc<Self>,
        window: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let stop = p.get("stopEligible").and_then(Value::as_bool) == Some(true);
        // Held until this function returns, whatever the way out; overlapping attempts count their own holds.
        let _guard = self.ops.quiesce();
        if stop {
            let s = self.holder_scope(window)?;
            self.stop_eligible_in(&s).await?;
        }
        let s = self.scope()?;
        if s.active && s.window.as_deref() == Some(window) {
            let (blockers, host_known) = self.blocker_views(&s).await?;
            if !host_known {
                return Err(ProtocolError::new(
                    ErrorCode::RemoteDisconnected,
                    "the workspace host did not answer, so running work could not be checked; the workspace stays active",
                ));
            }
            if !blockers.is_empty() {
                return Err(crate::hub::perr(
                    codemcp_coordinator::Denied::Busy(blockers.len()).into(),
                ));
            }
        }
        self.deactivate(window, p)
    }
}

/// What the Telegram `/operations` and `/stop` commands may show: the active workspace's short name, counts and
/// sanitized one-line rows.
pub(crate) struct TelegramOps {
    pub workspace: String,
    pub counts: Value,
    pub items: Vec<Value>,
}

impl Hub {
    /// Operations of the active workspace for Telegram, or `None` when no workspace is active.
    pub(crate) async fn telegram_operations(self: &Arc<Self>) -> Option<TelegramOps> {
        let s = self.scope().ok().filter(|s| s.held)?;
        let (all, _) = self.all_views(&s, false).await.ok()?;
        let counts = json!({
            "running": all.iter().filter(|v| matches!(v["state"].as_str(), Some("running" | "pending" | "cancel_requested" | "terminating"))).count(),
            "blocking": all.iter().filter(|v| v["blocking"] == true).count(),
            "unknown": all.iter().filter(|v| v["state"] == "unknown").count(),
        });
        let items = all
            .into_iter()
            .map(|v| {
                json!({
                    "id": v["id"], "kind": v["kind"], "state": v["state"],
                    "summary": v["summary"], "cancellable": v["cancellable"], "terminable": v["terminable"],
                    "tool": v["tool"], "ingress": v["ingress"], "startedAt": v["startedAt"],
                    "durationMs": v["durationMs"], "effectful": v["effectful"],
                    "stopDisabledReason": v["stopDisabledReason"],
                })
            })
            .collect();
        Some(TelegramOps {
            workspace: s.workspace,
            counts,
            items,
        })
    }

    /// Stops one operation through the gateway's own operation authority (the holder window's scope). Returns the
    /// state the operation reached.
    pub(crate) async fn telegram_stop(self: &Arc<Self>, id: &str) -> Result<String, Refusal> {
        let holder = self
            .scope()
            .ok()
            .filter(|s| s.held)
            .and_then(|s| s.window)
            .ok_or(Refusal::NoWorkspace)?;
        let r = self.operations_stop(&holder, &json!({"id": id})).await?;
        Ok(r["state"].as_str().unwrap_or("stopping").to_owned())
    }

    /// Releases the workspace of activation `generation` through the holder window's own authority; refused when
    /// another activation is in force by now. With `stop_eligible`, work that can be stopped is stopped first; without
    /// it, running work refuses the release.
    pub(crate) async fn telegram_release(
        self: &Arc<Self>,
        stop_eligible: bool,
        generation: i64,
    ) -> Result<(), Refusal> {
        let (holder, now) = self
            .scope()
            .ok()
            .filter(|s| s.active)
            .and_then(|s| s.window.map(|w| (w, s.generation)))
            .ok_or(Refusal::NoWorkspace)?;
        if now != generation {
            return Err(Refusal::WorkspaceChanged);
        }
        let released = self
            .deactivate_checked(
                &holder,
                &json!({"stopEligible": stop_eligible, "generation": generation}),
            )
            .await;
        match released {
            Ok(_) => Ok(()),
            // Says what is still running, when that is the reason.
            Err(e) => {
                self.refuse_running_work().await?;
                Err(e.into())
            }
        }
    }

    /// Short, path-free name of the active workspace and its activation number.
    pub(crate) fn telegram_workspace(&self) -> Option<(String, i64)> {
        let s = self.scope().ok().filter(|s| s.active)?;
        Some((s.workspace, s.generation))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summaries_name_the_program_and_never_the_arguments() {
        assert_eq!(
            safe_summary(
                "run_command",
                &json!({"command": "C:\\tools\\npm.cmd install --token abc"})
            ),
            "run_command: npm.cmd …"
        );
        assert_eq!(
            safe_summary("process_start", &json!({"command": "TOKEN=abc make"})),
            "process_start"
        );
        assert_eq!(
            safe_summary("edit_file", &json!({"path": "secret/place.txt"})),
            "edit_file"
        );
    }

    #[test]
    fn pending_approvals_are_listed_until_their_guard_ends() {
        let o = Operations::default();
        {
            let _g = o.pending(
                "apr-1",
                PendingApproval {
                    tool: "run_command".into(),
                    principal: "alice".into(),
                    agent_id: None,
                    ingress: "http".into(),
                    created_ms: 1,
                    expires_ms: 2,
                },
            );
            assert_eq!(o.pending_count(), 1);
            assert_eq!(o.pending_json()["pending"][0]["approvalId"], "apr-1");
        }
        assert_eq!(o.pending_count(), 0);
    }

    #[test]
    fn quiescing_ends_with_its_guard() {
        let o = Operations::default();
        {
            let _g = o.quiesce();
            assert!(o.quiescing());
        }
        assert!(!o.quiescing());
    }

    #[test]
    fn an_ending_gateway_refuses_with_a_code_that_says_try_again_and_never_takes_it_back() {
        let o = Operations::default();
        assert!(o.refusal().is_none());
        let releasing = o.quiesce();
        assert_eq!(o.refusal().unwrap().code, ErrorCode::NotActive);
        o.close();
        drop(releasing);
        assert_eq!(o.refusal().unwrap().code, ErrorCode::TransportUnavailable);
    }

    #[test]
    fn an_old_open_row_is_listed_below_more_than_a_page_of_newer_rows() {
        use codemcp_coordinator::{
            Admission, Category, Coordinator, Outcome, Transfer, WindowInfo,
        };
        let dir = std::env::temp_dir().join(format!("codemcp-ops-journal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = Coordinator::open(&dir.join("c.db")).unwrap();
        c.register_window(WindowInfo {
            window_id: "A".into(),
            label: "A".into(),
            editor: "test".into(),
            environment: "local".into(),
            workspace_identity: Some("ws-a".into()),
        })
        .unwrap();
        let generation = match c.activate("A").unwrap() {
            Transfer::Completed { generation } | Transfer::AlreadyActive { generation } => {
                generation
            }
            other => panic!("expected a grant, got {other:?}"),
        };
        let adm = Admission {
            window_id: "A",
            workspace_identity: "ws-a",
            generation,
        };
        c.begin_operation(&adm, "op-oldest", Category::Write, "write_file")
            .unwrap();
        for i in 0..1100 {
            let id = format!("op-new-{i}");
            c.begin_operation(&adm, &id, Category::Read, "read_file")
                .unwrap();
            c.finish_operation(&id, Outcome::Completed).unwrap();
        }
        let rows = journal_rows_in(&mut c).unwrap();
        assert!(
            rows.iter().any(|r| r.op_id == "op-oldest"),
            "the open row fell off the page"
        );
        assert_eq!(rows.iter().filter(|r| r.op_id == "op-oldest").count(), 1);
        drop(c);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn overlapping_guards_keep_the_fence_until_the_last_one_ends() {
        let o = Operations::default();
        let first = o.quiesce();
        let second = o.quiesce();
        drop(first);
        assert!(o.quiescing(), "the second attempt still holds the fence");
        drop(second);
        assert!(!o.quiescing());
    }
}
