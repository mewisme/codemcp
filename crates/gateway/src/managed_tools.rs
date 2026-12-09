//! The MCP-facing side of managed agents: routing of `agent_*` calls, the child lifecycle tools, the parent tools and
//! the MCP Tasks view. Authorization of a bound child's other calls lives in [`crate::managed_authority`].

use crate::governance::AuditEvent;
use crate::hub::Hub;
use crate::managed::{BACKEND_ID, ManagedRuntime};
use crate::managed_authority::is_child_tool;
use codemcp_agents::managed::model::parse_category;
use codemcp_agents::managed::{
    AuthError, ChildAuthority, CompleteInput, Fact, FactKind, ListFilter, ManagedError, SessionKey,
    SpawnRequest,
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
        "taskId": v["id"],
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
    // ---- who is calling ------------------------------------------------------------------------------------------

    fn key(ctx: &CallCtx) -> Option<SessionKey> {
        SessionKey::new(&ctx.caller, ctx.session.as_deref()?)
    }

    /// Derives, from stored state, what a call from this session may do. A session that was ever bound to a child
    /// never reverts to the rights of the connector owner.
    pub fn caller_kind(&self, ctx: &CallCtx) -> Result<Caller, ProtocolError> {
        let (Some(m), Some(key)) = (self.manager(), Self::key(ctx)) else {
            return Ok(Caller::Normal);
        };
        let Some(binding) = m.session_binding(&key) else {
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
                Ok(reply(
                    format!("Follow-up sent to {}. {}", s("agentId"), agent_text(&v)),
                    agent_structured(&v),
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
            Route::Revive => Err(invalid(
                "a managed agent cannot be revived; start a new one with agent_spawn",
            )),
            Route::Host | Route::List => Err(ProtocolError::new(
                ErrorCode::Internal,
                "not a managed route",
            )),
        }
    }

    fn parent_view(&self, ctx: &CallCtx, id: &str) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let mut v = m
            .get(&ctx.caller, id)
            .ok_or_else(|| invalid("no such agent"))?;
        if let Some((at, t)) = self.visible_reply(id) {
            v["lastVisibleReply"] = json!({"text": t, "atMs": at, "untrusted": true, "note": "Read from the chat page; it is not the result."});
        }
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
            None => ceiling.clone(),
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
                "this connection has no MCP session, so a managed child cannot be bound",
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
            });
        };
        match m.claim_diagnosed(&key, id, token) {
            Ok(auth) => {
                if auth.workspace_identity != env.workspace_identity
                    || u64::try_from(auth.generation).ok() != Some(env.activation_generation)
                {
                    private("workspace_changed");
                    return Err(generic());
                }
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
        let lines: Vec<String> = managed
            .iter()
            .map(|v| {
                format!(
                    "{} [managed, chatgpt-web] {} - {}",
                    v["id"].as_str().unwrap_or(""),
                    v["state"].as_str().unwrap_or(""),
                    v["summary"].as_str().unwrap_or("")
                )
            })
            .collect();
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
                Ok(p)
            }
            Err(_) => Ok(reply(
                if lines.is_empty() {
                    "No managed agents.".to_owned()
                } else {
                    format!("Managed agents:\n{}", lines.join("\n"))
                },
                json!({"agents": [], "managedAgents": managed}),
            )),
        }
    }

    // ---- MCP Tasks -----------------------------------------------------------------------------------------------

    /// A Tasks operation on a `magent-` id. A foreign agent, an unknown one and one of another workspace are all
    /// "unknown task".
    pub async fn task_op(
        self: &Arc<Self>,
        ctx: &CallCtx,
        op: codemcp_mcp::TaskOp,
        id: &str,
        workspace: &str,
    ) -> Result<Value, ProtocolError> {
        let unknown = || invalid("unknown task");
        let m = self.manager_or_err()?;
        let v = m.get(&ctx.caller, id).ok_or_else(unknown)?;
        if m.owner_get(id)
            .and_then(|o| o["workspaceIdentity"].as_str().map(str::to_owned))
            != Some(workspace.to_owned())
        {
            return Err(unknown());
        }
        match op {
            codemcp_mcp::TaskOp::Get => Ok(task_view(&v)),
            codemcp_mcp::TaskOp::Update => Ok(json!({})),
            codemcp_mcp::TaskOp::Cancel => {
                let out = m.cancel(&ctx.caller, id).map_err(managed_error)?;
                self.execute(out.effects);
                Ok(json!({}))
            }
        }
    }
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
