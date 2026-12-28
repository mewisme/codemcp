//! Trusted-UI access to the durable trace (`trace.*` methods) and the live event feed.
//!
//! These methods exist only on the authenticated window connection (`Hub::handle`). They are not tools, resources or
//! prompts, are not in any catalogue and cannot be named by an MCP caller, whatever its permission mode: a test pins
//! that. Capture itself happens in `backend.rs` (`run_with`); this module owns the store handle, the subscriptions and
//! the request surface the Control Center uses.

use crate::hub::Hub;
use codemcp_protocol::{Envelope, ErrorCode, ProtocolError};
use codemcp_trace::{CallFilter, ClearScope, Config as StoreConfig, ExportCursor, TraceStore};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

/// One window's live subscription.
struct Sub {
    /// Highest sequence examined for this window (sent or filtered out).
    last: u64,
    /// Workspace the window asked to see (`None`: everything).
    workspace: Option<String>,
}

/// The trace store of this gateway (absent when it could not be opened) and its live subscribers.
pub struct Tracing {
    /// The store; `None` means capture is unavailable (see `error`).
    pub store: Option<Arc<TraceStore>>,
    /// Why the store could not be opened.
    pub error: Option<String>,
    subs: Mutex<HashMap<String, Sub>>,
}

impl Tracing {
    /// Opens the store under `<state dir>/trace`. A failure leaves capture off and visible in `trace.health`.
    pub fn open(state_dir: &Path) -> Self {
        match TraceStore::open(&StoreConfig {
            dir: state_dir.join("trace"),
        }) {
            Ok(s) => Self {
                store: Some(s),
                error: None,
                subs: Mutex::default(),
            },
            Err(e) => Self {
                store: None,
                error: Some(e.to_string()),
                subs: Mutex::default(),
            },
        }
    }

    fn subs(&self) -> std::sync::MutexGuard<'_, HashMap<String, Sub>> {
        self.subs.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn bad(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

fn text(p: &Value, k: &str) -> Result<Option<String>, ProtocolError> {
    match p.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.len() <= 200 => Ok(Some(s.clone())),
        _ => Err(bad(&format!("{k} must be a short string"))),
    }
}

fn num(p: &Value, k: &str) -> Result<Option<u64>, ProtocolError> {
    match p.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .map(Some)
            .ok_or_else(|| bad(&format!("{k} must be a number"))),
    }
}

fn filter(p: &Value, workspace: Option<String>) -> Result<CallFilter, ProtocolError> {
    Ok(CallFilter {
        text: text(p, "text")?,
        text_principals: Vec::new(),
        status: text(p, "status")?,
        category: text(p, "category")?,
        tool: text(p, "tool")?,
        principal: text(p, "principal")?,
        ingress: text(p, "ingress")?,
        workspace,
        agent_id: text(p, "agentId")?,
        parent_operation_id: text(p, "parentOperationId")?,
        operation_id: text(p, "operationId")?,
        since_ms: num(p, "sinceMs")?,
        until_ms: num(p, "untilMs")?,
        before_seq: num(p, "cursor")?,
        limit: usize::try_from(num(p, "limit")?.unwrap_or(50)).unwrap_or(50),
    })
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, ProtocolError> {
    tokio::task::spawn_blocking(f).await.map_err(|_| {
        ProtocolError::new(ErrorCode::Internal, "the trace request ended unexpectedly")
    })
}

fn store_err(e: &codemcp_trace::TraceError) -> ProtocolError {
    match e {
        codemcp_trace::TraceError::Invalid(m) => bad(m),
        _ => ProtocolError::new(ErrorCode::Internal, "the trace store failed"),
    }
}

fn visible(ev: &Value, workspace: Option<&str>) -> bool {
    let Some(w) = workspace else { return true };
    match ev.get("call") {
        None | Some(Value::Null) => true,
        Some(c) => match c.get("workspace").and_then(Value::as_str) {
            None => true,
            Some(cw) => cw == w,
        },
    }
}

impl Hub {
    /// Connects the store's commit notifications to the windows that subscribed.
    pub(crate) fn install_trace_listener(self: &Arc<Self>) {
        let Some(store) = self.trace.store.clone() else {
            return;
        };
        let weak = Arc::downgrade(self);
        store.set_listener(Arc::new(move |events: Vec<Value>| {
            if let Some(hub) = weak.upgrade() {
                hub.trace_push(&events);
            }
        }));
    }

    fn trace_push(&self, events: &[Value]) {
        let Some(up_to) = events.last().and_then(|e| e["seq"].as_u64()) else {
            return;
        };
        let epoch = self.trace.store.as_ref().map_or(0, |s| s.epoch());
        let mut dead = Vec::new();
        let mut subs = self.trace.subs();
        for (window, sub) in subs.iter_mut() {
            if up_to <= sub.last {
                continue;
            }
            let batch: Vec<&Value> = events
                .iter()
                .filter(|e| {
                    e["seq"].as_u64().is_some_and(|s| s > sub.last)
                        && visible(e, sub.workspace.as_deref())
                })
                .collect();
            let ev = Envelope::event(
                "e0",
                "trace.events",
                json!({"after": sub.last, "upTo": up_to, "epoch": epoch, "events": batch}),
            );
            sub.last = up_to;
            let Ok(line) = ev.encode() else {
                dead.push(window.clone());
                continue;
            };
            if !self.send_to_window(window, line) {
                dead.push(window.clone());
            }
        }
        for w in dead {
            subs.remove(&w);
        }
    }

    /// Forgets a window's subscription (its connection ended).
    pub(crate) fn trace_forget(&self, window: &str) {
        self.trace.subs().remove(window);
    }

    pub(crate) fn window_workspace(&self, window: &str) -> Option<String> {
        let mut g = self.lock();
        g.coord
            .snapshot()
            .ok()?
            .windows
            .into_iter()
            .find(|w| w.info.window_id == window)?
            .info
            .workspace_identity
    }

    fn scope_of(&self, window: &str, p: &Value) -> Result<Option<String>, ProtocolError> {
        match p.get("scope").and_then(Value::as_str) {
            Some("all") => Ok(None),
            Some("workspace") | None => Ok(Some(self.window_workspace(window).unwrap_or_default())),
            Some(_) => Err(bad("scope must be workspace or all")),
        }
    }

    /// Adds `clientName` (the OAuth client's or bearer token's display name) to every call object made by one.
    /// The stored call keeps only the opaque principal; the name is looked up now, so a renamed or deleted grant
    /// shows what the grant list shows today.
    fn name_clients(&self, v: &mut Value) {
        let names = self.display_names();
        if !names.is_empty() {
            annotate_client_names(v, &names);
        }
    }

    /// Display names by principal.
    fn display_names(&self) -> HashMap<String, String> {
        let mut names = self.tokens.names();
        if let Some(oauth) = self.oauth_manager() {
            names.extend(oauth.client_names());
        }
        names
    }

    /// The filter of a list or export request, with the callers whose name matches its search text.
    fn call_filter(&self, window: &str, p: &Value) -> Result<CallFilter, ProtocolError> {
        let mut f = filter(p, self.scope_of(window, p)?)?;
        if let Some(text) = f.text.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            f.text_principals = principals_named(&self.display_names(), text);
        }
        Ok(f)
    }

    /// Handles one `trace.*` request from `window`.
    pub(crate) async fn trace_call(
        self: &Arc<Self>,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let Some(store) = self.trace.store.clone() else {
            return match method {
                "trace.health" => Ok(
                    json!({"state": "unavailable", "reason": self.trace.error.clone().unwrap_or_default(), "available": false}),
                ),
                _ => Err(ProtocolError::new(
                    ErrorCode::UnsupportedCapability,
                    "the trace store is not available",
                )),
            };
        };
        match method {
            "trace.health" => {
                let s = Arc::clone(&store);
                let mut h = blocking(move || s.health()).await?;
                h["available"] = json!(true);
                h["subscribers"] = json!(self.trace.subs().len());
                Ok(h)
            }
            "trace.list" => {
                let f = self.call_filter(window, p)?;
                let s = Arc::clone(&store);
                let mut out = blocking(move || s.list(&f))
                    .await?
                    .map_err(|e| store_err(&e))?;
                self.name_clients(&mut out);
                Ok(out)
            }
            "trace.get" => {
                let span = text(p, "spanId")?.ok_or_else(|| bad("spanId is required"))?;
                let s = Arc::clone(&store);
                let mut out = blocking(move || s.get(&span))
                    .await?
                    .map_err(|e| store_err(&e))?
                    .ok_or_else(|| ProtocolError::new(ErrorCode::InvalidRequest, "unknown call"))?;
                self.name_clients(&mut out);
                Ok(out)
            }
            "trace.payload" => {
                let span = text(p, "spanId")?.ok_or_else(|| bad("spanId is required"))?;
                let kind = text(p, "kind")?.ok_or_else(|| bad("kind is required"))?;
                if !matches!(kind.as_str(), "input" | "output" | "error") {
                    return Err(bad("unknown payload kind"));
                }
                let (off, max, epoch) = (
                    num(p, "offset")?.unwrap_or(0),
                    usize::try_from(num(p, "maxBytes")?.unwrap_or(64 * 1024)).unwrap_or(64 * 1024),
                    num(p, "epoch")?,
                );
                let s = Arc::clone(&store);
                blocking(move || s.payload_page(&span, &kind, off, max, epoch))
                    .await?
                    .map_err(|e| store_err(&e))?
                    .ok_or_else(|| ProtocolError::new(ErrorCode::InvalidRequest, "unknown payload"))
            }
            "trace.subscribe" => {
                let ws = self.scope_of(window, p)?;
                let after = num(p, "afterSeq")?;
                let client_epoch = num(p, "epoch")?;
                let hub = Arc::clone(self);
                let (s, w) = (Arc::clone(&store), window.to_owned());
                blocking(move || -> Result<Value, ProtocolError> {
                    // Under the subscriber lock: a commit's notification waits here, so every event is either in the
                    // replay below or pushed afterwards, never neither.
                    let mut subs = hub.trace.subs();
                    let epoch = s.epoch();
                    let fresh = after.is_none() || client_epoch.is_some_and(|e| e != epoch);
                    let (events, head, mut gap) = if fresh {
                        (vec![], s.head(), None)
                    } else {
                        s.events_after(after.unwrap_or(0), 500, ws.as_deref())
                            .map_err(|e| store_err(&e))?
                    };
                    if fresh && client_epoch.is_some_and(|e| e != epoch) {
                        gap = Some(json!({"reason": "cleared", "nextAvailable": head}));
                    }
                    let truncated = events.len() >= 500;
                    if truncated {
                        gap = Some(json!({"reason": "replay_limit", "nextAvailable": head}));
                    }
                    subs.insert(
                        w,
                        Sub {
                            last: head,
                            workspace: ws,
                        },
                    );
                    Ok(json!({"epoch": epoch, "head": head, "events": events, "gap": gap}))
                })
                .await?
            }
            "trace.unsubscribe" => {
                self.trace_forget(window);
                Ok(json!({}))
            }
            "trace.policy.get" => {
                let s = Arc::clone(&store);
                blocking(move || serde_json::to_value(s.policy()).unwrap_or(Value::Null)).await
            }
            "trace.policy.set" => {
                let patch = p
                    .get("patch")
                    .cloned()
                    .ok_or_else(|| bad("patch is required"))?;
                let s = Arc::clone(&store);
                let pol = blocking(move || s.set_policy(&patch))
                    .await?
                    .map_err(|e| store_err(&e))?;
                Ok(serde_json::to_value(pol).unwrap_or(Value::Null))
            }
            "trace.clear" => {
                let scope = match p.get("target").and_then(Value::as_str) {
                    Some("all") => ClearScope::All,
                    Some("workspace") => ClearScope::Workspace(
                        self.window_workspace(window)
                            .ok_or_else(|| bad("this window has no workspace"))?,
                    ),
                    Some("agent") => {
                        ClearScope::Agent(text(p, "id")?.ok_or_else(|| bad("id is required"))?)
                    }
                    Some("span") => {
                        ClearScope::Span(text(p, "id")?.ok_or_else(|| bad("id is required"))?)
                    }
                    _ => return Err(bad("target must be all, workspace, agent or span")),
                };
                let s = Arc::clone(&store);
                blocking(move || s.clear(scope))
                    .await?
                    .map_err(|e| store_err(&e))
            }
            "trace.export" => {
                let f = self.call_filter(window, p)?;
                let payloads = p.get("payloads").and_then(Value::as_bool).unwrap_or(false);
                let from = match p.get("exportCursor").filter(|c| !c.is_null()) {
                    Some(c) => Some(
                        serde_json::from_value::<ExportCursor>(c.clone())
                            .map_err(|_| bad("exportCursor must come from the previous page"))?,
                    ),
                    None => None,
                };
                let s = Arc::clone(&store);
                blocking(move || {
                    let r = s.export(&f, payloads, from);
                    // The manifest comes with the last page: only then was everything handed out.
                    if let Ok(v) = &r
                        && v.get("manifest").is_some()
                    {
                        s.record_admin(
                            "admin.exported",
                            json!({"count": v["manifest"]["count"], "payloads": payloads}),
                        );
                    }
                    r
                })
                .await?
                .map_err(|e| store_err(&e))
            }
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown trace method",
            )),
        }
    }
}

/// How a tool's data reaches the trace. Every tool is captured at the same boundary (`HubBackend::run_with`): the input
/// arguments before any gate, the result as the gateway returns it to the MCP layer, and the policy steps in between.
/// The family says what ELSE is linked, and where that data lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Family {
    /// Context, catalogue and project facts: result captured as returned.
    Context,
    /// Code reads, search and language intelligence: result captured; a credential-file path withholds it.
    Read,
    /// Downloads a grammar: network, result captured.
    Network,
    /// Git reads.
    Git,
    /// Git drafts and commits: plan and result captured; commit SHA is in the result.
    GitWrite,
    /// Change and artifact lookups: evidence the host already keeps, captured as returned.
    Evidence,
    /// File edits: result captured; before/after evidence is the host change journal (linked by operation id).
    Edit,
    /// Commands, processes and tests: result captured; masked stdout/stderr live in the host execution log.
    Command,
    /// Eval cells: source and result captured; nested tool calls are children by parent operation id.
    Eval,
    /// Debug sessions: result captured (variables may be sensitive: redacted like everything else).
    Debug,
    /// Memory: content is personal data, redacted like the rest.
    Memory,
    /// Work plans: plan text and ledger are captured (masked like the rest); they live in the plan store.
    Plan,
    /// Subagent runs: gateway-local, parent/child by operation id.
    Agent,
    /// Reviews and experiments.
    Review,
    /// Browser tools: run in the gateway; image data is never stored, page text is untrusted content.
    Browser,
}

/// Every advertised tool and its family. A new tool that is not listed here fails the coverage test, so no tool is ever
/// captured by accident of omission.
pub const COVERAGE: &[(&str, Family)] = &[
    ("workspace_info", Family::Context),
    ("read_file", Family::Read),
    ("list_files", Family::Read),
    ("search_text", Family::Read),
    ("get_diagnostics", Family::Read),
    ("problem_trace", Family::Read),
    ("find_symbols", Family::Read),
    ("go_to_definition", Family::Read),
    ("find_references", Family::Read),
    ("ast_search", Family::Read),
    ("ast_grammars", Family::Read),
    ("ast_grammar_install", Family::Network),
    ("find_implementations", Family::Read),
    ("document_symbols", Family::Read),
    ("hover", Family::Read),
    ("code_actions", Family::Read),
    ("git_status", Family::Git),
    ("git_diff", Family::Git),
    ("git_log", Family::Git),
    ("git_hunks", Family::Git),
    ("git_show", Family::Git),
    ("git_conflicts", Family::Git),
    ("git_resolve_preview", Family::Git),
    ("git_draft", Family::GitWrite),
    ("artifact_read", Family::Evidence),
    ("changes_list", Family::Evidence),
    ("git_commit_plan", Family::GitWrite),
    ("git_commit_apply", Family::GitWrite),
    ("edit_file", Family::Edit),
    ("edit_lines", Family::Edit),
    ("edit_apply", Family::Edit),
    ("lsp_rename", Family::Edit),
    ("ast_rewrite", Family::Edit),
    ("write_file", Family::Edit),
    ("delete_path", Family::Edit),
    ("rename_path", Family::Edit),
    ("run_command", Family::Command),
    ("execute", Family::Eval),
    ("execute_sessions", Family::Eval),
    ("execute_status", Family::Eval),
    ("execute_interrupt", Family::Eval),
    ("execute_reset", Family::Eval),
    ("debug_sessions", Family::Debug),
    ("debug_launch", Family::Debug),
    ("debug_adopt", Family::Debug),
    ("debug_control", Family::Debug),
    ("debug_inspect", Family::Debug),
    ("debug_evaluate", Family::Debug),
    ("debug_breakpoints", Family::Debug),
    ("debug_breakpoint_add", Family::Debug),
    ("debug_breakpoint_remove", Family::Debug),
    ("process_start", Family::Command),
    ("process_status", Family::Command),
    ("process_output", Family::Command),
    ("process_list", Family::Command),
    ("process_cancel", Family::Command),
    ("test_discover", Family::Command),
    ("test_run", Family::Command),
    ("test_status", Family::Command),
    ("test_failures", Family::Command),
    ("test_cancel", Family::Command),
    ("skill_list", Family::Context),
    ("skill_read", Family::Context),
    ("project_context", Family::Context),
    ("memory_search", Family::Memory),
    ("memory_list", Family::Memory),
    ("learn", Family::Memory),
    ("memory_save", Family::Memory),
    ("memory_update", Family::Memory),
    ("memory_delete", Family::Memory),
    ("plan_list", Family::Plan),
    ("plan_read", Family::Plan),
    ("plan_history", Family::Plan),
    ("plan_status", Family::Plan),
    ("plan_lint", Family::Plan),
    ("plan_implement_prompt", Family::Plan),
    ("plan_mode_enter", Family::Plan),
    ("plan_create", Family::Plan),
    ("plan_update", Family::Plan),
    ("plan_patch", Family::Plan),
    ("plan_ledger_update", Family::Plan),
    ("plan_comment", Family::Plan),
    ("plan_withdraw", Family::Plan),
    ("plan_submit", Family::Plan),
    ("plan_progress", Family::Plan),
    ("plan_complete", Family::Plan),
    ("plan_archive", Family::Plan),
    ("plan_restore", Family::Plan),
    ("plan_delete", Family::Plan),
    ("subagent_start", Family::Agent),
    ("subagent_get", Family::Agent),
    ("subagent_list", Family::Agent),
    ("subagent_wait", Family::Agent),
    ("subagent_cancel", Family::Agent),
    ("subagent_capacity", Family::Agent),
    ("wait", Family::Context),
    ("resource_read", Family::Context),
    ("resource_list", Family::Context),
    ("review_diff", Family::Review),
    ("review_commit", Family::Review),
    ("review_branch", Family::Review),
    ("review_import", Family::Review),
    ("review_status", Family::Review),
    ("experiment_prepare", Family::Review),
    ("experiment_run", Family::Review),
    ("experiment_results", Family::Review),
    ("experiment_compare", Family::Review),
    ("experiment_cancel", Family::Review),
    ("browser_open", Family::Browser),
    ("browser_navigate", Family::Browser),
    ("browser_snapshot", Family::Browser),
    ("browser_screenshot", Family::Browser),
    ("browser_click", Family::Browser),
    ("browser_type", Family::Browser),
    ("browser_list", Family::Browser),
    ("browser_close", Family::Browser),
    ("browser_new_tab", Family::Browser),
    ("browser_list_tabs", Family::Browser),
    ("browser_activate", Family::Browser),
    ("browser_close_tab", Family::Browser),
    ("browser_upload", Family::Browser),
    ("browser_scroll", Family::Browser),
    ("browser_evaluate", Family::Browser),
    ("browser_ax", Family::Browser),
    ("browser_actionables", Family::Browser),
    ("browser_table_rows", Family::Browser),
    ("browser_mouse_wheel", Family::Browser),
    ("browser_drag", Family::Browser),
    ("browser_init_script", Family::Browser),
    ("browser_export_storage_state", Family::Browser),
    ("browser_import_local_storage", Family::Browser),
    ("browser_back", Family::Browser),
    ("browser_forward", Family::Browser),
    ("browser_refresh", Family::Browser),
    ("browser_press", Family::Browser),
    ("browser_select", Family::Browser),
    ("browser_viewport", Family::Browser),
    ("browser_wait", Family::Browser),
    ("browser_extract", Family::Browser),
    ("browser_links", Family::Browser),
    ("browser_images", Family::Browser),
    ("browser_import_cookies", Family::Browser),
    ("browser_console", Family::Browser),
    ("browser_network", Family::Browser),
    ("browser_dialog", Family::Browser),
    ("browser_downloads", Family::Browser),
    ("browser_emulate", Family::Browser),
    ("browser_export_har", Family::Browser),
];

/// The family of a tool, if it is classified.
pub fn family(tool: &str) -> Option<Family> {
    COVERAGE.iter().find(|(n, _)| *n == tool).map(|(_, f)| *f)
}

/// Adds `clientName` to every object in `v` whose `principal` is a key of `names`.
/// The principals whose display name contains `text`, ignoring case.
fn principals_named(names: &HashMap<String, String>, text: &str) -> Vec<String> {
    let text = text.to_lowercase();
    names
        .iter()
        .filter(|(_, name)| name.to_lowercase().contains(&text))
        .map(|(principal, _)| principal.clone())
        .collect()
}

fn annotate_client_names(v: &mut Value, names: &HashMap<String, String>) {
    match v {
        Value::Object(o) => {
            let name = o
                .get("principal")
                .and_then(Value::as_str)
                .and_then(|p| names.get(p))
                .cloned();
            if let Some(name) = name {
                o.insert("clientName".into(), json!(name));
            }
            for child in o.values_mut() {
                annotate_client_names(child, names);
            }
        }
        Value::Array(a) => {
            for child in a {
                annotate_client_names(child, names);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_search_finds_the_callers_whose_name_contains_the_text() {
        let names = HashMap::from([
            ("oauth:abc".to_owned(), "Claude Desktop".to_owned()),
            ("token:def".to_owned(), "CI runner".to_owned()),
        ]);
        assert_eq!(principals_named(&names, "claude"), ["oauth:abc"]);
        assert!(principals_named(&names, "gemini").is_empty());
    }

    #[test]
    fn names_only_the_calls_of_a_known_oauth_client() {
        let names = HashMap::from([("oauth:aaaa".to_string(), "ChatGPT".to_string())]);
        let mut v = json!({
            "calls": [
                {"spanId": "a", "principal": "oauth:aaaa"},
                {"spanId": "b", "principal": "oauth:bbbb"},
                {"spanId": "c", "principal": "local-token"}
            ],
            "call": {"principal": "oauth:aaaa", "children": [{"principal": "oauth:aaaa"}]}
        });
        annotate_client_names(&mut v, &names);
        assert_eq!(v["calls"][0]["clientName"], "ChatGPT");
        assert!(v["calls"][1].get("clientName").is_none());
        assert!(v["calls"][2].get("clientName").is_none());
        assert_eq!(v["call"]["clientName"], "ChatGPT");
        assert_eq!(v["call"]["children"][0]["clientName"], "ChatGPT");
    }
}
