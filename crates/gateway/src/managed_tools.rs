//! The MCP-facing side of managed agents: routing of `agent_*` calls, the child lifecycle tools, the parent tools and
//! the MCP Tasks view. Authorization of a bound child's other calls lives in [`crate::managed_authority`].

use crate::governance::AuditEvent;
use crate::hub::Hub;
use crate::managed::{BACKEND_ID, ManagedRuntime};
use crate::managed_authority::is_child_tool;
use codemcp_agents::managed::model::parse_category;
use codemcp_agents::managed::{
    AuthError, ChildAuthority, CompleteInput, Fact, FactKind, FanoutMode, Limits, ListFilter,
    ManagedError, SessionKey, SpawnRequest, TaskSketch, advise,
};
use codemcp_mcp::CallCtx;
use codemcp_protocol::{Category, ErrorCode, ExecutionEnvelope, ProtocolError};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Where a tool call goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// The workspace host (the person-mediated chat tasks, everything else).
    Host,
    /// A new managed agent.
    Spawn,
    /// `agent_claim`.
    Claim,
    /// `agent_checkpoint`, `agent_reasoning`, `agent_complete`.
    ChildTool,
    /// `agent_get` of a managed agent.
    Get,
    /// `agent_wait` of a managed agent.
    Wait,
    /// `agent_list`: the host's list plus the managed agents.
    List,
    /// `agent_send` to a managed agent.
    Send,
    /// `agent_cancel` of a managed agent.
    Cancel,
    /// `agent_revive` of a managed agent (refused).
    Revive,
    /// `agent_fanout`: advisory capacity and split advice; starts nothing.
    Fanout,
}

/// Decides where a call goes from the tool and its (schema-validated) arguments.
pub fn route(tool: &str, args: &Value) -> Result<Route, ProtocolError> {
    let managed_id = args
        .get("agentId")
        .and_then(Value::as_str)
        .is_some_and(|i| i.starts_with("magent-"));
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    Ok(match tool {
        "agent_spawn" => {
            if s("automation") == "unattended" && s("provider") == BACKEND_ID {
                Route::Spawn
            } else if args.get("scopes").is_some() {
                return Err(ProtocolError::new(
                    ErrorCode::InvalidRequest,
                    "scopes apply only to an unattended chatgpt-web agent",
                ));
            } else {
                Route::Host
            }
        }
        "agent_claim" => Route::Claim,
        t if is_child_tool(t) => Route::ChildTool,
        "agent_get" if managed_id => Route::Get,
        "agent_wait" if managed_id => Route::Wait,
        "agent_send" if managed_id => Route::Send,
        "agent_cancel" if managed_id => Route::Cancel,
        "agent_revive" if managed_id => Route::Revive,
        "agent_list" => Route::List,
        "agent_fanout" => Route::Fanout,
        _ => Route::Host,
    })
}

/// Maps a manager error to the protocol taxonomy (messages carry no secrets).
pub fn managed_error(e: ManagedError) -> ProtocolError {
    let code = match &e {
        ManagedError::Invalid(_) | ManagedError::NotFound | ManagedError::ScopeEscalation => {
            ErrorCode::InvalidRequest
        }
        ManagedError::Conflict(_) => ErrorCode::Conflict,
        ManagedError::Unsupported(_) => ErrorCode::UnsupportedCapability,
        ManagedError::Limit(_) => ErrorCode::RateLimited,
        ManagedError::Unauthorized => ErrorCode::ApprovalDenied,
        ManagedError::Storage => ErrorCode::Internal,
    };
    ProtocolError::new(code, e.to_string())
}

fn invalid(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

/// Who is calling, as far as managed agents are concerned.
#[derive(Debug, Clone)]
pub enum Caller {
    /// An ordinary caller (including the connector owner's own sessions).
    Normal,
    /// A session bound to a working managed child.
    Child(ChildAuthority),
    /// A session bound to a child whose turn was completed and is draining: only a repeat of `agent_complete`.
    Draining(ChildAuthority),
}

/// Text part of a tool result.
fn text(t: impl Into<String>) -> Value {
    json!({"type": "text", "text": t.into()})
}

fn reply(t: impl Into<String>, structured: Value) -> Value {
    json!({"content": [text(t)], "structuredContent": structured})
}

fn iso(ms: i64) -> String {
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
    s["provider"] = json!(BACKEND_ID);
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

fn is_final_for_wait(state: &str) -> bool {
    !matches!(
        state,
        "queued" | "starting" | "working" | "fencing" | "backoff"
    )
}

impl ManagedRuntime {
    /// True while one of the caller's managed agents is still working (not finished, cancelled or failed).
    pub fn agent_is_running(&self, ctx: &CallCtx, id: &str) -> bool {
        self.manager()
            .and_then(|m| m.get(&ctx.caller, id))
            .and_then(|v| v["state"].as_str().map(|s| !is_final_for_wait(s)))
            .unwrap_or(false)
    }

    /// Cancels the managed agents an `eval` call started that are still working: an agent a cell started never outlives
    /// the call. Their tabs are closed by the editor like after `agent_cancel`.
    pub fn cancel_agents(self: &Arc<Self>, ctx: &CallCtx, ids: &[String]) {
        let Some(m) = self.manager() else { return };
        for id in ids {
            if self.agent_is_running(ctx, id)
                && let Ok(out) = m.cancel(&ctx.caller, id)
            {
                self.execute(out.effects);
            }
        }
    }

    // ---- who is calling ------------------------------------------------------------------------------------------

    fn key(ctx: &CallCtx) -> Option<SessionKey> {
        SessionKey::new(&ctx.caller, ctx.session.as_deref()?)
    }

    /// MCP Tasks belong to the connector owner's own session: a session that is, or ever was, bound to a managed child
    /// (active, fenced or ended) gets "unknown task" for every task method, as does any call while the managed store
    /// cannot say who is calling.
    pub fn deny_task_to_child(&self, ctx: &CallCtx) -> Result<(), ProtocolError> {
        match self.caller_kind(ctx) {
            Ok(Caller::Normal) => Ok(()),
            _ => Err(invalid("unknown task")),
        }
    }

    /// Derives, from stored state, what a call from this session may do. A session that was ever bound to a child
    /// never reverts to the rights of the connector owner. Fail-closed: while the managed store is in an error state
    /// or a binding lookup fails, every call is refused (the gateway cannot tell an owner session from a child's).
    pub fn caller_kind(&self, ctx: &CallCtx) -> Result<Caller, ProtocolError> {
        let Some(m) = self.manager() else {
            return Err(invalid(
                "managed agent storage is unavailable, so the gateway cannot tell which sessions are managed agents; every call is refused until it recovers",
            ));
        };
        let Some(key) = Self::key(ctx) else {
            return Ok(Caller::Normal);
        };
        let binding = m.session_binding(&key).map_err(|_| {
            invalid(
                "managed agent storage failed, so the gateway cannot tell whether this session is a managed agent; the call is refused",
            )
        })?;
        let Some(binding) = binding else {
            return Ok(Caller::Normal);
        };
        let ended = || {
            invalid(
                "this MCP session belonged to a managed agent whose authority has ended; it can call nothing",
            )
        };
        if !binding.active {
            return Err(ended());
        }
        match m.authority(&key) {
            Ok(a) => Ok(Caller::Child(a)),
            Err(AuthError::NotWorking(_)) => match m.drain_authority(&key) {
                Ok(a) => Ok(Caller::Draining(a)),
                Err(_) => Err(invalid("this managed agent is not working right now")),
            },
            Err(_) => Err(ended()),
        }
    }

    /// An in-flight child call starts.
    pub fn begin_child_call(&self, ctx: &CallCtx, op: &str) -> Result<(), ProtocolError> {
        let m = self.manager_or_err()?;
        let key = Self::key(ctx).ok_or_else(|| invalid("no MCP session"))?;
        m.call_started(&key, op).map_err(managed_error)
    }

    /// A child call returned (success or failure): only this counts as a completed response.
    pub fn end_child_call(
        &self,
        ctx: &CallCtx,
        op: &str,
        auth: &ChildAuthority,
        env: &ExecutionEnvelope,
        result: &Result<Value, ProtocolError>,
    ) {
        let (Some(m), Some(key)) = (self.manager(), Self::key(ctx)) else {
            return;
        };
        let outcome = if result.is_ok() {
            codemcp_agents::managed::CallOutcome::Completed
        } else {
            codemcp_agents::managed::CallOutcome::Failed
        };
        let _ = m.call_finished(&key, op, outcome);
        for fact in facts_for(&env.tool, env.category, op, result) {
            let _ = m.record_fact(&auth.agent_id, auth.attempt, fact);
        }
    }

    // ---- dispatch ------------------------------------------------------------------------------------------------

    /// Runs a managed route. `child` is the authority of the calling session when it is a bound child.
    pub async fn dispatch(
        self: &Arc<Self>,
        hub: &Arc<Hub>,
        ctx: &CallCtx,
        env: &ExecutionEnvelope,
        route: Route,
    ) -> Result<Value, ProtocolError> {
        let a = &env.args;
        let s = |k: &str| a.get(k).and_then(Value::as_str).unwrap_or("");
        match route {
            Route::Spawn => self.spawn(ctx, env).await,
            Route::Claim => self.claim(hub, ctx, env),
            Route::ChildTool => self.child_tool(ctx, env),
            Route::Get => {
                let v = self.parent_view(ctx, s("agentId"))?;
                Ok(reply(agent_text(&v), agent_structured(&v)))
            }
            Route::Wait => self.wait(ctx, env).await,
            Route::Send => {
                let m = self.manager_or_err()?;
                let effects = m
                    .send(
                        &ctx.caller,
                        s("agentId"),
                        s("message"),
                        a.get("ifRevision").and_then(Value::as_i64),
                    )
                    .map_err(managed_error)?;
                self.execute(effects);
                let v = self.parent_view(ctx, s("agentId"))?;
                let mut st = agent_structured(&v);
                // The follow-up is a new turn, and a new turn is a new task: the handle of the earlier turn stays
                // read-only and can no longer cancel it.
                st["_task"] = task_view(&v);
                Ok(reply(
                    format!("Follow-up sent to {}. {}", s("agentId"), agent_text(&v)),
                    st,
                ))
            }
            Route::Cancel => {
                let m = self.manager_or_err()?;
                let out = m.cancel(&ctx.caller, s("agentId")).map_err(managed_error)?;
                self.execute(out.effects);
                let state = self
                    .settle_state(s("agentId"), Duration::from_secs(5))
                    .await;
                let exited = state != "fencing";
                let v = self.parent_view(ctx, s("agentId"))?;
                let mut st = agent_structured(&v);
                st["attemptExited"] = json!(exited);
                Ok(reply(
                    format!(
                        "Cancelled {}: {} ({})",
                        s("agentId"),
                        state,
                        if exited {
                            "the attempt's tab was confirmed closed"
                        } else {
                            "the attempt has not been confirmed gone yet"
                        }
                    ),
                    st,
                ))
            }
            Route::Fanout => self.fanout(ctx, env),
            Route::Revive => Err(invalid(
                "a managed agent cannot be revived; start a new one with agent_spawn",
            )),
            Route::Host | Route::List => Err(ProtocolError::new(
                ErrorCode::Internal,
                "not a managed route",
            )),
        }
    }

    /// One of the caller's agents with its place in the graph: its parent and a summary of every child.
    fn parent_view(&self, ctx: &CallCtx, id: &str) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let mut v = m
            .get(&ctx.caller, id)
            .ok_or_else(|| invalid("no such agent"))?;
        if let Some((at, t)) = self.visible_reply(id) {
            v["lastVisibleReply"] = json!({"text": t, "atMs": at, "untrusted": true, "note": "Read from the chat page; it is not the result."});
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

    // ---- spawn ---------------------------------------------------------------------------------------------------

    async fn spawn(
        self: &Arc<Self>,
        ctx: &CallCtx,
        env: &ExecutionEnvelope,
    ) -> Result<Value, ProtocolError> {
        let a = &env.args;
        let cfg = self.config();
        if !cfg.enabled {
            return Err(ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                "managed ChatGPT Web agents are off: enable them in CodeMCP Settings > Managed agents (they automate chatgpt.com, which OpenAI's terms do not permit; your decision)",
            ));
        }
        let m = self.manager_or_err()?;
        let prompt = a.get("prompt").and_then(Value::as_str).unwrap_or("");
        if prompt.trim().is_empty() {
            return Err(invalid("a prompt is required"));
        }
        // Scopes: a subset of what the caller itself may use, never `control`.
        let mut ceiling: Vec<Category> = [
            Category::Read,
            Category::Write,
            Category::Execute,
            Category::Network,
        ]
        .into_iter()
        .filter(|c| ctx.allows(*c))
        .collect();
        let scopes = match a.get("scopes") {
            // Delegation is opt-in per scope: execute and network equal the owner's own rights for those tools.
            None if ceiling.contains(&Category::Read) => vec![Category::Read],
            None => return Err(invalid("a requested scope is outside your own scopes")),
            Some(v) => {
                let list = v
                    .as_array()
                    .ok_or_else(|| invalid("scopes must be a list"))?;
                let mut out = Vec::new();
                for item in list {
                    let c = item
                        .as_str()
                        .and_then(parse_category)
                        .ok_or_else(|| invalid("unknown scope"))?;
                    if c == Category::Control {
                        return Err(invalid("the control scope is never delegated"));
                    }
                    if !ceiling.contains(&c) {
                        return Err(invalid("a requested scope is outside your own scopes"));
                    }
                    out.push(c);
                }
                if out.is_empty() {
                    return Err(invalid("scopes must not be empty"));
                }
                out
            }
        };
        ceiling.clear();
        let (ok, items, _diag, at) = self.readiness(false, Some(&env.window_instance_id)).await;
        if !ok {
            let why = items
                .iter()
                .find(|i| i["ok"] == false)
                .and_then(|i| i["detail"].as_str())
                .unwrap_or("a prerequisite is missing");
            return Err(ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                format!("managed ChatGPT Web agents are not ready: {why}"),
            ));
        }
        let parent_id = a.get("parentId").and_then(Value::as_str).map(str::to_owned);
        if let Some(p) = &parent_id
            && !p.starts_with("magent-")
        {
            return Err(invalid(
                "the parent of a managed agent must be a managed agent",
            ));
        }
        let out = m
            .spawn(SpawnRequest {
                controller: ctx.caller.clone(),
                workspace_identity: env.workspace_identity.clone(),
                generation: i64::try_from(env.activation_generation).unwrap_or(0),
                parent_id,
                parent_session: Self::key(ctx),
                backend: self.backend_info(Some(at)),
                scopes,
                task_prompt: prompt.to_owned(),
                idempotency_key: env.idempotency_key.clone(),
            })
            .map_err(managed_error)?;
        if out.created
            && let Some(ms) = a.get("timeoutMs").and_then(Value::as_u64)
        {
            self.set_deadline(&out.agent_id, ms);
        }
        self.execute(out.effects);
        let v = m
            .get(&ctx.caller, &out.agent_id)
            .ok_or_else(|| invalid("no such agent"))?;
        let mut st = agent_structured(&v);
        st["created"] = json!(out.created);
        st["_task"] = task_view(&v);
        Ok(reply(
            format!(
                "{} managed agent {} ({}). It works unattended in a ChatGPT Temporary Chat through your connector. Use agent_wait or agent_get with agentId {}.",
                if out.created { "Started" } else { "Found" },
                out.agent_id,
                out.state.as_str(),
                out.agent_id
            ),
            st,
        ))
    }

    // ---- claim and child tools -----------------------------------------------------------------------------------

    fn claim(
        &self,
        hub: &Arc<Hub>,
        ctx: &CallCtx,
        env: &ExecutionEnvelope,
    ) -> Result<Value, ProtocolError> {
        let generic = || invalid("claim rejected");
        let Some(key) = Self::key(ctx) else {
            return Err(invalid(
                "this connection carries no MCP session or ChatGPT conversation id, so a managed child cannot be bound",
            ));
        };
        let m = self.manager_or_err().map_err(|_| generic())?;
        let a = &env.args;
        let (id, token) = (
            a.get("agentId").and_then(Value::as_str).unwrap_or(""),
            a.get("claimToken").and_then(Value::as_str).unwrap_or(""),
        );
        let private = |why: &str| {
            hub.audit.record(AuditEvent {
                seq: 0,
                at_unix_ms: u64::try_from(crate_now()).unwrap_or(0),
                tool: "agent_claim".to_owned(),
                category: "read",
                principal: ctx.caller.clone(),
                operation_id: env.operation_id.clone(),
                generation: env.activation_generation,
                approval: "none",
                mode: "",
                outcome: format!("claim_rejected:{why}"),
                duration_ms: 0,
                args_fingerprint: String::new(),
                agent_id: None,
                attempt: None,
                parent_operation_id: None,
            });
        };
        let expect = (
            env.workspace_identity.as_str(),
            i64::try_from(env.activation_generation).unwrap_or(-1),
        );
        match m.claim_checked(&key, id, token, Some(expect)) {
            Ok(auth) => {
                self.note_binding(id, &ctx.caller, &ctx.transport, auth.attempt);
                let scopes: Vec<&str> = auth.scopes.iter().map(|c| c.as_str()).collect();
                Ok(reply(
                    format!(
                        "Claimed managed agent {} (attempt {}). You may use these tool scopes: {}. Next: load workspace context, report progress with agent_reasoning, save checkpoints with agent_checkpoint, and finish with agent_complete.",
                        auth.agent_id,
                        auth.attempt,
                        scopes.join(", ")
                    ),
                    json!({
                        "agentId": auth.agent_id,
                        "attempt": auth.attempt,
                        "turn": auth.turn,
                        "scopes": scopes,
                        "workspaceId": auth.workspace_identity,
                        "nextSteps": [
                            "call workspace_info and project_context for fresh canonical context",
                            "report progress with agent_reasoning",
                            "save recovery notes with agent_checkpoint",
                            "finish with agent_complete as the last CodeMCP tool call"
                        ],
                    }),
                ))
            }
            Err(f) => {
                private(f.reason.as_str());
                Err(generic())
            }
        }
    }

    fn child_tool(
        self: &Arc<Self>,
        ctx: &CallCtx,
        env: &ExecutionEnvelope,
    ) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let key = Self::key(ctx).ok_or_else(|| invalid("no MCP session"))?;
        let a = &env.args;
        let s = |k: &str| a.get(k).and_then(Value::as_str);
        match env.tool.as_str() {
            "agent_checkpoint" => {
                let rev = m
                    .checkpoint(
                        &key,
                        s("text").unwrap_or(""),
                        a.get("ifRevision").and_then(Value::as_i64),
                    )
                    .map_err(managed_error)?;
                Ok(reply(
                    format!("Checkpoint saved (revision {rev})."),
                    json!({"revision": rev}),
                ))
            }
            "agent_reasoning" => {
                m.reasoning(&key, s("text").unwrap_or(""))
                    .map_err(managed_error)?;
                Ok(reply("Progress recorded.", json!({"recorded": true})))
            }
            "agent_complete" => {
                let body = match (s("resultMarkdown"), s("result_markdown")) {
                    (Some(x), Some(y)) if x != y => {
                        return Err(invalid(
                            "resultMarkdown and result_markdown differ; send one of them",
                        ));
                    }
                    (Some(x), _) | (None, Some(x)) => x.to_owned(),
                    (None, None) => String::new(),
                };
                let done = m
                    .complete(
                        &key,
                        CompleteInput {
                            status: s("status").unwrap_or("").to_owned(),
                            summary: s("summary").unwrap_or("").to_owned(),
                            result_markdown: body,
                        },
                    )
                    .map_err(managed_error)?;
                if let Some(auth) = self.drain_target(&key) {
                    self.spawn_drain(key, auth.0, auth.1);
                }
                Ok(reply(
                    format!(
                        "Completion recorded for turn {} ({}). Do not call more CodeMCP tools; give your final message.",
                        done.turn,
                        done.status.as_str()
                    ),
                    json!({"turn": done.turn, "status": done.status.as_str(), "recorded": true}),
                ))
            }
            _ => Err(invalid("not a child tool")),
        }
    }

    fn drain_target(&self, key: &SessionKey) -> Option<(String, i64)> {
        let a = self.manager()?.drain_authority(key).ok()?;
        Some((a.agent_id, a.attempt))
    }

    /// After a completion: once the child's in-flight calls are done, finish the turn. The manager's own timer is the
    /// upper bound.
    fn spawn_drain(self: &Arc<Self>, key: SessionKey, agent_id: String, attempt: i64) {
        let me = Arc::clone(self);
        tokio::spawn(async move {
            let Some(m) = me.manager().cloned() else {
                return;
            };
            let end = Instant::now() + m.policy().completion_drain;
            while m.in_flight(&key) > 0 && Instant::now() < end {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            if let Ok(effects) = m.finish_completion(&agent_id, attempt) {
                me.execute(effects);
            }
        });
    }

    // ---- wait and list -------------------------------------------------------------------------------------------

    async fn wait(&self, ctx: &CallCtx, env: &ExecutionEnvelope) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let id = env
            .args
            .get("agentId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let ms = env
            .args
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(20_000)
            .clamp(1000, 60_000);
        let end = Instant::now() + Duration::from_millis(ms);
        let notify = m.subscribe();
        loop {
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let v = self.parent_view(ctx, id)?;
            let done = is_final_for_wait(v["state"].as_str().unwrap_or(""));
            let left = end.saturating_duration_since(Instant::now());
            if done || left.is_zero() {
                let mut st = agent_structured(&v);
                st["timedOut"] = json!(!done);
                let head = if done {
                    String::new()
                } else {
                    "Still working (a working agent has no result yet); call agent_wait again.\n"
                        .to_owned()
                };
                return Ok(reply(format!("{head}{}", agent_text(&v)), st));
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
                        "{} [managed, chatgpt-web] {} - {}",
                        v["id"].as_str().unwrap_or(""),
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

    // ---- fan-out advice ------------------------------------------------------------------------------------------

    /// `agent_fanout`: the mode in force, the effective capacity and, for `tasks`, the advice. Starts nothing, widens
    /// no scope and never suggests a grandchild. The override it can set is transient and private to (caller,
    /// workspace).
    fn fanout(&self, ctx: &CallCtx, env: &ExecutionEnvelope) -> Result<Value, ProtocolError> {
        let a = &env.args;
        let workspace = env.workspace_identity.as_str();
        let sketches = parse_sketches(a.get("tasks"))?;
        match a.get("mode").and_then(Value::as_str) {
            None => {}
            Some("reset") => self.set_fanout_override(&ctx.caller, workspace, None),
            Some(text) => {
                let mode = FanoutMode::parse(text).ok_or_else(|| invalid("unknown fanout mode"))?;
                self.set_fanout_override(&ctx.caller, workspace, Some(mode));
            }
        }
        let cfg = self.config();
        let overridden = self.fanout_override(&ctx.caller, workspace);
        let mode = overridden.unwrap_or(cfg.fanout_mode);
        let limits = self
            .manager()
            .map(|m| m.limits().clone())
            .unwrap_or_default();
        let (running, queued) = self.occupancy();
        let cached = self.cached_readiness();
        let mut why_not: Vec<&str> = Vec::new();
        if !cfg.enabled {
            why_not.push("managed agents are off");
        }
        if self.manager().is_none() {
            why_not.push("managed agent storage is unavailable");
        }
        if cfg.missing().is_some() {
            why_not.push("no connector is configured");
        }
        if cached.is_some_and(|(ok, _)| !ok) {
            why_not.push("the last readiness check failed");
        }
        let available = why_not.is_empty();
        let capacity = Limits {
            max_total: limits.max_total.min(cfg.max_agents),
            ..limits.clone()
        };
        let parallel = capacity.max_total.min(capacity.max_children_per_parent);
        let free = capacity
            .max_total
            .saturating_sub(usize::try_from(running).unwrap_or(usize::MAX));
        let mut out = json!({
            "mode": mode.as_str(),
            "source": if overridden.is_some() { "override" } else { "config" },
            "configuredMode": cfg.fanout_mode.as_str(),
            "override": overridden.map(FanoutMode::as_str),
            "proactiveGuidance": mode != FanoutMode::Off,
            "advisoryOnly": true,
            "capacity": {
                "available": available,
                "unavailableBecause": why_not,
                "backend": {
                    "id": BACKEND_ID,
                    "enabled": cfg.enabled,
                    "readiness": match cached {
                        Some((true, _)) => "ready",
                        Some((false, _)) => "not_ready",
                        None => "unchecked",
                    },
                    "checkedMs": cached.map(|(_, at)| at),
                    "maxAgents": cfg.max_agents,
                },
                "global": {"maxTotal": limits.max_total, "running": running, "queued": queued},
                "perParent": {"maxChildren": limits.max_children_per_parent},
                "depth": {
                    "max": limits.max_depth,
                    "childrenAllowed": limits.max_depth >= 1,
                    "grandchildrenAllowed": limits.max_depth >= 2,
                },
                "effectiveParallel": if available { parallel } else { 0 },
                "freeNow": if available { free.min(parallel) } else { 0 },
            },
        });
        let mut text_out = format!(
            "Fan-out mode: {} ({}). Advisory only: nothing is started.",
            mode.as_str(),
            if overridden.is_some() {
                "your transient override"
            } else {
                "configured"
            }
        );
        if !available {
            text_out.push_str(&format!(
                " Managed children are unavailable: {}.",
                why_not.join(", ")
            ));
        }
        if let Some(tasks) = sketches {
            let advice = advise(mode, &tasks, &capacity, available);
            text_out.push_str(&format!(
                "\nAdvice: {} - {}",
                if advice.should_split {
                    format!("split into batches {:?}", advice.batches)
                } else {
                    "do not split".to_owned()
                },
                advice.reasons.join("; ")
            ));
            out["advice"] = json!({
                "shouldSplit": advice.should_split,
                "maxChildren": advice.max_children,
                "batches": advice.batches,
                "conflicts": advice
                    .conflicts
                    .iter()
                    .map(|c| json!({"a": c.a, "b": c.b, "paths": c.paths}))
                    .collect::<Vec<_>>(),
                "reasons": advice.reasons,
            });
        }
        Ok(reply(text_out, out))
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
        "{}{} [managed, chatgpt-web] {} (attempt {}) - {}",
        "  ".repeat(depth),
        node["id"].as_str().unwrap_or(""),
        node["state"].as_str().unwrap_or(""),
        node["attempt"],
        node["summary"].as_str().unwrap_or("")
    ));
    for child in node["children"].as_array().into_iter().flatten() {
        tree_lines(child, out);
    }
}

/// The `tasks` of `agent_fanout`: ids must be unique.
fn parse_sketches(tasks: Option<&Value>) -> Result<Option<Vec<TaskSketch>>, ProtocolError> {
    let Some(list) = tasks.and_then(Value::as_array) else {
        return Ok(None);
    };
    let paths = |v: &Value, key: &str| -> Vec<String> {
        v[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p.as_str().map(str::to_owned))
            .collect()
    };
    let mut out: Vec<TaskSketch> = Vec::new();
    for t in list {
        let id = t["id"].as_str().unwrap_or("").to_owned();
        if id.is_empty() || out.iter().any(|o| o.id == id) {
            return Err(invalid("task ids must be non-empty and unique"));
        }
        out.push(TaskSketch {
            title: t["title"].as_str().unwrap_or("").to_owned(),
            reads: paths(t, "reads"),
            writes: paths(t, "writes"),
            id,
        });
    }
    Ok(Some(out))
}

fn crate_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(0))
}

/// Facts the SERVER observed about a child call: the operation and its outcome, the path a write changed, a test's
/// state. Never arguments or output.
fn facts_for(
    tool: &str,
    category: Category,
    op: &str,
    result: &Result<Value, ProtocolError>,
) -> Vec<Fact> {
    let mut out = vec![Fact {
        kind: FactKind::OpStatus,
        text: format!(
            "{tool} {op}: {}",
            if result.is_ok() { "ok" } else { "failed" }
        ),
    }];
    if let Ok(v) = result {
        let sc = &v["structuredContent"];
        if category == Category::Write {
            let paths = ["path", "to"]
                .iter()
                .filter_map(|k| sc[*k].as_str())
                .map(str::to_owned);
            for p in paths {
                out.push(Fact {
                    kind: FactKind::PathChanged,
                    text: p,
                });
            }
        }
        if tool == "test_run"
            && let Some(state) = sc["status"].as_str().or_else(|| sc["state"].as_str())
        {
            out.push(Fact {
                kind: FactKind::TestResult,
                text: format!("test_run {op}: {state}"),
            });
        }
    }
    out
}

impl Hub {
    /// Installs the managed agent runtime (once, at startup).
    pub fn set_managed(&self, m: Arc<ManagedRuntime>) {
        let _ = self.managed.set(m);
    }

    /// The managed agent runtime, when installed.
    pub fn managed(&self) -> Option<Arc<ManagedRuntime>> {
        self.managed.get().cloned()
    }

    /// `managed.*` and `agents.managed.*`: the owner's settings and views (an editor user action, never an MCP tool).
    pub(crate) async fn managed_call(
        &self,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let rt = self.managed().ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                "managed agents are not available",
            )
        })?;
        match method {
            "managed.status" => Ok(rt.status()),
            "managed.configure" => rt.configure(p),
            "managed.check" => Ok(rt.check(Some(window)).await),
            "agents.managed.list" => rt.owner_list(p),
            "agents.managed.get" => {
                let id = p.get("agentId").and_then(Value::as_str).unwrap_or("");
                rt.owner_view(id)
                    .ok_or_else(|| invalid("no such managed agent"))
            }
            "agents.managed.cancel" => {
                let id = p.get("agentId").and_then(Value::as_str).unwrap_or("");
                rt.owner_cancel(id).await
            }
            "agents.managed.delete" => {
                let id = p.get("agentId").and_then(Value::as_str).unwrap_or("");
                rt.owner_delete(id)
            }
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }

    /// Cancels managed agents of a revoked OAuth principal (or of every grant for the prefix `oauth:`).
    pub(crate) fn managed_principal_revoked(&self, prefix: &str) {
        if let Some(rt) = self.managed() {
            rt.principal_revoked(prefix);
        }
    }
}
