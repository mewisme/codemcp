//! Connects the MCP dispatcher to the hub: binds every call to the lease that is current when the request is admitted
//! and sends it to exactly that window. Handoffs after this point fail the call; they never redirect it.

use crate::calls::cancelled_before_it_ran;
use crate::capabilities::Route;
use crate::governance::{
    AuditEvent, Decision, RateLimiter, approval_preview, approval_subject, args_digest,
    audit_args_fingerprint, bound_fingerprint, fingerprint, grant_label, needs_approval,
    parse_answer, review, summary,
};
use crate::hub::Hub;
use crate::nested::{LiveEval, is_bridge_refused, parent_gone};
use crate::pending::{Key, Kind, NewTicket, Owner, Ticket, tool_failed};
use crate::tools::WORKSPACE_RESOURCE;
use crate::wait::WAIT_TOOL;
use codemcp_coordinator::State;
use codemcp_mcp::{
    Backend, BoxFuture, CallCtx, PromptOutput, RegisteredTool, RegistryHandle, Surface, TaskOp,
    ToolDef, ToolFailure, ToolOutput, is_dynamic_name,
};
use codemcp_protocol::{ErrorCode, ExecutionEnvelope, ProtocolError};
use codemcp_upstream::CancellationToken;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Instant;

/// Default time a tool call may take end to end.
const CALL_DEADLINE_MS: u64 = 30_000;

/// Backend over the hub.
pub struct HubBackend {
    pub(crate) hub: Arc<Hub>,
    /// What tells the ids of this run from those of an earlier one that had the same process id.
    run: String,
    seq: AtomicU64,
    limiter: RateLimiter,
    /// The server's catalogue: what a call of an eval cell is looked up in and validated against.
    pub(crate) registry: RegistryHandle,
}

impl HubBackend {
    /// Creates the backend.
    pub fn new(hub: Arc<Hub>, registry: RegistryHandle) -> Self {
        Self {
            hub,
            run: format!("{}-{:x}", std::process::id(), now_ms()),
            seq: AtomicU64::new(0),
            limiter: RateLimiter::default(),
            registry,
        }
    }

    fn next(&self, prefix: &str) -> String {
        format!(
            "{prefix}-{}-{}",
            self.run,
            self.seq.fetch_add(1, Ordering::Relaxed) + 1
        )
    }

    /// Whether discovery may show `tool` to the caller as it is now (scopes are checked by the asker). Anything that
    /// cannot be determined hides the tool.
    fn visible(&self, ctx: &CallCtx, tool: &ToolDef) -> bool {
        let Ok(run) = self.hub.subagents.caller(ctx) else {
            return false;
        };
        let profiles = run.as_ref().map_or(&[][..], |r| r.authority.profiles());
        if !self
            .hub
            .capabilities
            .permits(&ctx.caller, &tool.name, profiles)
        {
            return false;
        }
        let Some(run) = run else { return true };
        if tool.is_dynamic() {
            self.hub
                .capabilities
                .alias_of(&tool.name)
                .is_some_and(|alias| {
                    crate::subagent::authority::permits_upstream(
                        &alias,
                        &tool.name,
                        tool.category,
                        &run.authority,
                    )
                    .is_ok()
                })
        } else {
            crate::subagent::authority::permits(&tool.name, tool.category, &run.authority).is_ok()
        }
    }

    /// Refuses a tool the capability profiles in force take away from this caller.
    fn in_profile(
        &self,
        ctx: &CallCtx,
        tool: &str,
        run: Option<&crate::subagent::Run>,
    ) -> Result<(), ProtocolError> {
        // `execute` with `action: "call"` was rewritten into the tool it calls: what arrives under this name runs code.
        self.hub.capabilities.admit(
            &ctx.caller,
            tool,
            run.map_or(&[][..], |r| r.authority.profiles()),
        )
    }

    /// The profiles bound to the subagent run that calls; `None` when the call may not see anything.
    fn bound_profiles(&self, ctx: &CallCtx) -> Option<Vec<String>> {
        let run = self.hub.subagents.caller(ctx).ok()?;
        Some(run.map_or_else(Vec::new, |r| r.authority.profiles().to_vec()))
    }

    /// The skills an agent definition names by exact name must exist in the workspace.
    async fn require_skills(&self, ctx: &CallCtx, args: &Value) -> Result<(), ProtocolError> {
        let definition = args
            .get("agent")
            .and_then(Value::as_str)
            .and_then(|name| self.hub.capabilities.agent_definition(name));
        let mut wanted = definition.and_then(|d| d.skills).unwrap_or_default();
        wanted.retain(|s| !s.ends_with('*'));
        if wanted.is_empty() {
            return Ok(());
        }
        let env = self.bind_named(
            ctx,
            "skill_list",
            codemcp_protocol::Category::Read,
            json!({}),
        )?;
        let listed = self.hub.execute(env).await?;
        let listed = listed
            .pointer("/structuredContent/skills")
            .and_then(Value::as_array);
        match wanted.iter().find(|name| {
            !listed.is_some_and(|l| l.iter().any(|s| s["name"].as_str() == Some(name.as_str())))
        }) {
            Some(missing) => Err(ProtocolError::new(
                ErrorCode::InvalidRequest,
                format!(
                    "the agent definition names a skill this workspace does not have: {missing}"
                ),
            )),
            None => Ok(()),
        }
    }

    /// Builds the envelope from the CURRENT lease. This is the single place where "which workspace" is decided.
    fn bind(
        &self,
        ctx: &CallCtx,
        tool: &ToolDef,
        args: Value,
    ) -> Result<ExecutionEnvelope, ProtocolError> {
        let mut env = self.bind_named(ctx, &tool.name, tool.category, args)?;
        if !tool.is_dynamic() && crate::roots::takes_root(&tool.input_schema) {
            crate::roots::resolve(env.roots.as_ref(), env.category, &mut env.args)?;
        }
        if !tool.is_dynamic() && crate::roots::is_store_tool(&tool.name) {
            crate::roots::check_project(env.roots.as_ref(), &env.args)?;
        }
        Ok(env)
    }

    fn bind_named(
        &self,
        ctx: &CallCtx,
        tool_name: &str,
        category: codemcp_protocol::Category,
        args: Value,
    ) -> Result<ExecutionEnvelope, ProtocolError> {
        let _gate = self.hub.switches.binding();
        let lease = self
            .hub
            .lease()
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "coordination storage error"))?;
        let (State::Active, Some(window), Some(workspace)) =
            (lease.state, lease.window_id, lease.workspace_identity)
        else {
            let msg = match lease.state {
                State::Blocked => "the active workspace is blocked and needs reconciliation",
                State::Transferring => "the active workspace is being handed to another window",
                _ => "no workspace is active",
            };
            return Err(ProtocolError::new(ErrorCode::NotActive, msg));
        };
        if ctx.transport == "oauth"
            && let Err(e) = self.hub.check_oauth_workspace(&ctx.caller, &workspace)
        {
            // The grant stays bound to the workspace it was approved for; the owner may move it to this one.
            if let Some(m) = self.hub.oauth_manager() {
                m.request_rebind(&ctx.caller);
            }
            return Err(e);
        }
        let now = now_ms();
        let mut args = args;
        // Call metadata of native tools; a dynamic tool's parameters of the same name are its own.
        let (idempotency_key, intent) = if is_dynamic_name(tool_name) {
            (None, None)
        } else {
            (
                take_meta(&mut args, "idempotencyKey")?,
                take_meta(&mut args, "intent")?,
            )
        };
        let args_for_deadline = args.clone();
        let roots = self.hub.root_binding(&window);
        Ok(ExecutionEnvelope {
            request_id: sanitize_id(&ctx.request_id, &self.next("req")),
            operation_id: self.next("op"),
            caller_id: sanitize_id(&ctx.caller, "caller"),
            window_instance_id: window,
            workspace_identity: workspace,
            activation_generation: u64::try_from(lease.generation).unwrap_or(0),
            task_id: None,
            tool: tool_name.to_owned(),
            category,
            args,
            deadline_unix_ms: now + deadline_ms(tool_name, &args_for_deadline),
            cancellation_id: None,
            agent_id: None,
            attempt_generation: None,
            execution_workspace_id: None,
            source_revision: None,
            intent,
            idempotency_key,
            parent_operation_id: None,
            path_policy: None,
            context_filter: None,
            roots,
        })
    }

    /// Asks the user, in the window the call is bound to, whether this exact action may run. Any failure to get a
    /// definite "allow" is a denial: no UI, a timeout, a malformed or mismatched answer all fail closed.
    async fn approve(
        &self,
        ctx: &CallCtx,
        env: &ExecutionEnvelope,
        parent: Option<&LiveEval>,
        ticket: Option<&Ticket>,
        route: Option<&Route>,
        stop: &CancellationToken,
    ) -> Result<&'static str, ProtocolError> {
        let answer = self.ask_owner(ctx, env, parent, ticket, route, stop).await;
        // A call a standing grant covers shows no prompt, so there is nothing to count.
        if !matches!(answer, Ok("grant")) {
            self.hub
                .telemetry
                .approval(env.category.as_str(), answer.as_ref().map(|_| ()));
        }
        answer
    }

    async fn ask_owner(
        &self,
        ctx: &CallCtx,
        env: &ExecutionEnvelope,
        parent: Option<&LiveEval>,
        ticket: Option<&Ticket>,
        route: Option<&Route>,
        stop: &CancellationToken,
    ) -> Result<&'static str, ProtocolError> {
        // No session grant is ever offered for a dynamic tool, so none can cover one.
        if route.is_none() && self.hub.grants.covers(env) {
            return Ok("grant");
        }
        let grant_epoch = self.hub.grants.epoch();
        let fp = match route {
            Some(r) => bound_fingerprint(env, &r.identity()),
            None => fingerprint(env),
        };
        let approval_id = self.next("apr");
        // A caller that can wait outside its request gives the person more time; a call made by code never outlives
        // the call that runs the code.
        let mut ttl = match ticket {
            Some(_) => self.hub.cfg.approval_ticket_ttl,
            None => self.hub.cfg.approval_timeout,
        };
        if let (Some(_), Some(p)) = (ticket, parent) {
            ttl = ttl.min(std::time::Duration::from_millis(
                p.deadline_unix_ms.saturating_sub(now_ms()),
            ));
        }
        let asked_ms = now_ms();
        let expires_ms = asked_ms + u64::try_from(ttl.as_millis()).unwrap_or(0);
        let mut lines = match route {
            Some(r) => r.summary(&env.args)?,
            None => summary(&env.tool, &env.args, self.hub.subagents.as_ref()),
        };
        if route.is_none()
            && (crate::tools::TOOLS_TAKING_ROOT.contains(env.tool.as_str())
                || crate::roots::is_store_tool(&env.tool))
            && let Some(root) = crate::roots::label(env)
        {
            lines.insert(0, root);
        }
        if let Some(id) = &env.parent_operation_id {
            // The page shows what the person is deciding: this is a separate decision from the one that let the code
            // run, and the code can never have it made for it.
            lines.insert(
                0,
                match parent.and_then(|p| p.composite.as_ref()) {
                    Some(c) => format!(
                        "A step of {} (operation {id}). Calling it did not allow this action; it needs its own decision.",
                        c.name
                    ),
                    None => format!(
                        "Requested by code running in an execute cell (operation {id}). Allowing that execute call did not allow this action; it needs its own decision."
                    ),
                },
            );
        }
        let payload = json!({
            "approvalId": approval_id,
            "fingerprint": fp,
            "expiresAtUnixMs": expires_ms,
            "tool": env.tool,
            "category": env.category,
            "principal": ctx.caller,
            "transport": ctx.transport,
            "workspaceIdentity": env.workspace_identity,
            "generation": env.activation_generation,
            "operationId": env.operation_id,
            "agentId": env.agent_id,
            "attempt": env.attempt_generation,
            "sourceRevision": env.source_revision,
            "intent": env.intent,
            "summary": lines,
            "parentOperationId": env.parent_operation_id,
            "sessionScope": grant_label(&env.tool, &env.args),
            "subject": approval_subject(&env.tool, &env.args),
            "preview": approval_preview(&env.tool, &env.args),
        });
        // Put the same request in front of the Telegram accounts that may decide approvals, before the pending list
        // shows it, so the watcher's plain notice skips them. The first answer, there or in the window, wins.
        let mut offer = self.hub.telegram_manager().and_then(|m| {
            m.offer_approval(crate::telegram::ApprovalNotice {
                approval_id: approval_id.clone(),
                tool: env.tool.clone(),
                category: env.category.as_str().to_owned(),
                principal: ctx.caller.clone(),
                run: env.agent_id.clone(),
                transport: ctx.transport.clone(),
                summary: lines.clone(),
                preview: approval_preview(&env.tool, &env.args),
                has_subject: approval_subject(&env.tool, &env.args).is_some(),
                session_label: grant_label(&env.tool, &env.args),
                expires_ms: i64::try_from(expires_ms).unwrap_or(0),
                rebind: None,
            })
        });
        let _pending = self.hub.ops.pending(
            &approval_id,
            crate::operations::PendingApproval {
                tool: env.tool.clone(),
                principal: ctx.caller.clone(),
                agent_id: env.agent_id.clone(),
                ingress: ctx.transport.clone(),
                created_ms: asked_ms,
                expires_ms,
            },
        );
        let denied = |m: &str| ProtocolError::new(ErrorCode::ApprovalDenied, m);
        // If this call is abandoned while the prompt is open (the eval call that made it was stopped), the window is told to
        // take the prompt down: an answer to it could not do anything any more.
        let mut withdraw = Withdraw {
            hub: Arc::clone(&self.hub),
            window: env.window_instance_id.clone(),
            approval_id: approval_id.clone(),
            armed: true,
        };
        let window_ask =
            self.hub
                .request_window(&env.window_instance_id, "ui.approve", payload, ttl);
        let _waiting = ticket.map(|t| t.waiting(expires_ms));
        let moved = async {
            match ticket {
                Some(_) if parent.is_none() => {
                    while !self.lease_moved(env) {
                        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                    }
                    workspace_moved()
                }
                // A prompt whose target folders moved is taken down, not left to be answered.
                _ => {
                    while !self.roots_changed(env) {
                        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                    }
                    ProtocolError::new(
                        ErrorCode::WorkspaceChanged,
                        "the workspace folders changed before this call was approved; nothing ran",
                    )
                }
            }
        };
        let given_up = async {
            tokio::select! {
                // A credential that ended stops the call too, and says so.
                () = stop.cancelled() => self
                    .hub
                    .admitted(ctx, env.category, &env.workspace_identity, stop)
                    .err()
                    .unwrap_or_else(cancelled_before_it_ran),
                e = moved => e,
            }
        };
        let _attention = self
            .hub
            .attention
            .watch(&env.window_instance_id, crate::attention::Need::Approval);
        let mut from_telegram = false;
        let asked = match offer.as_mut() {
            Some(o) => {
                tokio::select! {
                    r = window_ask => r,
                    e = given_up => return Err(e),
                    Ok(d) = &mut o.rx => {
                        from_telegram = true;
                        Ok(json!({
                            "approvalId": approval_id,
                            "fingerprint": fp,
                            "decision": match d {
                                Decision::AllowOnce => "allowOnce",
                                Decision::AllowSession => "allowSession",
                                Decision::Deny => "deny",
                            },
                        }))
                    }
                }
            }
            None => tokio::select! {
                r = window_ask => r,
                e = given_up => return Err(e),
            },
        };
        // An answer from Telegram leaves the prompt open in the window: it is taken down when `withdraw` drops.
        withdraw.armed = from_telegram;
        drop(offer);
        let answer = match asked {
            Ok(a) => a,
            Err(e) => {
                // The window takes the prompt down by itself when the workspace moves or time runs out, often before the
                // gateway looks. Nobody decided then, so what the gateway knows says how it ended.
                return Err(match e.code {
                    ErrorCode::UntrustedWorkspace => e,
                    ErrorCode::RemoteDisconnected | ErrorCode::TransportUnavailable => {
                        denied("no approval UI is available in the active window")
                    }
                    ErrorCode::WorkspaceChanged => workspace_moved(),
                    _ if self.lease_moved(env) => workspace_moved(),
                    _ if e.code == ErrorCode::DeadlineExceeded || now_ms() >= expires_ms => {
                        if let (Some(t), None) = (ticket, parent) {
                            t.expired();
                        }
                        denied("the approval prompt timed out")
                    }
                    _ => {
                        let why: String = e
                            .message
                            .chars()
                            .filter(|c| !c.is_control())
                            .take(200)
                            .collect();
                        denied(&format!("nobody was able to decide: {why}"))
                    }
                });
            }
        };
        // The permission mode may have changed while the prompt was open: a mode that now refuses wins over an old
        // "allow"; a mode that now asks or allows never turns an unanswered prompt into an approval.
        let now_mode = self.hub.policy.mode(&env.workspace_identity);
        if now_mode.verdict(env.category) == crate::policy::Verdict::Deny {
            return Err(denied(&format!(
                "denied by the permission mode ({}) that is now in force",
                now_mode.id()
            )));
        }
        match parse_answer(&answer, &approval_id, &fp)? {
            Decision::AllowOnce => Ok("once"),
            Decision::AllowSession if grant_label(&env.tool, &env.args).is_some() => {
                // Decided under the mode that was in force when the prompt opened: after a change this records
                // nothing, and the call (already allowed once by the owner) runs without leaving a standing grant.
                self.hub.grants.grant_at(env, &ctx.transport, grant_epoch);
                Ok("session")
            }
            // A session grant was not on offer for this call (or the answer is forged): it counts as "once" only.
            Decision::AllowSession => Ok("once"),
            Decision::Deny => Err(denied("the user denied this action")),
        }
    }

    /// Whether the folders of the call's window are no longer the ones it was admitted against.
    fn roots_changed(&self, env: &ExecutionEnvelope) -> bool {
        env.roots.as_ref().is_some_and(|bound| {
            self.hub
                .root_binding(&env.window_instance_id)
                .is_none_or(|live| live.topology != bound.topology)
        })
    }

    /// Whether the workspace activation (or folder list) the call is bound to is no longer the active one.
    fn lease_moved(&self, env: &ExecutionEnvelope) -> bool {
        self.roots_changed(env)
            || self.hub.lease().is_ok_and(|l| {
                l.state != State::Active
                    || u64::try_from(l.generation).ok() != Some(env.activation_generation)
            })
    }

    async fn run(
        &self,
        ctx: &CallCtx,
        tool: &ToolDef,
        args: Value,
    ) -> Result<Value, ProtocolError> {
        self.run_with(ctx, tool, args, None, None).await
    }

    /// Whose tickets the caller may see.
    fn ticket_owner(&self, ctx: &CallCtx) -> Result<Owner, ProtocolError> {
        let agent = self.hub.subagents.caller(ctx)?.map(|r| (r.id.clone(), 1));
        Ok(Owner {
            principal: ctx.caller.clone(),
            agent,
        })
    }

    /// Whether the caller can wait for a ticket: it may use `wait`, and the tool list it holds has it. A client
    /// with an older list would not know what to do with a ticket, so its calls wait inside the request.
    fn can_poll(&self, ctx: &CallCtx) -> bool {
        ctx.allows(codemcp_protocol::Category::Read)
            && self.hub.mcp_server().is_ok_and(|m| {
                use codemcp_mcp::McpMode::{Code, Direct};
                self.hub.catalogs.holds(
                    &ctx.caller,
                    [m.catalog_fingerprint(Direct), m.catalog_fingerprint(Code)],
                )
            })
    }

    /// A direct call of an MCP client. A call that may need a person is run by a task of its own: when the person takes
    /// longer than the inline wait, or the client goes away while the prompt is open, the call goes on under its ticket.
    async fn run_direct(
        &self,
        ctx: &CallCtx,
        tool: &ToolDef,
        args: Value,
    ) -> Result<Value, ProtocolError> {
        // A run waits inside its call: a ticket would let the call go on after the run ended.
        if self.hub.subagents.caller(ctx)?.is_some() {
            return self.run(ctx, tool, args).await;
        }
        self.hub.switches.seen(&ctx.caller);
        let polls = self.can_poll(ctx);
        let me = self
            .hub
            .backend()
            .filter(|_| polls && needs_approval(tool.category, &tool.name));
        // The task outlives this request, so it needs its own handle of the definition that was validated; one the
        // catalogue no longer holds runs inline.
        let held = me.as_ref().and_then(|_| self.registry.load().share(tool));
        let result = match (me, held, self.ticket_owner(ctx)) {
            (Some(me), Some(held), Ok(owner)) => {
                self.run_ticketed(me, owner, ctx, held, args).await
            }
            _ => self.run(ctx, tool, args).await,
        };
        match result {
            Err(e)
                if polls && e.code == ErrorCode::WorkspaceChanged && ctx.transport == "oauth" =>
            {
                match self.hub.tickets.open_rebind(&ctx.caller) {
                    Some(t) => Ok(t.pending_answer(ctx.mode)),
                    None => Err(e),
                }
            }
            r => r,
        }
    }

    async fn run_ticketed(
        &self,
        me: Arc<Self>,
        owner: Owner,
        ctx: &CallCtx,
        tool: Arc<RegisteredTool>,
        args: Value,
    ) -> Result<Value, ProtocolError> {
        let tickets = &self.hub.tickets;
        let lease = self.hub.lease().ok();
        // How a retry words its purpose does not make it another call.
        let mut same = args.clone();
        let _ = take_meta(&mut same, "intent");
        let long = detaches_when_long(&tool.name, &args);
        let key = Key {
            route: tool
                .is_dynamic()
                .then(|| self.hub.capabilities.route(&tool).ok())
                .flatten()
                .map(|r| r.identity()),
            args: args_digest(&same),
            workspace: lease.as_ref().and_then(|l| l.workspace_identity.clone()),
            generation: lease.map_or(0, |l| l.generation),
        };
        if let Some(t) = tickets.same_call(&owner, &tool.name, &key, ctx.session.as_deref()) {
            return Ok(t.pending_answer(ctx.mode));
        }
        let ticket = tickets.create(NewTicket {
            owner,
            transport: ctx.transport.clone(),
            kind: Kind::Tool,
            tool: &tool.name,
            key: Some(key),
            session: ctx.session.clone(),
            request_id: ctx.request_id.clone(),
            expires_ms: 0,
        });
        let mut task = {
            let (ctx, ticket) = (ctx.clone(), Arc::clone(&ticket));
            tokio::spawn(async move {
                ticket.finish(me.run_with(&ctx, &tool, args, None, Some(&ticket)).await);
            })
        };
        let mut request = Request {
            hub: Arc::clone(&self.hub),
            ticket: Arc::clone(&ticket),
            task: task.abort_handle(),
            open: true,
        };
        // Some(true): answered because it runs long; Some(false): because a person takes long.
        let overdue = tokio::select! {
            _ = &mut task => None,
            () = ticket.overdue(self.hub.cfg.approval_inline) => Some(false),
            () = ticket.ran_over(self.hub.cfg.run_inline), if long => Some(true),
        };
        if let Some(ran_long) = overdue {
            if tickets.detach(&ticket, false) {
                request.open = false;
                if !ran_long {
                    return Ok(ticket.pending_answer(ctx.mode));
                }
                ticket.mark_long();
                let mut answer = ticket.running_answer(ctx.mode);
                crate::wait::add_tail(&self.hub, ticket.running(), &mut answer).await;
                ticket.answered_long();
                return Ok(answer);
            }
            let _ = task.await;
        }
        request.open = false;
        tickets.remove(&ticket.id);
        ticket.take().unwrap_or_else(|| {
            Err(ProtocolError::new(
                ErrorCode::Internal,
                "the call ended unexpectedly",
            ))
        })
    }

    /// History and audit of a call refused before it reached [`Self::run_with`]; nothing of its arguments is kept. It
    /// takes a turn of the rate limiter first, so that a flood of refusals is answered `RateLimited` and not recorded.
    fn record_refusal(
        &self,
        ctx: &CallCtx,
        tool: &ToolDef,
        parent: Option<&str>,
        refusal: &ProtocolError,
    ) -> Result<(), ProtocolError> {
        self.limiter.check(&ctx.caller, tool.category)?;
        let telemetry_name: &str = if tool.is_dynamic() { "mcp" } else { &tool.name };
        let span: Span = self.hub.trace.store.as_ref().map(|t| {
            let id = t.begin(
                codemcp_trace::BeginInfo {
                    tool: tool.name.to_string(),
                    category: tool.category.as_str().to_owned(),
                    principal: ctx.caller.clone(),
                    ingress: ctx.transport.clone(),
                    parent_operation_id: parent.map(str::to_owned),
                    summary: tool.name.to_string(),
                    trace_id: parent.map(|p| format!("tr-{p}")),
                    ..codemcp_trace::BeginInfo::default()
                },
                &json!({}),
            );
            (Arc::clone(t), id)
        });
        Record {
            hub: &self.hub,
            tool,
            telemetry_name,
            principal: &ctx.caller,
            started: Instant::now(),
            span,
            sensitive: false,
            args_fingerprint: String::new(),
            parent: parent.map(str::to_owned),
            approval: "none",
            operation: String::new(),
            generation: 0,
            mode: "",
            agent: None,
            done: false,
        }
        .finish(&Err(ProtocolError::new(
            refusal.code,
            refusal.message.clone(),
        )));
        Ok(())
    }

    /// The one pipeline every tool call goes through. `parent` is the running `execute` whose code makes the call (the
    /// capability bridge) or the composite call that makes a step: the call is then bound to the parent's window,
    /// workspace and generation, bounded by its deadline and recorded as its child. Everything else is identical to a
    /// direct call.
    pub(crate) async fn run_with(
        &self,
        ctx: &CallCtx,
        tool: &ToolDef,
        args: Value,
        parent: Option<&Arc<LiveEval>>,
        ticket: Option<&Arc<Ticket>>,
    ) -> Result<Value, ProtocolError> {
        let started = Instant::now();
        let parent_id = parent.map(|p| p.operation_id.clone());
        let fp = audit_args_fingerprint(&args);
        // What ends the call besides its deadline: see `crate::calls`.
        let caller_run = self.hub.subagents.caller(ctx).ok().flatten();
        let stop = match (parent, &caller_run, ticket) {
            (Some(p), _, _) => p.stop.child_token(),
            (None, Some(r), _) => r.cancel.child_token(),
            (None, None, Some(t)) => t.cancel.child_token(),
            (None, None, None) => CancellationToken::new(),
        };
        let open_call = self
            .hub
            .calls
            .open(ctx, caller_run.as_ref().map(|r| r.id.as_str()), &stop);
        // What `wait` returns for an approval is the result of another call: that call's record has (or withholds) it.
        let sensitive = withholds(&tool.name, &args)
            || (tool.is_dynamic() && self.hub.capabilities.sensitive(&tool.name));
        // Looked up before any gate, so that a call refused by one is still traced as what it was bound to.
        let bound = tool.is_dynamic().then(|| self.hub.capabilities.route(tool));
        // Code that gave up on its call, and a composite nobody waits for, leave nothing running. The request of a direct
        // call may go away and the call goes on.
        let _given_up = (parent.is_some()
            || (ticket.is_none()
                && matches!(&bound, Some(Ok(r)) if matches!(**r, Route::Composite(_)))))
        .then(|| stop.clone().drop_guard());
        // Dynamic names carry the user's server and tool names, which stay on this machine.
        let telemetry_name: &str = if tool.is_dynamic() { "mcp" } else { &tool.name };
        // The trace sees the call as it arrives, before any gate: a call refused later still has its record.
        let span: Span = self.hub.trace.store.as_ref().map(|t| {
            let id = t.begin(
                codemcp_trace::BeginInfo {
                    tool: tool.name.to_string(),
                    category: tool.category.as_str().to_owned(),
                    principal: ctx.caller.clone(),
                    ingress: ctx.transport.clone(),
                    parent_operation_id: parent_id.clone(),
                    summary: crate::operations::safe_summary(&tool.name, &args),
                    trace_id: parent_id.as_ref().map(|p| format!("tr-{p}")),
                    sensitive,
                    ..codemcp_trace::BeginInfo::default()
                },
                &args,
            );
            (Arc::clone(t), id)
        });
        if let (Some((t, id)), Some(Ok(route))) = (&span, &bound) {
            t.mark(
                id,
                codemcp_trace::Mark {
                    event: "call.capability",
                    detail: json!({"capability": route.capability()}),
                    ..codemcp_trace::Mark::default()
                },
            );
        }
        let mut record = Record {
            hub: &self.hub,
            tool,
            telemetry_name,
            principal: &ctx.caller,
            started,
            span: span.clone(),
            sensitive,
            args_fingerprint: fp.clone(),
            parent: parent_id.clone(),
            approval: "none",
            operation: String::new(),
            generation: 0,
            mode: "",
            agent: None,
            done: false,
        };
        let mut plan_gate: Option<crate::plan_mode::Admit> = None;
        let result = async {
            // A token revoked, expired or cut back since the request was admitted stops it here.
            self.hub.authorize(ctx, tool.category)?;
            self.limiter.check(&ctx.caller, tool.category)?;
            if tool.category.is_effectful()
                && !crate::governance::is_own_stop(&tool.name)
                && let Some(e) = self.hub.ops.refusal()
            {
                return Err(e);
            }
            // What is chosen by name below applies to native tools only. A dynamic tool is bound to the route it was
            // published with and goes through every gate here like any other call; without one it is refused.
            let upstream = bound.transpose()?;
            let mut args = args;
            let run = self.hub.subagents.caller(ctx)?;
            record.agent = run.as_ref().map(|r| (r.id.clone(), 1));
            self.in_profile(ctx, &tool.name, run.as_deref())?;
            // Skills are asked of the window only for a caller that may go on, so note the named ones before the
            // definition is applied.
            let start_definition = (tool.name == "subagent_start")
                .then(|| args.clone())
                .filter(|a| a.get("agent").is_some());
            if tool.name == "subagent_start" && run.is_none() {
                crate::subagent::definition::apply_definition(
                    &self.hub.capabilities,
                    &ctx.caller,
                    &mut args,
                )?;
                if let Some(run) = self.hub.subagents.repeated(ctx, &args)? {
                    return Ok(run);
                }
                self.hub
                    .subagents
                    .check_start(ctx, &args, |a| self.hub.capabilities.knows(a))?;
                self.hub.subagents.pin(&mut args)?;
            }
            // What the window answers about skills and rules is narrowed to this caller's own profiles.
            let context = matches!(
                &*tool.name,
                "skill_list" | "skill_read" | "project_context" | "resource_read"
            )
            .then(|| {
                self.hub
                    .capabilities
                    .context_filter(
                        &ctx.caller,
                        run.as_ref().map_or(&[][..], |r| r.authority.profiles()),
                    )
            })
            .flatten();
            if let Some(filter) = &context {
                crate::capabilities::admit_read(filter, &tool.name, &args)?;
            }
            if let Some(r) = &run {
                match upstream.as_deref().and_then(Route::alias) {
                    Some(alias) => crate::subagent::authority::permits_upstream(
                        alias,
                        &tool.name,
                        tool.category,
                        &r.authority,
                    )?,
                    None => crate::subagent::authority::authorize(
                        &tool.name,
                        tool.category,
                        &args,
                        &r.authority,
                    )?,
                }
            }
            if let Some(start) = &start_definition {
                self.require_skills(ctx, start).await?;
            }
            // What is waited for is the gateway's own: it must work while the workspace is the thing decided on.
            if tool.name == WAIT_TOOL {
                return tokio::select! {
                    r = crate::wait::run(&self.hub, ctx, &args) => r,
                    () = stop.cancelled() => Err(ProtocolError::new(
                        ErrorCode::Cancelled,
                        "the wait was cancelled",
                    )),
                };
            }
            // Stopping a call of one's own that runs on is the gateway's own too: the ticket stops it, whatever the
            // workspace does meanwhile.
            if tool.name == "process_cancel"
                && let Some(id) = args.get("callId").and_then(Value::as_str)
            {
                if args.get("processId").is_some() {
                    return Err(ProtocolError::new(
                        ErrorCode::InvalidRequest,
                        "give `processId` or `callId`, not both",
                    ));
                }
                let owner = self.ticket_owner(ctx)?;
                return self.hub.tickets.stop(&owner, id, ctx.mode).await;
            }
            // The tool catalogue is the gateway's own data: it needs no workspace and goes through no host.
            if tool.name == "resource_read"
                && let Some(local) = crate::resources::read_local(
                    ctx,
                    &args,
                    &self.registry.load(),
                    &|t| self.visible(ctx, t),
                )
            {
                return local;
            }
            // A call that is answered while it runs may live longer than one the client has to sit through.
            if ticket.is_some()
                && parent.is_none()
                && detaches_when_long(&tool.name, &args)
                && let Some(o) = args.as_object_mut()
            {
                o.entry("timeoutMs").or_insert(json!(LONG_TIMEOUT_MS));
            }
            let mut env = self.bind(ctx, tool, args)?;
            env.context_filter = context;
            // A used key can never run: refused before anybody is asked about it.
            if let Some(key) = &env.idempotency_key {
                self.hub.check_idempotency_key(&env.caller_id, key)?;
            }
            if let Some(r) = &upstream {
                if !r.bound_to(&env.workspace_identity, env.activation_generation) {
                    return Err(ProtocolError::new(
                        ErrorCode::WorkspaceChanged,
                        "the workspace changed after this tool was listed",
                    ));
                }
                env.deadline_unix_ms = now_ms() + r.timeout_ms();
            }
            if let Some(r) = &run {
                let a = &r.authority;
                if env.workspace_identity != a.workspace_identity
                    || a.generation != env.activation_generation
                {
                    return Err(ProtocolError::new(
                        ErrorCode::WorkspaceChanged,
                        "the workspace changed after this subagent was started; its authority ended",
                    ));
                }
                env.agent_id = Some(a.run_id.clone());
                env.attempt_generation = Some(1);
                // The run's path constraints travel with the call; the host enforces them at the file boundary.
                env.path_policy = a
                    .policy
                    .as_ref()
                    .filter(|p| p.has_paths())
                    .map(|p| codemcp_protocol::PathPolicy {
                        layers: p.path_layers.clone(),
                    });
            }
            if parent.is_none()
                && tool.category.is_effectful()
                && !crate::governance::is_own_stop(&tool.name)
                && let Some(w) =
                    self.hub
                        .switches
                        .owed(&ctx.caller, env.activation_generation, true)
            {
                return Err(ProtocolError::new(
                    ErrorCode::WorkspaceChanged,
                    crate::switch::notice_text(&w, true),
                ));
            }
            if let Some(p) = parent {
                if env.window_instance_id != p.window
                    || env.workspace_identity != p.workspace
                    || env.activation_generation != p.generation
                {
                    return Err(ProtocolError::new(
                        ErrorCode::WorkspaceChanged,
                        "the workspace changed after the execute call that made this request started",
                    ));
                }
                if p.is_ended() {
                    return Err(parent_gone());
                }
                env.parent_operation_id = Some(p.operation_id.clone());
                env.deadline_unix_ms = env.deadline_unix_ms.min(p.deadline_unix_ms);
            }
            // Plan mode belongs to one main session: the gate runs once, here, so a call admitted before the session
            // entered plan mode keeps its authority and a call admitted afterwards (an eval cell's included) obeys it.
            // A subagent run keeps no plan state: what it may call was decided when it was started.
            if run.is_none() {
                plan_gate = Some(self.hub.plan_sessions.admit(
                    ctx,
                    &env.workspace_identity,
                    &tool.name,
                    tool.category,
                    &env.args,
                )?);
            }
            // The review of a submitted plan can end the plan mode of the session that submitted it. The handle is set
            // here (after schema validation), never taken from the caller.
            if tool.name == "plan_submit"
                && let Some(h) = self.hub.plan_sessions.handle(ctx, &env.workspace_identity)
                && let Some(o) = env.args.as_object_mut()
            {
                o.insert("sessionHandle".to_owned(), json!(h));
            }
            record.operation.clone_from(&env.operation_id);
            record.generation = env.activation_generation;
            if let Some((t, id)) = &span {
                t.mark(
                    id,
                    codemcp_trace::Mark {
                        event: "call.bound",
                        operation_id: Some(env.operation_id.clone()),
                        workspace: Some(env.workspace_identity.clone()),
                        generation: Some(env.activation_generation),
                        agent_id: record.agent.as_ref().map(|a| a.0.clone()),
                        attempt: record.agent.as_ref().and_then(|a| u64::try_from(a.1).ok()),
                        trace_id: parent.is_none().then(|| format!("tr-{}", env.operation_id)),
                        detail: json!({}),
                        ..codemcp_trace::Mark::default()
                    },
                );
            }
            if matches!(upstream.as_deref(), Some(Route::Composite(_))) {
                // A composite does nothing itself: every call it makes is asked about on its own. Only a mode that
                // refuses its most restricted target refuses it as a whole.
                let mode = self.hub.policy.mode(&env.workspace_identity);
                record.mode = mode.id();
                if mode.verdict(tool.category) == crate::policy::Verdict::Deny {
                    record.approval = "denied";
                    return Err(ProtocolError::new(
                        ErrorCode::ApprovalDenied,
                        format!("denied by the permission mode ({})", mode.id()),
                    ));
                }
                record.approval = "steps";
            } else if needs_approval(tool.category, &tool.name) {
                match &upstream {
                    // Refused here, before anything is asked, when it cannot be shown completely.
                    Some(r) => drop(r.summary(&env.args)?),
                    None => review(&tool.name, &env.args, self.hub.subagents.as_ref())
                        .map_err(|m| ProtocolError::new(ErrorCode::InvalidRequest, m))?,
                }
                let mode = self.hub.policy.mode(&env.workspace_identity);
                record.mode = mode.id();
                record.approval = "denied";
                record.approval = match mode.verdict(tool.category) {
                    crate::policy::Verdict::Deny => {
                        return Err(ProtocolError::new(
                            ErrorCode::ApprovalDenied,
                            format!("denied by the permission mode ({})", mode.id()),
                        ));
                    }
                    // Skips the prompt only: review, admission, generation and audit all still apply.
                    crate::policy::Verdict::Auto => "auto",
                    crate::policy::Verdict::Ask | crate::policy::Verdict::Allow => {
                        if let Some((t, id)) = &span {
                            t.mark(
                                id,
                                codemcp_trace::Mark {
                                    event: "approval.requested",
                                    status: Some("awaiting_approval".into()),
                                    mode: Some(mode.id().to_owned()),
                                    detail: json!({}),
                                    ..codemcp_trace::Mark::default()
                                },
                            );
                        }
                        self.approve(
                            ctx,
                            &env,
                            parent.map(Arc::as_ref),
                            ticket.map(Arc::as_ref),
                            upstream.as_deref(),
                            &stop,
                        )
                        .await?
                    }
                };
                // The wait for the user must not eat the call's own time budget.
                env.deadline_unix_ms = now_ms()
                    + upstream
                        .as_ref()
                        .map_or_else(|| deadline_ms(&tool.name, &env.args), |r| r.timeout_ms());
                if let Some(p) = parent {
                    // ...but a call of an eval cell never outlives the eval call, and a decision made after the eval ended
                    // is not carried out.
                    if p.is_ended() {
                        return Err(parent_gone());
                    }
                    env.deadline_unix_ms = env.deadline_unix_ms.min(p.deadline_unix_ms);
                }
            }
            // Folders reordered or replaced while the call waited: it was shown for another mapping.
            if self.roots_changed(&env) {
                return Err(ProtocolError::new(
                    ErrorCode::WorkspaceChanged,
                    "the workspace folders changed before this call was dispatched; nothing ran",
                ));
            }
            // The wait for approval is an await: a deactivation may have started meanwhile, and a call approved before
            // it must not slip in after its fence went up. Nor may one that waited into the end of the gateway.
            if tool.category.is_effectful()
                && !crate::governance::is_own_stop(&tool.name)
                && let Some(e) = self.hub.ops.refusal()
            {
                return Err(e);
            }
            // The same for the credential and the connection of the caller, and for what the call belongs to.
            self.hub
                .admitted(ctx, tool.category, &env.workspace_identity, &stop)?;
            // Nor a profile chosen while it waited.
            self.in_profile(ctx, &tool.name, run.as_deref())?;
            // Nor the binding it was given for: trust, definition, connection and credential are still the ones shown.
            if let Some(r) = &upstream {
                self.hub.capabilities.ensure_current(&tool.name, r)?;
            }
            if let Some(c) = parent.and_then(|p| p.composite.as_ref()) {
                self.hub.capabilities.ensure_current(&c.name, &c.route)?;
            }
            // Nor the run that made it.
            if let Some(r) = &run {
                self.hub.subagents.call_dispatched(r, tool.category)?;
            }
            // From here the call is dispatched. It is finished and audited by a task of its own, so a caller that
            // disconnects (or a tunnel deadline that drops this future) can neither leave the operation open in the
            // coordinator nor skip the audit record.
            record.done = true;
            if let (Some(t), None) = (ticket, parent) {
                t.dispatched(&env);
            }
            if let Some((t, id)) = &span {
                t.mark(
                    id,
                    codemcp_trace::Mark {
                        event: "call.dispatched",
                        status: Some("dispatched".into()),
                        approval: Some(record.approval.to_owned()),
                        mode: (!record.mode.is_empty()).then(|| record.mode.to_owned()),
                        detail: json!({}),
                        ..codemcp_trace::Mark::default()
                    },
                );
            }
            let span_task = span.clone();
            let hub = Arc::clone(&self.hub);
            let browser = tool.name.starts_with("browser_");
            let plan_enter = tool.name == "plan_mode_enter";
            let subagent = upstream.is_none() && tool.name.starts_with("subagent_");
            let ctx_task = ctx.clone();
            let started_by = parent.cloned();
            let agent_audit = record.agent.clone();
            // A running `execute` is what the calls of its cells are bound to; the registration ends with the call, whatever
            // the way out.
            let live = (tool.name == "execute" && parent.is_none())
                .then(|| self.hub.nested.begin(&env, ctx, ticket.cloned(), &stop));
            let parent_audit = parent_id.clone();
            let withheld = Arc::new(AtomicBool::new(false));
            let composite = match &upstream {
                Some(r) if matches!(**r, Route::Composite(_)) => {
                    let link = crate::capabilities::Link {
                        ticket: ticket.cloned(),
                        withheld: Arc::clone(&withheld),
                    };
                    Some((
                        self.hub.backend().ok_or_else(|| {
                            ProtocolError::new(ErrorCode::Internal, "the gateway is shutting down")
                        })?,
                        ctx.clone(),
                        link,
                    ))
                }
                _ => None,
            };
            if let Some(p) = parent {
                p.note_dispatched(&env.operation_id);
            }
            let reported = if upstream.is_some() {
                "mcp".into()
            } else {
                tool.name.clone()
            };
            let (name, category, principal, op, generation, approval, policy_mode, fp) = (
                tool.name.clone(),
                tool.category.as_str(),
                ctx.caller.clone(),
                record.operation.clone(),
                record.generation,
                record.approval,
                record.mode,
                fp.clone(),
            );
            let (running, bound_to) = (Arc::clone(&self.hub), env.clone());
            let effectful = tool.category.is_effectful();
            // Read by the journal at admission; noted only now, so that a refused call leaves nothing behind.
            self.hub.ops.annotate(
                &env.operation_id,
                &ctx.transport,
                &crate::operations::safe_summary(&tool.name, &env.args),
            );
            let task = tokio::spawn(async move {
                let (live, _open_call) = (live, open_call);
                // Whether an effectful call reached the window: a later "workspace changed" does not mean nothing ran.
                let mut reached = false;
                let work = async { if let Some(route) = upstream {
                    let refused = Arc::clone(&hub);
                    hub.execute_upstream(env, move |env, cancel| async move {
                        match (&*route, composite) {
                            (Route::Upstream(u), _) => {
                                let r = u.call(env.args, env.category, cancel).await;
                                if let Err(failure) = &r {
                                    refused
                                        .capabilities
                                        .call_failed(&refused, u, failure.doubt)
                                        .await;
                                }
                                r
                            }
                            (Route::Composite(_), Some((backend, ctx, link))) => {
                                crate::capabilities::run(backend, ctx, env, route, link, cancel)
                                    .await
                            }
                            (Route::Composite(_), None) => unreachable!("set for every composite"),
                        }
                    })
                    .await
                } else if plan_enter {
                    let (hub2, ctx2) = (Arc::clone(&hub), ctx_task.clone());
                    hub.execute_local(env, move |env| async move {
                        let value = hub2.plan_sessions.enter(&ctx2, &env.workspace_identity)?;
                        Ok(json!({
                            "content": [{"type": "text", "text": "Plan mode is on for this session. Reads, work plan tools and read-only subagents work; everything that writes, deletes, executes or uses the network is refused until the owner ends plan mode."}],
                            "structuredContent": value,
                        }))
                    })
                    .await
                } else if browser {
                    let runner = Arc::clone(&hub);
                    hub.execute_local(env, move |env| async move {
                        crate::browser_tools::exec(&runner, &env).await
                    })
                    .await
                } else if subagent {
                    let (service, ctx2) = (Arc::clone(&hub.subagents), ctx_task.clone());
                    let r = hub
                        .execute_local(env, move |env| async move {
                            service.dispatch(&ctx2, &env).await
                        })
                        .await;
                    // Noted here and not where the cell gets its answer: a cell that stopped waiting still started it.
                    if let (Some(p), Ok(v), "subagent_start") = (&started_by, &r, &*name)
                        && let Some(id) = v["structuredContent"]["runId"].as_str()
                    {
                        p.note_agent(id);
                        if p.is_ended() {
                            hub.subagents.cancel_runs(&ctx_task, &[id.to_owned()]);
                        }
                    }
                    r
                } else {
                    let (sent, r) = hub.execute_sent(env).await;
                    reached = sent && effectful;
                    r
                } };
                let r = running.until_ended(&bound_to, &stop, work).await;
                // The runs the code of an `execute` call started end with it.
                if let Some(g) = live {
                    hub.subagents.cancel_runs(&ctx_task, &g.end());
                }
                let sensitive = sensitive || withheld.load(Ordering::Relaxed);
                trace_finish(&span_task, &name, started, sensitive, reached, &r);
                hub.telemetry.operation(&reported, category, operation_result(&name, &r), started.elapsed());
                let outcome = match &r {
                    Ok(v) if tool_failed(&name, v) => TOOL_ERROR.to_owned(),
                    Ok(_) => "ok".to_owned(),
                    Err(e) => e.code.to_string(),
                };
                hub.audit.record(AuditEvent {
                    seq: 0,
                    at_unix_ms: now_ms(),
                    tool: name.into_owned(),
                    category,
                    principal,
                    operation_id: op,
                    generation,
                    approval,
                    mode: policy_mode,
                    outcome,
                    duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                    args_fingerprint: fp,
                    agent_id: agent_audit.as_ref().map(|a| a.0.clone()),
                    attempt: agent_audit.as_ref().and_then(|a| u64::try_from(a.1).ok()),
                    parent_operation_id: parent_audit,
                });
                r
            });
            task.await.unwrap_or_else(|_| {
                Err(ProtocolError::new(
                    ErrorCode::Internal,
                    "the call ended unexpectedly",
                ))
            })
        }
        .await;
        let mut result = result;
        // The result of a dynamic tool is the upstream's: nothing of the gateway is written into it.
        if parent.is_none()
            && record.generation != 0
            && !tool.is_dynamic()
            && let Ok(v) = &mut result
            && let Some(w) = self
                .hub
                .switches
                .owed(&ctx.caller, record.generation, false)
        {
            crate::switch::annotate(v, &w);
        }
        if !tool.is_dynamic()
            && let (Ok(v), Some(g)) = (&mut result, &plan_gate)
            && let Some(notice) = self.hub.plan_sessions.take_notice(g)
            && let Some(sc) = v
                .get_mut("structuredContent")
                .and_then(Value::as_object_mut)
        {
            sc.insert("planMode".to_owned(), json!(notice.state()));
            sc.insert("planModeNotice".to_owned(), json!(notice.text()));
        }
        record.finish(&result);
        result
    }
}

/// What is recorded about a call that was not dispatched, once: when it is refused or answered by the gateway itself, or
/// when it is dropped while it still waits for something. So no call stays open in the history.
struct Record<'a> {
    hub: &'a Hub,
    tool: &'a ToolDef,
    telemetry_name: &'a str,
    principal: &'a str,
    started: Instant,
    span: Span,
    sensitive: bool,
    args_fingerprint: String,
    parent: Option<String>,
    approval: &'static str,
    operation: String,
    generation: u64,
    mode: &'static str,
    agent: Option<(String, i64)>,
    /// Recorded, or dispatched: the task that runs the call records it then.
    done: bool,
}

impl Record<'_> {
    fn finish(&mut self, result: &Result<Value, ProtocolError>) {
        if std::mem::replace(&mut self.done, true) {
            return;
        }
        trace_finish(
            &self.span,
            &self.tool.name,
            self.started,
            self.sensitive,
            false,
            result,
        );
        self.hub.telemetry.operation(
            self.telemetry_name,
            self.tool.category.as_str(),
            operation_result(&self.tool.name, result),
            self.started.elapsed(),
        );
        self.hub.audit.record(AuditEvent {
            seq: 0,
            at_unix_ms: now_ms(),
            tool: self.tool.name.to_string(),
            category: self.tool.category.as_str(),
            principal: self.principal.to_owned(),
            operation_id: std::mem::take(&mut self.operation),
            generation: self.generation,
            approval: self.approval,
            mode: self.mode,
            outcome: match result {
                Ok(v) if tool_failed(&self.tool.name, v) => TOOL_ERROR.to_owned(),
                Ok(_) => "ok".to_owned(),
                Err(e) => e.code.to_string(),
            },
            duration_ms: u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX),
            args_fingerprint: std::mem::take(&mut self.args_fingerprint),
            agent_id: self.agent.as_ref().map(|a| a.0.clone()),
            attempt: self.agent.as_ref().and_then(|a| u64::try_from(a.1).ok()),
            parent_operation_id: self.parent.take(),
        });
    }
}

impl Drop for Record<'_> {
    fn drop(&mut self) {
        if !self.done {
            self.finish(&Err(cancelled_before_it_ran()));
        }
    }
}

fn workspace_moved() -> ProtocolError {
    ProtocolError::new(
        ErrorCode::WorkspaceChanged,
        "the active workspace changed before this call was approved; nothing ran",
    )
}

/// Whether nothing of a call's content may be stored.
pub(crate) fn withholds(tool: &str, args: &Value) -> bool {
    (tool == WAIT_TOOL && crate::wait::withholds(args))
        || (tool == "process_cancel" && args.get("callId").is_some())
        || codemcp_trace::redact::touches_sensitive_path(args)
        || crate::browser_tools::carries_secrets(tool)
}

type Span = Option<(Arc<codemcp_trace::TraceStore>, String)>;

/// The id of the long-lived resource a call started, when it started one. The call ends when it has answered; the process,
/// test run or session goes on under its own lifetime (see Operations), so it is a link, not a part of the call.
fn started_resource(tool: &str, result: &Value) -> Option<String> {
    let key = match tool {
        "process_start" => "processId",
        "test_run" => "runId",
        "debug_launch" | "browser_open" => "sessionId",
        _ => return None,
    };
    let s = result.get("structuredContent")?;
    // A test run that finished inside the call (wait=true) is not a running resource.
    if tool == "test_run"
        && s.get("state")
            .and_then(Value::as_str)
            .is_some_and(|st| st != "running")
    {
        return None;
    }
    s.get(key)?
        .as_str()
        .filter(|v| v.len() <= 80)
        .map(str::to_owned)
}

/// The outcome of a call that returned a result in which a dynamic tool reports its own failure.
const TOOL_ERROR: &str = "ToolError";

/// How telemetry counts a call.
fn operation_result(tool: &str, r: &Result<Value, ProtocolError>) -> Result<(), ErrorCode> {
    match r {
        Ok(v) if tool_failed(tool, v) => Err(ErrorCode::Internal),
        Ok(_) => Ok(()),
        Err(e) => Err(e.code),
    }
}

/// Closes the trace of a call with the result exactly as the gateway returns it to the MCP layer.
fn trace_finish(
    span: &Span,
    tool: &str,
    started: Instant,
    sensitive: bool,
    reached: bool,
    r: &Result<Value, ProtocolError>,
) {
    let Some((t, id)) = span else { return };
    let (status, outcome) = match r {
        Ok(v) if tool_failed(tool, v) => ("failed", TOOL_ERROR.to_owned()),
        Ok(_) => ("completed", "ok".to_owned()),
        Err(e) => (
            match e.code {
                ErrorCode::WorkspaceChanged if reached => "unknown",
                ErrorCode::ApprovalDenied
                | ErrorCode::RateLimited
                | ErrorCode::UntrustedWorkspace
                | ErrorCode::NotActive
                | ErrorCode::WorkspaceChanged => "denied",
                ErrorCode::Cancelled => "cancelled",
                // The work may or may not have happened: never reported as a plain failure.
                ErrorCode::RemoteDisconnected | ErrorCode::DeadlineExceeded => "unknown",
                // An upstream server says this only of a call it never sent.
                ErrorCode::TransportUnavailable if !tool.starts_with("mcp__") => "unknown",
                _ => "failed",
            },
            e.code.to_string(),
        ),
    };
    let info = codemcp_trace::FinishInfo {
        status: status.to_owned(),
        outcome,
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        sensitive,
        resource_id: r.as_ref().ok().and_then(|v| started_resource(tool, v)),
    };
    match r {
        Ok(v) => t.finish(id, info, Ok(v)),
        Err(e) => {
            let code = e.code.to_string();
            t.finish(id, info, Err((&code, &e.message)));
        }
    }
}

/// Takes a prompt down when the request that opened it was dropped before the person answered.
struct Withdraw {
    hub: Arc<Hub>,
    window: String,
    approval_id: String,
    armed: bool,
}

impl Drop for Withdraw {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (hub, window, id) = (
            Arc::clone(&self.hub),
            self.window.clone(),
            self.approval_id.clone(),
        );
        rt.spawn(async move {
            let _ = hub
                .request_window(
                    &window,
                    "ui.approve.withdraw",
                    json!({"approvalId": id}),
                    std::time::Duration::from_secs(5),
                )
                .await;
        });
    }
}

/// The request of a ticketed call. When it is dropped before it was answered, a call that is (or was) in front of a
/// person or runs goes on under its ticket, where a retry finds it; a call that did neither ends.
struct Request {
    hub: Arc<Hub>,
    ticket: Arc<Ticket>,
    task: tokio::task::AbortHandle,
    open: bool,
}

impl Drop for Request {
    fn drop(&mut self) {
        if !self.open {
            return;
        }
        if self.ticket.outlives_request() {
            self.hub.tickets.detach(&self.ticket, true);
        } else {
            self.task.abort();
            self.hub.tickets.remove(&self.ticket.id);
        }
    }
}

/// Identifier the host picks for a request of a cell: bounded and made of the characters ids are made of.
fn valid_request_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
}

impl HubBackend {
    /// The running eval a request of a window names, checked against the lease as it is now. A parent that is unknown,
    /// another window's or finished is "not running"; a lease that moved is a changed workspace. While a handoff waits
    /// for the eval the lease has not moved; a new call it makes is refused where every call is bound to the lease.
    fn nested_parent(&self, window: &str, p: &Value) -> Result<Arc<LiveEval>, ProtocolError> {
        let id = p
            .get("parentOperationId")
            .and_then(Value::as_str)
            .filter(|s| valid_request_id(s))
            .ok_or_else(|| {
                ProtocolError::new(ErrorCode::InvalidRequest, "parentOperationId is required")
            })?;
        let parent = self.hub.nested.find(id, window)?;
        let lease = self
            .hub
            .lease()
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "coordination storage error"))?;
        let current = lease.state.is_held()
            && lease.window_id.as_deref() == Some(window)
            && lease.workspace_identity.as_deref() == Some(parent.workspace.as_str())
            && u64::try_from(lease.generation).ok() == Some(parent.generation);
        if !current {
            return Err(ProtocolError::new(
                ErrorCode::WorkspaceChanged,
                "the workspace changed after the execute call that made this request started",
            ));
        }
        Ok(parent)
    }

    /// `eval.toolCall`: one tool call made by the code of a running `execute` cell of `window`.
    ///
    /// The cell cannot choose who it is: the principal, subagent identity, workspace, generation and window are the
    /// running eval's own. The call is then decided exactly like a direct one; an approval or session grant of the eval
    /// call itself covers nothing here.
    pub async fn nested_call(&self, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let bad = |m: &str| ProtocolError::new(ErrorCode::InvalidRequest, m);
        let parent = self.nested_parent(window, p)?;
        let request_id = p
            .get("requestId")
            .and_then(Value::as_str)
            .filter(|s| valid_request_id(s))
            .ok_or_else(|| bad("requestId is required"))?;
        let name = p
            .get("tool")
            .and_then(Value::as_str)
            .ok_or_else(|| bad("tool is required"))?;
        let mut args = p.get("args").cloned().unwrap_or_else(|| json!({}));
        if !args.is_object() {
            return Err(bad("args must be an object"));
        }
        if is_bridge_refused(name) {
            return Err(bad(
                "execute and the execute session tools cannot be called from code running in execute",
            ));
        }
        let registry = self.registry.load();
        let tool = registry.tool(name).ok_or_else(|| bad("unknown tool"))?;
        if !parent.ctx.allows(tool.category) {
            let refusal = ProtocolError::new(
                ErrorCode::ApprovalDenied,
                format!(
                    "this credential may not use {} tools",
                    tool.category.as_str()
                ),
            );
            self.record_refusal(&parent.ctx, tool, Some(&parent.operation_id), &refusal)?;
            return Err(refusal);
        }
        // A call of a cell means the folder its `execute` runs in, unless it names another one.
        if !tool.is_dynamic()
            && crate::roots::takes_root(&tool.input_schema)
            && let Some((root_id, topology)) = &parent.root
            && let Some(o) = args.as_object_mut()
            && !o.contains_key("rootId")
        {
            if o.contains_key("root") {
                o.entry("rootTopology").or_insert_with(|| json!(topology));
            } else {
                o.insert("rootId".to_owned(), json!(root_id));
            }
        }
        if let Err(m) = registry.validate(name, &args) {
            let refusal = bad("invalid arguments");
            self.record_refusal(&parent.ctx, tool, Some(&parent.operation_id), &refusal)?;
            return Err(bad(&format!("invalid arguments: {m}")));
        }
        let child = parent.child(request_id)?;
        if name == "subagent_start" {
            // A cell starts a bounded number of agents, a bounded number of them at a time; the scopes and the opt-in are
            // decided by the ordinary spawn path below, as for a direct call.
            parent.reserve_agent_start()?;
            let running = parent
                .agents()
                .iter()
                .filter(|id| self.hub.subagents.is_open(&parent.ctx, id))
                .count();
            if running >= crate::nested::MAX_AGENTS_RUNNING {
                return Err(ProtocolError::new(
                    ErrorCode::RateLimited,
                    "this execute call already has the most subagents it may run at once; wait for one to finish",
                ));
            }
        }
        let mut ctx = parent.ctx.clone();
        ctx.request_id = format!("{}.{request_id}", parent.operation_id);
        let remaining = parent.deadline_unix_ms.saturating_sub(now_ms());
        let payload = tokio::select! {
            // The call first: when its parent ends because the caller lost its access, the call can say so.
            biased;
            r = self.run_with(&ctx, tool, args, Some(&parent), parent.ticket.as_ref()) => r?,
            () = child.cancelled() => {
                return Err(ProtocolError::new(ErrorCode::Cancelled, "the cell gave up on this tool call"));
            }
            () = parent.parent_ended() => return Err(parent_gone()),
            () = tokio::time::sleep(std::time::Duration::from_millis(remaining)) => {
                return Err(ProtocolError::new(ErrorCode::DeadlineExceeded, "the execute call ran out of time"));
            }
        };
        let content = payload
            .get("content")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if content.iter().any(|c| !c.is_object()) {
            return Err(ProtocolError::new(
                ErrorCode::Internal,
                "workspace host returned malformed content",
            ));
        }
        let dynamic = tool.is_dynamic();
        let mut structured = payload.get("structuredContent").cloned();
        if let Some(o) = structured.as_mut().and_then(Value::as_object_mut)
            && !dynamic
        {
            o.remove("_task");
        }
        let mut out = json!({"content": content, "structuredContent": structured});
        if dynamic {
            out["isError"] = json!(payload.get("isError") == Some(&Value::Bool(true)));
        }
        // A frame over the limit would be dropped by the connection and leave the host waiting for nothing.
        if out.to_string().len() > codemcp_protocol::MAX_FRAME_BYTES - 8192 {
            return Err(ProtocolError::new(
                ErrorCode::PayloadTooLarge,
                "the tool result is too large for a cell; ask for less of it",
            ));
        }
        Ok(out)
    }

    /// `eval.toolCancel`: the cell gave up on one of its calls.
    pub fn nested_cancel(&self, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let Ok(parent) = self.nested_parent(window, p) else {
            return Ok(json!({"cancelled": false}));
        };
        let id = p.get("requestId").and_then(Value::as_str).unwrap_or("");
        Ok(json!({"cancelled": parent.cancel_child(id)}))
    }

    /// `eval.toolList`: the tools the cell's principal may call through the bridge (the advertised catalogue minus what
    /// the credential's scopes forbid and the tools a bridge refuses). Calling one still decides it on its own.
    pub fn nested_list(&self, window: &str, p: &Value) -> Result<Value, ProtocolError> {
        let parent = self.nested_parent(window, p)?;
        let registry = self.registry.load();
        let tools: Vec<Value> = registry
            .tools()
            .filter(|t| {
                parent.ctx.allows(t.category)
                    && !is_bridge_refused(&t.name)
                    && self.visible(&parent.ctx, t)
            })
            .map(|t| {
                json!({
                    "name": t.name,
                    "title": t.title,
                    "description": t.description,
                    "category": t.category.as_str(),
                    "inputSchema": t.input_schema,
                })
            })
            .collect();
        Ok(json!({"tools": tools}))
    }
}

/// Removes a call-metadata argument (already schema-validated) so it travels in the envelope, not in the tool arguments.
fn take_meta(args: &mut Value, key: &str) -> Result<Option<String>, ProtocolError> {
    match args.as_object_mut().and_then(|o| o.remove(key)) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        Some(_) => Err(ProtocolError::new(
            ErrorCode::InvalidRequest,
            "call metadata must be a string",
        )),
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0))
}

/// The `timeoutMs` of a command that names none, when its caller can leave it running.
const LONG_TIMEOUT_MS: u64 = 600_000;

/// Whether a direct call of this tool that still runs after [`crate::Config::run_inline`] is answered and goes on.
fn detaches_when_long(tool: &str, args: &Value) -> bool {
    match tool {
        "run_command" | "test_run" => true,
        // `background: true` is the caller's own way of detaching, which gives up the CodeMCP tools of the cell. A cell
        // answered because it ran long keeps them: its call goes on.
        "execute" => args.get("background").and_then(Value::as_bool) != Some(true),
        _ => false,
    }
}

/// Time budget of a call: the command timeout (plus slack) for `run_command` and `test_run`, a fixed budget otherwise.
fn deadline_ms(tool: &str, args: &Value) -> u64 {
    if tool == "execute" {
        // The cell's own timeout plus room for a kernel that has to start and for the cells queued before it.
        args.get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(120_000)
            .min(600_000)
            + 45_000
    } else if tool == "run_command" || tool == "test_run" {
        args.get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(120_000)
            .min(600_000)
            + 15_000
    } else if let Some(ms) = crate::browser_tools::deadline_ms(tool, args) {
        ms
    } else if tool == "subagent_wait" {
        args.get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(crate::subagent::WAIT_DEFAULT_MS)
            .min(crate::subagent::WAIT_MAX_MS)
            + 15_000
    } else if tool == "execute_status" {
        // The wait for a background job (at most the 30 s the schema allows) has to end before the call does.
        let wait = args.get("waitMs").and_then(Value::as_u64).unwrap_or(0);
        CALL_DEADLINE_MS.max(wait.min(30_000) + 15_000)
    } else {
        CALL_DEADLINE_MS
    }
}

pub(crate) fn sanitize_id(raw: &str, fallback: &str) -> String {
    // Unsupported characters (e.g. the '@' of an e-mail principal) become '_' rather than vanishing, so distinct
    // principals do not silently merge into one id.
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(100)
        .collect();
    if cleaned.is_empty() {
        fallback.to_owned()
    } else {
        cleaned
    }
}

/// Largest page a native `resources/read` asks the host for (the `resource_read` maximum).
const NATIVE_READ_BYTES: u64 = 262_144;

/// Turns a `resource_read` answer into MCP `contents`. The page text has its display footer removed (it is not part of
/// the bytes). A resource larger than one page is returned as its first page and says so in `_meta`: the client
/// continues with the `resource_read` tool using `nextOffset` and `checksum`; it is never presented as complete.
fn native_contents(uri: &str, payload: &Value) -> Result<Vec<Value>, ToolFailure> {
    let internal = |m: &str| ToolFailure {
        code: ErrorCode::Internal.to_string(),
        message: m.to_owned(),
    };
    let sc = payload
        .get("structuredContent")
        .ok_or_else(|| internal("resource_read returned no structured content"))?;
    let mut text = payload
        .get("content")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("text"))
        .and_then(Value::as_str)
        .ok_or_else(|| internal("resource_read returned no text"))?
        .to_owned();
    let mime = sc
        .get("mimeType")
        .and_then(Value::as_str)
        .unwrap_or("text/plain");
    let total = sc.get("totalBytes").and_then(Value::as_u64);
    let checksum = sc.get("checksum").and_then(Value::as_str);
    let next = sc.get("nextOffset").and_then(Value::as_u64);
    let mut meta = json!({});
    if let Some(c) = checksum {
        meta["codemcp/checksum"] = json!(c);
    }
    if let Some(t) = total {
        meta["codemcp/totalBytes"] = json!(t);
    }
    if let (Some(n), Some(t)) = (next, total) {
        let footer = format!("\n\n[more: offset={n} of {t} bytes]");
        text = text
            .strip_suffix(&footer)
            .ok_or_else(|| internal("resource_read page footer is malformed"))?
            .to_owned();
        meta["codemcp/partial"] = json!(true);
        meta["codemcp/nextOffset"] = json!(n);
        meta["codemcp/continueWith"] = json!("resource_read");
    }
    for k in [
        "sourceComplete",
        "droppedChars",
        "sourceTruncated",
        "expiresInMs",
    ] {
        if let Some(v) = sc.get(k) {
            meta[format!("codemcp/{k}")] = v.clone();
        }
    }
    Ok(vec![
        json!({"uri": uri, "mimeType": mime, "text": text, "_meta": meta}),
    ])
}

fn failure(e: ProtocolError) -> ToolFailure {
    ToolFailure {
        code: e.code.to_string(),
        message: e.message,
    }
}

impl Backend for HubBackend {
    fn discoverable(&self, ctx: &CallCtx, tool: &ToolDef, _surface: Surface) -> bool {
        self.visible(ctx, tool)
    }

    fn admit_discovery(&self, ctx: &CallCtx) -> Result<(), ToolFailure> {
        self.limiter
            .check(&ctx.caller, codemcp_protocol::Category::Read)
            .map_err(failure)
    }

    fn refused_call(
        &self,
        ctx: &CallCtx,
        tool: &ToolDef,
        code: ErrorCode,
    ) -> Result<(), ToolFailure> {
        let why = if code == ErrorCode::ApprovalDenied {
            format!(
                "this credential may not use {} tools",
                tool.category.as_str()
            )
        } else {
            "invalid arguments".to_owned()
        };
        self.record_refusal(ctx, tool, None, &ProtocolError::new(code, why))
            .map_err(failure)
    }

    fn request_cancelled(&self, caller: &str, session: &str, request_id: &str) {
        // The ticket first: it also makes a repeated call a new one.
        if self.hub.tickets.cancel_request(caller, session, request_id) {
            self.hub.calls.cancel_request(caller, session, request_id);
        }
    }

    fn tools_listed(&self, ctx: &CallCtx, fingerprint: &str) {
        self.hub.catalogs.listed(&ctx.caller, fingerprint);
    }

    fn catalog_requested(&self, caller: &str, method: &str, refused: Option<i64>) {
        self.hub.catalogs.requested(caller, method, refused);
    }

    fn call_tool<'a>(
        &'a self,
        ctx: &'a CallCtx,
        tool: &'a ToolDef,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolFailure>> {
        Box::pin(async move {
            let payload = self.run_direct(ctx, tool, args).await.map_err(failure)?;
            let content = payload
                .get("content")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if content.iter().any(|c| !c.is_object()) {
                return Err(ToolFailure {
                    code: ErrorCode::Internal.to_string(),
                    message: "workspace host returned malformed content".into(),
                });
            }
            let mut structured = payload.get("structuredContent").cloned();
            // A host that started background work hands back its task handle under `_task`; it is routed to the dispatcher,
            // which returns it only to clients that declared the Tasks extension. In the result of a dynamic tool both
            // that key and the failure flag are the upstream's: only the flag means something there.
            let dynamic = tool.is_dynamic();
            let task = structured
                .as_mut()
                .filter(|_| !dynamic)
                .and_then(|s| s.as_object_mut())
                .and_then(|o| o.remove("_task"));
            // `wait` hands out the result of another call with that call's flag.
            let is_error = (dynamic || tool.name == WAIT_TOOL)
                && payload.get("isError") == Some(&Value::Bool(true));
            Ok(ToolOutput {
                content,
                structured,
                task,
                is_error,
            })
        })
    }

    fn supports_tasks(&self) -> bool {
        true
    }

    fn task_op<'a>(
        &'a self,
        ctx: &'a CallCtx,
        op: TaskOp,
        task_id: &'a str,
    ) -> BoxFuture<'a, Result<Value, ToolFailure>> {
        Box::pin(async move {
            // Task reads, acknowledgements and cancellation of the caller's own task need no approval: they run no new
            // work. They are still bound to the CURRENT workspace, so a task of another workspace is simply unknown.
            let (name, cat) = match op {
                TaskOp::Get => ("task_get", codemcp_protocol::Category::Read),
                TaskOp::Update => ("task_update", codemcp_protocol::Category::Read),
                TaskOp::Cancel => ("task_cancel", codemcp_protocol::Category::Control),
            };
            let payload = async {
                // A credential limited to read scope cannot cancel anything, and vice versa.
                if !ctx.allows(cat) {
                    return Err(ProtocolError::new(
                        ErrorCode::InvalidRequest,
                        "unknown task",
                    ));
                }
                self.hub.authorize(ctx, cat)?;
                // A run owns no task.
                if self.hub.subagents.caller(ctx)?.is_some() {
                    return Err(ProtocolError::new(
                        ErrorCode::InvalidRequest,
                        "unknown task",
                    ));
                }
                self.limiter
                    .check(&ctx.caller, codemcp_protocol::Category::Read)?;
                let env = self.bind_named(ctx, name, cat, json!({"taskId": task_id}))?;
                self.hub.subagents.task_op(ctx, op, task_id, &env)
            }
            .await
            .map_err(failure)?;
            Ok(payload)
        })
    }

    fn read_resource<'a>(
        &'a self,
        ctx: &'a CallCtx,
        uri: &'a str,
    ) -> BoxFuture<'a, Result<Vec<Value>, ToolFailure>> {
        Box::pin(async move {
            self.hub
                .authorize(ctx, codemcp_protocol::Category::Read)
                .map_err(failure)?;
            if let Some(id) = codemcp_prompts::help_id(uri) {
                return self.read_help(ctx, uri, id).await;
            }
            if uri.starts_with("codemcp://mcp/") {
                return self.read_upstream(ctx, uri).await;
            }
            if uri != WORKSPACE_RESOURCE {
                return self.read_through_tool(ctx, uri).await;
            }
            let registry = self.registry.load();
            let Some(tool) = registry.tool("workspace_info") else {
                return Err(ToolFailure {
                    code: ErrorCode::Internal.to_string(),
                    message: "workspace_info is not registered".into(),
                });
            };
            let payload = self.run(ctx, tool, json!({})).await.map_err(failure)?;
            let text = payload
                .get("structuredContent")
                .map_or_else(|| "{}".to_owned(), Value::to_string);
            Ok(vec![
                json!({"uri": uri, "mimeType": "application/json", "text": text}),
            ])
        })
    }

    fn dynamic_prompts(&self, ctx: &CallCtx) -> Vec<Value> {
        let capabilities = &self.hub.capabilities;
        let mut out = self.bound_profiles(ctx).map_or_else(Vec::new, |also| {
            capabilities.user_prompts(&ctx.caller, &also)
        });
        out.extend(capabilities.listed_prompts(|_, def| self.may_list(ctx, def)));
        out
    }

    fn dynamic_resources(&self, ctx: &CallCtx) -> Vec<Value> {
        self.hub
            .capabilities
            .listed_resources(|_, def| self.may_list(ctx, def))
    }

    fn dynamic_templates(&self, ctx: &CallCtx) -> Vec<Value> {
        self.hub
            .capabilities
            .listed_templates(|_, def| self.may_list(ctx, def))
    }

    fn has_dynamic_resource(&self, ctx: &CallCtx, uri: &str) -> bool {
        self.hub
            .capabilities
            .resource_call(uri)
            .is_some_and(|(def, _)| self.may_list(ctx, &def))
    }

    fn get_dynamic_prompt<'a>(
        &'a self,
        ctx: &'a CallCtx,
        name: &'a str,
        args: &'a serde_json::Map<String, Value>,
    ) -> BoxFuture<'a, Option<Result<PromptOutput, ToolFailure>>> {
        Box::pin(async move { self.dynamic_prompt(ctx, name, args).await })
    }

    fn get_prompt<'a>(
        &'a self,
        ctx: &'a CallCtx,
        prompt: &'a codemcp_mcp::PromptDef,
        args: &'a serde_json::Map<String, Value>,
    ) -> BoxFuture<'a, Result<PromptOutput, ToolFailure>> {
        Box::pin(async move {
            // Text only: nothing is read from the workspace and no tool runs. The rate limit is the only gate besides
            // the Read scope (checked by the dispatcher, and again here against the token as it is now).
            self.hub
                .authorize(ctx, codemcp_protocol::Category::Read)
                .map_err(failure)?;
            self.limiter
                .check(&ctx.caller, codemcp_protocol::Category::Read)
                .map_err(failure)?;
            let Some(w) = codemcp_prompts::workflow(prompt.name) else {
                return Err(ToolFailure {
                    code: ErrorCode::InvalidRequest.to_string(),
                    message: "unknown prompt".into(),
                });
            };
            let values: std::collections::BTreeMap<String, String> = args
                .iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect();
            let text = codemcp_prompts::render_workflow(w, &values).map_err(|e| ToolFailure {
                code: ErrorCode::Internal.to_string(),
                message: e.to_string(),
            })?;
            Ok(PromptOutput {
                description: w.description.to_owned(),
                messages: vec![json!({"role": "user", "content": {"type": "text", "text": text}})],
            })
        })
    }
}

impl HubBackend {
    /// Whether a published prompt or resource is listed for the caller: the same rule as for a dynamic tool.
    fn may_list(&self, ctx: &CallCtx, def: &ToolDef) -> bool {
        ctx.allows(def.category) && self.visible(ctx, def)
    }

    /// `prompts/get` of the owner's `user__` prompts (inert text) or of an upstream server's (a governed call).
    async fn dynamic_prompt(
        &self,
        ctx: &CallCtx,
        name: &str,
        args: &serde_json::Map<String, Value>,
    ) -> Option<Result<PromptOutput, ToolFailure>> {
        let invalid = |m: String| ToolFailure {
            code: ErrorCode::InvalidRequest.to_string(),
            message: m,
        };
        let mut values = std::collections::BTreeMap::new();
        let mut total = 0;
        for (k, v) in args {
            let Some(s) = v.as_str() else {
                return Some(Err(invalid(format!("argument {k} must be a string"))));
            };
            total += s.len();
            values.insert(k.clone(), s.to_owned());
        }
        if total > codemcp_mcp::MAX_PROMPT_ARGS_TOTAL_BYTES {
            return Some(Err(invalid("the arguments are too long".to_owned())));
        }
        if let Some(also) = self.bound_profiles(ctx)
            && let Some(rendered) =
                self.hub
                    .capabilities
                    .user_prompt(&ctx.caller, name, &values, &also)
        {
            let admitted = self
                .hub
                .authorize(ctx, codemcp_protocol::Category::Read)
                .and_then(|()| {
                    self.limiter
                        .check(&ctx.caller, codemcp_protocol::Category::Read)
                });
            return Some(admitted.map_err(failure).and_then(|()| {
                rendered
                    .map_err(invalid)
                    .map(|(description, text)| PromptOutput {
                        description,
                        messages: vec![
                            json!({"role": "user", "content": {"type": "text", "text": text}}),
                        ],
                    })
            }));
        }
        let def = self.hub.capabilities.prompt_call(name)?;
        let answer = self.run(ctx, &def, Value::Object(args.clone())).await;
        Some(answer.map_err(failure).map(|mut v| {
            PromptOutput {
                description: v["description"].as_str().unwrap_or_default().to_owned(),
                messages: v["messages"]
                    .as_array_mut()
                    .map(std::mem::take)
                    .unwrap_or_default(),
            }
        }))
    }

    /// `resources/read` of an upstream resource: a governed call, answered under the URI the caller asked for.
    async fn read_upstream(&self, ctx: &CallCtx, uri: &str) -> Result<Vec<Value>, ToolFailure> {
        let Some((def, args)) = self.hub.capabilities.resource_call(uri) else {
            return Err(ToolFailure {
                code: ErrorCode::InvalidRequest.to_string(),
                message: "resource not found".to_owned(),
            });
        };
        let upstream = args["uri"].clone();
        let mut answer = self.run(ctx, &def, args).await.map_err(failure)?;
        let mut contents = answer["contents"]
            .as_array_mut()
            .map(std::mem::take)
            .unwrap_or_default();
        for c in &mut contents {
            if c["uri"] == upstream {
                c["uri"] = json!(uri);
            }
        }
        Ok(contents)
    }

    /// Reads every other registered resource for the native `resources/read` through the `resource_read` tool, as the
    /// same call a tool client makes: the whole gateway pipeline (rate limit, lease, review, approval, dispatch, audit)
    /// and the host's own owner checks apply, and the answer is the same bytes with the same revision. The URI was
    /// matched against the registry by the dispatcher; the host re-validates it.
    async fn read_through_tool(&self, ctx: &CallCtx, uri: &str) -> Result<Vec<Value>, ToolFailure> {
        let registry = self.registry.load();
        let tool = registry.tool("resource_read").ok_or_else(|| ToolFailure {
            code: ErrorCode::Internal.to_string(),
            message: "resource_read is not registered".into(),
        })?;
        let payload = self
            .run(
                ctx,
                tool,
                json!({"uri": uri, "maxBytes": NATIVE_READ_BYTES}),
            )
            .await
            .map_err(failure)?;
        native_contents(uri, &payload)
    }

    /// Reads a help guide for the native `resources/read`. A verbatim guide is embedded in the binary and needs no
    /// workspace; a templated one (the status page) is rendered by the active workspace host from its own facts, so
    /// it is bound to the current lease exactly like the `resource_read` tool.
    async fn read_help(
        &self,
        ctx: &CallCtx,
        uri: &str,
        id: &str,
    ) -> Result<Vec<Value>, ToolFailure> {
        if let Some(run) = self.hub.subagents.caller(ctx).map_err(failure)? {
            crate::subagent::authority::authorize(
                "resource_read",
                codemcp_protocol::Category::Read,
                &json!({"uri": uri}),
                &run.authority,
            )
            .map_err(failure)?;
        }
        let Some(g) = codemcp_prompts::guide(id) else {
            return Err(ToolFailure {
                code: ErrorCode::InvalidRequest.to_string(),
                message: "unknown resource".into(),
            });
        };
        let text = if g.template {
            let registry = self.registry.load();
            let tool = registry.tool("resource_read").ok_or_else(|| ToolFailure {
                code: ErrorCode::Internal.to_string(),
                message: "resource_read is not registered".into(),
            })?;
            let payload = self
                .run(ctx, tool, json!({"uri": g.uri}))
                .await
                .map_err(failure)?;
            payload
                .get("content")
                .and_then(|c| c.get(0))
                .and_then(|c| c.get("text"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        } else {
            self.limiter
                .check(&ctx.caller, codemcp_protocol::Category::Read)
                .map_err(failure)?;
            g.body.to_owned()
        };
        Ok(vec![
            json!({"uri": uri, "mimeType": "text/markdown", "text": text}),
        ])
    }
}
