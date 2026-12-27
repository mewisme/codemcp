//! The MCP-facing side of managed agents: routing of `agent_*` calls, the child lifecycle tools and the spawn of a new
//! managed agent. How agents are shown to the parent lives in [`super::view`]; authorization of a bound child's other
//! calls lives in [`crate::managed_authority`].

use super::runtime::ManagedRuntime;
use super::view::{agent_structured, agent_text, is_final_for_wait, reply, task_view};
use crate::capabilities::Capabilities;
use crate::governance::AuditEvent;
use crate::hub::Hub;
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
    /// `agent_poll` of managed agents.
    Poll,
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
    let polled = super::view::poll_ids(args);
    let managed_polled = polled.iter().filter(|i| i.starts_with("magent-")).count();
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("");
    Ok(match tool {
        "agent_spawn" => {
            if s("automation") == "unattended" {
                Route::Spawn
            } else if args.get("scopes").is_some() || args.get("capabilities").is_some() {
                return Err(ProtocolError::new(
                    ErrorCode::InvalidRequest,
                    "scopes and capabilities apply only to an unattended managed agent",
                ));
            } else {
                Route::Host
            }
        }
        "agent_claim" => Route::Claim,
        t if is_child_tool(t) => Route::ChildTool,
        "agent_get" if managed_id => Route::Get,
        "agent_poll" if managed_polled == polled.len() && !polled.is_empty() => Route::Poll,
        "agent_poll" if managed_polled > 0 => {
            return Err(ProtocolError::new(
                ErrorCode::InvalidRequest,
                "poll managed agents (magent-...) and chat tasks in separate agent_poll calls",
            ));
        }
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

pub(super) fn invalid(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

/// Rewrites an `agent_spawn` before it is routed and approved. A named agent definition supplies the instructions, the
/// upper bound of the scopes, the default backend and the rules and skills named in the prompt. What narrows an
/// unattended agent (the caller's profile, the definition's, and its `skills` and `rules`) is recorded in `profiles`,
/// which a caller cannot set. Nothing here grants anything.
pub(crate) fn apply_definition(
    capabilities: &Capabilities,
    principal: &str,
    args: &mut Value,
) -> Result<(), ProtocolError> {
    let Some(obj) = args.as_object_mut() else {
        return Ok(());
    };
    obj.remove("profiles");
    let unattended = obj.get("automation").and_then(Value::as_str) == Some("unattended");
    let definition = match obj.get("agent").and_then(Value::as_str) {
        None => None,
        Some(name) => Some((
            name.to_owned(),
            capabilities.agent_definition(name).ok_or_else(|| {
                invalid("there is no agent definition of that name in this workspace")
            })?,
        )),
    };
    let mut profiles: Vec<String> = Vec::new();
    if unattended {
        profiles.extend(capabilities.profile_of(principal));
    }
    if let Some((name, definition)) = definition {
        let mut prompt = definition.prompt.trim_end().to_owned();
        // A child is given the named rules in full: it may have no way to ask for them.
        let rules = capabilities
            .rule_texts(principal, definition.rules.as_deref().unwrap_or_default())
            .map_err(|missing| {
                invalid(&format!(
                    "the agent definition names a rule this workspace does not have: {missing}"
                ))
            })?;
        if !rules.is_empty() {
            prompt.push_str("\n\nRules for this task (guidance only; they grant no permission):");
            for (rule, text) in &rules {
                prompt.push_str(&format!("\n\n### {rule}\n{}", text.trim()));
            }
        }
        if let Some(skills) = definition.skills.as_deref().filter(|s| !s.is_empty()) {
            prompt.push_str("\n\nSkills for this task (read them with skill_read): ");
            prompt.push_str(&skills.join(", "));
        }
        let task = obj.get("prompt").and_then(Value::as_str).unwrap_or("");
        prompt.push_str("\n\n");
        prompt.push_str(task);
        obj.insert("prompt".into(), json!(prompt));
        if let Some(backend) = definition.backend
            && !obj.contains_key("backend")
        {
            obj.insert("backend".into(), json!(backend));
        }
        if unattended {
            let allowed = json!(definition.scopes);
            let mut scopes = match obj.get("scopes") {
                Some(Value::Array(list)) => list.clone(),
                _ => vec![json!("read")],
            };
            scopes.retain(|s| allowed.as_array().is_some_and(|a| a.contains(s)));
            if scopes.is_empty() {
                return Err(invalid(
                    "the agent definition allows none of the requested scopes",
                ));
            }
            obj.insert("scopes".into(), Value::Array(scopes));
            if let Some(profile) = definition.profile
                && !profiles.contains(&profile)
            {
                profiles.push(profile);
            }
            if definition.skills.is_some() || definition.rules.is_some() {
                profiles.push(format!("{}{name}", crate::capabilities::AGENT_BOUND));
            }
        }
    }
    if !profiles.is_empty() {
        obj.insert("profiles".into(), json!(profiles));
    }
    Ok(())
}

/// Who is calling, as far as managed agents are concerned.
#[derive(Debug, Clone)]
pub enum Caller {
    /// An ordinary caller (including the owner's own sessions).
    Normal,
    /// A session bound to a working managed child.
    Child(ChildAuthority),
    /// A session bound to a child whose turn was completed and is draining: only a repeat of `agent_complete`.
    Draining(ChildAuthority),
}

impl Caller {
    /// The capability profiles a managed agent is bound to.
    pub(crate) fn profiles(&self) -> &[String] {
        match self {
            Caller::Normal => &[],
            Caller::Child(a) | Caller::Draining(a) => {
                a.policy.as_ref().map_or(&[], |p| &p.profiles)
            }
        }
    }
}

impl ManagedRuntime {
    /// True while one of the caller's managed agents is still working (not finished, cancelled or failed).
    pub fn agent_is_running(&self, ctx: &CallCtx, id: &str) -> bool {
        self.manager()
            .and_then(|m| m.get(&ctx.caller, id))
            .and_then(|v| v["state"].as_str().map(|s| !is_final_for_wait(s)))
            .unwrap_or(false)
    }

    /// Cancels every working agent a principal controls (its credential was revoked, expired or cut back).
    pub(crate) fn cancel_controlled(self: &Arc<Self>, controller: &str) {
        let Some(m) = self.manager() else { return };
        let filter = ListFilter {
            active_only: true,
            ..ListFilter::default()
        };
        for agent in m.list(controller, &filter) {
            if let Some(id) = agent.get("id").and_then(Value::as_str)
                && let Ok(out) = m.cancel(controller, id)
            {
                self.execute(out.effects);
            }
        }
    }

    /// Cancels the managed agents an `execute` call started that are still working: an agent a cell started never outlives
    /// the call. They end like after `agent_cancel`.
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

    // ---- routing ------------------------------------------------------------------------------------------------

    /// Decides, before the call is bound and approved, which backend an unattended `agent_spawn` runs on and which
    /// backends a failed attempt may move to, and writes both into the arguments (`provider`, `failover`), so the
    /// approval shows and binds exactly what will run. A caller can never supply `failover`: it is replaced here.
    ///
    /// A spawn that names a backend runs on it alone, unless the owner turned on `routingSpillover`. A spawn that names
    /// none runs on the first enabled backend of the owner's routing order (backends not listed follow in registration
    /// order) and may fail over to the other enabled ones, in that order.
    pub fn route_spawn(&self, args: &mut Value) -> Result<(), ProtocolError> {
        let Some(obj) = args.as_object_mut() else {
            return Ok(());
        };
        if obj.get("automation").and_then(Value::as_str) != Some("unattended") {
            return Ok(());
        }
        obj.remove("failover");
        let cfg = self.config();
        let mut order: Vec<&str> = cfg
            .routing_order
            .iter()
            .filter_map(|id| self.registry.get(id).map(|b| b.id()))
            .collect();
        // An owner who ordered the backends chose which ones are automatic; with no order every backend is a
        // candidate, in registration order.
        if cfg.routing_order.is_empty() {
            order = self.registry.iter().map(|b| b.id()).collect();
        }
        // A backend can take the agent only when every scope it asks for is within the backend's own ceiling.
        let wanted: Vec<Category> = match obj.get("scopes").and_then(Value::as_array) {
            Some(list) => list
                .iter()
                .filter_map(|s| s.as_str().and_then(parse_category))
                .collect(),
            None => vec![Category::Read],
        };
        let enabled = |id: &str| {
            self.registry.get(id).is_some_and(|b| {
                let ceiling = b.descriptor().scope_ceiling;
                b.enabled() && wanted.iter().all(|c| ceiling.contains(c))
            })
        };
        let named = obj
            .get("backend")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let (primary, spill) = match named {
            Some(n) => {
                // The owner is never asked about a spawn that cannot run: a named backend must cover the scopes.
                if let Some(b) = self.registry.get(&n) {
                    let ceiling = b.descriptor().scope_ceiling;
                    if let Some(c) = wanted.iter().find(|c| !ceiling.contains(c)) {
                        return Err(ProtocolError::new(
                            ErrorCode::InvalidRequest,
                            format!(
                                "managed agent backend {n} cannot take the {} scope (it is limited to: {})",
                                c.as_str(),
                                ceiling
                                    .iter()
                                    .map(|c| c.as_str())
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            ),
                        ));
                    }
                }
                (n, cfg.routing_spillover)
            }
            None => {
                let first = order.iter().copied().find(|id| enabled(id)).ok_or_else(|| {
                    ProtocolError::new(
                        ErrorCode::UnsupportedCapability,
                        "no enabled managed agent backend can take the requested scopes; turn one on in the Control Center",
                    )
                })?;
                (first.to_owned(), true)
            }
        };
        // A model or an effort is named in one account's own picker: another web chat backend does not offer it, so a
        // spawn that asks for one never fails over to a web backend.
        let picked = obj.contains_key("model") || obj.contains_key("effort");
        let failover: Vec<String> = if spill {
            order
                .iter()
                .copied()
                .filter(|id| *id != primary && enabled(id))
                .filter(|id| {
                    !picked
                        || self
                            .registry
                            .get(id)
                            .is_some_and(|b| b.descriptor().kind != super::backends::Kind::Web)
                })
                .map(str::to_owned)
                .collect()
        } else {
            Vec::new()
        };
        if let Some(why) = self.registry.get(&primary).and_then(|b| {
            b.enabled()
                .then(|| b.spawn_blocker(&Value::Object(obj.clone())))
                .flatten()
        }) {
            return Err(ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                format!("managed agent backend {primary} cannot take this task: {why}"),
            ));
        }
        obj.insert("backend".to_owned(), json!(primary));
        if !failover.is_empty() {
            obj.insert("failover".to_owned(), json!(failover));
        }
        Ok(())
    }

    /// While a managed agent is waiting for its claim, a session that is bound to no agent still has the owner's rights
    /// (one connector serves everything), so its effectful calls keep asking even in the modes that skip the prompt,
    /// except Full Control, which asks nothing.
    pub fn claim_window_open(&self) -> bool {
        self.config().claim_guard && self.manager().is_some_and(|m| m.claims_pending() > 0)
    }

    // ---- who is calling ------------------------------------------------------------------------------------------

    pub(super) fn key(ctx: &CallCtx) -> Option<SessionKey> {
        SessionKey::new(&ctx.caller, ctx.session.as_deref()?)
    }

    /// MCP Tasks belong to the owner's own session: a session that is, or ever was, bound to a managed child
    /// (active, fenced or ended) gets "unknown task" for every task method, as does any call while the managed store
    /// cannot say who is calling.
    pub fn deny_task_to_child(&self, ctx: &CallCtx) -> Result<(), ProtocolError> {
        match self.caller_kind(ctx) {
            Ok(Caller::Normal) => Ok(()),
            _ => Err(invalid("unknown task")),
        }
    }

    /// A child lifecycle call may carry the agent's id and claim secret (`agentId`, `claimToken`): a provider that opens
    /// a new MCP session per tool call proves the agent that way, and the call's session takes over the claimed
    /// attempt. Both fields are removed from the arguments here; a rejected proof leaves the session unbound, so the
    /// call is refused as from a session that never claimed.
    pub fn rebind_child(&self, ctx: &CallCtx, args: &mut Value) {
        let Some(obj) = args.as_object_mut() else {
            return;
        };
        let (token, id) = (obj.remove("claimToken"), obj.remove("agentId"));
        if let (Some(Value::String(token)), Some(Value::String(id)), Some(key), Some(m)) =
            (token, id, Self::key(ctx), self.manager())
        {
            let _ = m.rebind_session(&key, &id, &token);
        }
    }

    /// Derives, from stored state, what a call from this session may do. A session that was ever bound to a child
    /// never reverts to the rights of the owner. Fail-closed: while the managed store is in an error state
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
            Route::Spawn => self.spawn(hub, ctx, env).await,
            Route::Claim => self.claim(hub, ctx, env),
            Route::ChildTool => self.child_tool(ctx, env),
            Route::Get => {
                let v = self.parent_view(ctx, s("agentId"))?;
                Ok(reply(agent_text(&v), agent_structured(&v)))
            }
            Route::Poll => self.poll(ctx, env).await,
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
                            "the attempt's surface was confirmed released"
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

    // ---- spawn ---------------------------------------------------------------------------------------------------

    async fn spawn(
        self: &Arc<Self>,
        hub: &Arc<Hub>,
        ctx: &CallCtx,
        env: &ExecutionEnvelope,
    ) -> Result<Value, ProtocolError> {
        let a = &env.args;
        let backend = Arc::clone(
            self.backend_for_spawn(a.get("backend").and_then(Value::as_str).unwrap_or(""))?,
        );
        if !backend.enabled() {
            let why = backend
                .gate_items()
                .into_iter()
                .find(|i| i["ok"] == false)
                .and_then(|i| i["detail"].as_str().map(str::to_owned))
                .unwrap_or_else(|| "it is turned off".to_owned());
            return Err(ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                format!("managed agent backend {} is off: {why}", backend.id()),
            ));
        }
        let m = self.manager_or_err()?;
        let prompt = a.get("prompt").and_then(Value::as_str).unwrap_or("");
        if prompt.trim().is_empty() {
            return Err(invalid("a prompt is required"));
        }
        // Scopes: a subset of what the caller itself may use and the backend allows, never `control`.
        let backend_ceiling = backend.descriptor().scope_ceiling;
        let ceiling: Vec<Category> = [
            Category::Read,
            Category::Write,
            Category::Execute,
            Category::Network,
        ]
        .into_iter()
        .filter(|c| ctx.allows(*c) && backend_ceiling.contains(c))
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
        let (ok, items, _diag, at) = self
            .readiness(backend.id(), false, Some(&env.window_instance_id))
            .await
            .ok_or_else(|| invalid("no such managed agent backend"))?;
        if !ok {
            let why = items
                .iter()
                .find(|i| i["ok"] == false)
                .and_then(|i| i["detail"].as_str())
                .unwrap_or("a prerequisite is missing");
            return Err(ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                format!("managed agent backend {} is not ready: {why}", backend.id()),
            ));
        }
        let mut policy = crate::managed_authority::parse_policy(a)?;
        if let Some(unknown) = policy
            .iter()
            .flat_map(|p| &p.capabilities)
            .find(|alias| !hub.capabilities.knows(alias))
        {
            return Err(invalid(&format!(
                "there is no MCP server {unknown:?} in this workspace to delegate"
            )));
        }
        if let Some(profiles) = a.get("profiles").and_then(Value::as_array) {
            policy.get_or_insert_with(Default::default).profiles = profiles
                .iter()
                .filter_map(|p| p.as_str().map(str::to_owned))
                .collect();
        }
        // The owner's workspace-wide deny list binds every managed agent: a path layer that only denies.
        let owner_deny = self.config().path_deny;
        if !owner_deny.is_empty() {
            let layer = codemcp_path_policy::PolicySpec {
                read: None,
                write: None,
                deny: owner_deny,
                roots: None,
            };
            policy
                .get_or_insert_with(Default::default)
                .path_layers
                .insert(0, layer);
        }
        let fallbacks: Vec<codemcp_agents::managed::BackendInfo> = a
            .get("failover")
            .and_then(Value::as_array)
            .map(|ids| {
                ids.iter()
                    .filter_map(Value::as_str)
                    .filter_map(|id| self.registry.get(id))
                    .filter(|b| b.enabled())
                    .map(|b| b.backend_info(None))
                    .collect()
            })
            .unwrap_or_default();
        let parent_id = a.get("parentId").and_then(Value::as_str).map(str::to_owned);
        if let Some(p) = &parent_id
            && !p.starts_with("magent-")
        {
            return Err(invalid(
                "the parent of a managed agent must be a managed agent",
            ));
        }
        // The readiness check can take seconds, and a credential that ended meanwhile found no agent to cancel. Asked
        // again once the agent exists: from then on whoever ends the credential finds it.
        let delegated = scopes.clone();
        let still_allowed = || {
            hub.authorize(ctx, env.category)?;
            delegated.iter().try_for_each(|c| hub.authorize(ctx, *c))
        };
        still_allowed()?;
        let out = m
            .spawn(SpawnRequest {
                controller: ctx.caller.clone(),
                workspace_identity: env.workspace_identity.clone(),
                generation: i64::try_from(env.activation_generation).unwrap_or(0),
                parent_id,
                parent_session: Self::key(ctx),
                backend: backend.backend_info(Some(at)),
                fallbacks,
                scopes,
                policy,
                options: spawn_options(a)?,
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
        if let Err(e) = still_allowed() {
            if let Ok(c) = m.cancel(&ctx.caller, &out.agent_id) {
                self.execute(c.effects);
            }
            return Err(e);
        }
        let v = m
            .get(&ctx.caller, &out.agent_id)
            .ok_or_else(|| invalid("no such agent"))?;
        let mut st = agent_structured(&v);
        st["created"] = json!(out.created);
        st["_task"] = task_view(&v);
        Ok(reply(
            format!(
                "{} managed agent {} ({}). It works unattended {}. Poll it with agent_poll (agentIds [\"{}\"], together with your other agents). Do not answer the user while any agent is still working.",
                if out.created { "Started" } else { "Found" },
                out.agent_id,
                out.state.as_str(),
                backend.run_summary(),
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
                "this connection carries no MCP session or conversation id, so a managed child cannot be bound",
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
}

/// What an `agent_spawn` asks of the backend beyond its scopes: `model`, `effort`, `workload` and `budget` (turn,
/// tool call, token and wall-clock ceilings). Validated here; a backend that has no use for an option ignores it.
fn spawn_options(a: &Value) -> Result<Option<Value>, ProtocolError> {
    let mut out = serde_json::Map::new();
    for (key, max) in [("model", 128usize), ("effort", 32)] {
        if let Some(v) = a.get(key).filter(|v| !v.is_null()) {
            let s = v
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= max && !s.chars().any(char::is_control))
                .ok_or_else(|| invalid(&format!("{key} must be a short text")))?;
            out.insert(key.to_owned(), json!(s));
        }
    }
    if let Some(v) = a.get("workload").filter(|v| !v.is_null()) {
        let s = v.as_str().unwrap_or("");
        if !["light", "coding", "reasoning", "multimodal"].contains(&s) {
            return Err(invalid(
                "workload must be light, coding, reasoning or multimodal",
            ));
        }
        out.insert("workload".to_owned(), json!(s));
    }
    if let Some(b) = a.get("budget").filter(|v| !v.is_null()) {
        let obj = b
            .as_object()
            .ok_or_else(|| invalid("budget must be an object"))?;
        let mut clean = serde_json::Map::new();
        for (k, v) in obj {
            if !["maxTurns", "maxToolCalls", "maxTokens", "maxWallSeconds"].contains(&k.as_str()) {
                return Err(invalid("unknown budget field"));
            }
            let n = v
                .as_u64()
                .filter(|n| *n >= 1)
                .ok_or_else(|| invalid("budget values must be positive whole numbers"))?;
            clean.insert(k.clone(), json!(n));
        }
        out.insert("budget".to_owned(), Value::Object(clean));
    }
    Ok((!out.is_empty()).then_some(Value::Object(out)))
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
