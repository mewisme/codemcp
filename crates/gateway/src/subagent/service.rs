//! The runs of this gateway: admission, the queue, the loop of each run and everything that ends one.

use super::authority::{RunAuthority, parse_policy};
use super::config::{self, HARD, MAX_RUNNING, SubagentConfig};
use super::policy::RunPolicy;
use super::port::{Port, offered};
use super::request::{self, parse_options};
use super::run::{End, Run, State, now_ms};
use super::view::{reply, run_text, several, task_view};
use crate::calls::Worker;
use crate::governance::audit_args_fingerprint;
use crate::hub::Hub;
use crate::model_api::ModelApiService;
use crate::model_api::store::StoreFault;
use codemcp_agent_runtime::{AgentLoop, RunInput, SystemClock};
use codemcp_mcp::{Backend, CallCtx, McpMode, RegistryHandle, TaskOp};
use codemcp_protocol::{Category, ErrorCode, ExecutionEnvelope, ProtocolError};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, RwLock, Weak};
use std::time::Duration;
use tokio::sync::watch;

/// Runs waiting for a place, over all callers.
pub const MAX_QUEUED: usize = 16;
/// Runs of one caller that have not ended.
pub const MAX_PER_CALLER: usize = 8;
/// Ended runs kept to be looked at.
const MAX_ENDED: usize = 64;
/// Longest wait of `subagent_wait`, and its default, in milliseconds.
pub const WAIT_MAX_MS: u64 = 60_000;
/// See [`WAIT_MAX_MS`].
pub const WAIT_DEFAULT_MS: u64 = 30_000;
/// Every session of a run starts with this; no transport mints such a session.
const SESSION: &str = "subagent:";
/// Output cap of a request to a model whose own limit is not known.
const DEFAULT_MAX_OUTPUT: u32 = 8192;
/// How long changes are gathered before the windows are told.
const TELL_AFTER: Duration = Duration::from_millis(200);
/// How long stopping the gateway waits for runs to end.
const SHUTDOWN: Duration = Duration::from_secs(7);

fn invalid(m: impl Into<String>) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

fn unknown_run() -> ProtocolError {
    invalid("unknown subagent run")
}

fn random_hex() -> Result<String, ProtocolError> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b)
        .map_err(|_| ProtocolError::new(ErrorCode::Internal, "no OS randomness"))?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

fn scopes_of(args: &Value) -> Result<Vec<Category>, ProtocolError> {
    let Some(list) = args.get("scopes").and_then(Value::as_array) else {
        return Ok(vec![Category::Read]);
    };
    let mut out = Vec::new();
    for s in list {
        let c = s
            .as_str()
            .and_then(config::parse_scope)
            .ok_or_else(|| invalid("scopes holds read, write, execute and network"))?;
        if !out.contains(&c) {
            out.push(c);
        }
    }
    if out.is_empty() {
        return Err(invalid("scopes must not be empty"));
    }
    Ok(out)
}

/// Digest of what a start asks for, without the call metadata.
fn digest(args: &Value) -> String {
    let mut args = args.clone();
    if let Some(o) = args.as_object_mut() {
        for k in crate::tools::CALL_META_KEYS {
            o.remove(k);
        }
        // What the gateway adds depends on the moment, not on the request.
        o.remove("routes");
    }
    audit_args_fingerprint(&args)
}

struct Tools {
    hub: Weak<Hub>,
    backend: Weak<dyn Backend>,
    registry: RegistryHandle,
}

/// Subagents.
pub struct SubagentService {
    api: Arc<ModelApiService>,
    path: PathBuf,
    cfg: RwLock<SubagentConfig>,
    /// The stored settings could not be used: subagents are off and nothing is written over them.
    fault: Option<StoreFault>,
    tools: OnceLock<Tools>,
    /// Oldest first.
    runs: Mutex<Vec<Arc<Run>>>,
    stopping: AtomicBool,
    telling: AtomicBool,
    changes: watch::Sender<u64>,
}

/// What the owner was shown before they decided on a change of the settings. A field that is absent is not compared.
struct Reviewed {
    revision: Option<String>,
    /// Ids of the runs the change ends, sorted.
    runs: Option<Vec<String>>,
}

impl Reviewed {
    fn parse(p: &Value) -> Result<Self, ProtocolError> {
        let given = |k: &str| p.get(k).filter(|v| !v.is_null());
        let revision = given("expectedRevision")
            .map(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| invalid("expectedRevision must be a string"))
            })
            .transpose()?;
        let runs = given("expectedRuns")
            .map(|v| {
                v.as_array()
                    .and_then(|l| {
                        l.iter()
                            .map(|id| id.as_str().map(str::to_owned))
                            .collect::<Option<Vec<String>>>()
                    })
                    .map(|mut l| {
                        l.sort_unstable();
                        l
                    })
                    .ok_or_else(|| invalid("expectedRuns must be a list of run ids"))
            })
            .transpose()?;
        Ok(Self { revision, runs })
    }
}

/// The settings `patch` makes of `now`.
fn patched(now: &SubagentConfig, patch: &Value) -> Result<SubagentConfig, ProtocolError> {
    let next = now.apply(patch).map_err(|e| invalid(e.0))?;
    // While subagents are off, a list with a bad entry from an earlier release may shrink one entry at a time.
    if next.enabled || next.path_deny.iter().any(|p| !now.path_deny.contains(p)) {
        next.check_paths().map_err(|e| invalid(e.0))?;
    }
    Ok(next)
}

/// The unfinished runs that end when `after` replaces `before`: the owner's limits are not only for new runs, one that
/// was admitted with more ends.
fn ended_by(runs: &[Arc<Run>], before: &SubagentConfig, after: &SubagentConfig) -> Vec<Arc<Run>> {
    let all = !after.enabled
        || after
            .path_deny
            .iter()
            .any(|p| !before.path_deny.contains(p));
    runs.iter()
        .filter(|r| {
            (all || r
                .authority
                .scopes
                .iter()
                .any(|c| !after.scope_ceiling.contains(c)))
                && !r.state().ended()
        })
        .cloned()
        .collect()
}

/// Drops the runs that ended longest ago, so that at most `keep` ended ones stay.
fn forget(runs: &mut Vec<Arc<Run>>, keep: usize) {
    let mut ended: Vec<(u64, String)> = runs
        .iter()
        .filter_map(|r| Some((r.live().finished_ms?, r.id.clone())))
        .collect();
    let spare = ended.len().saturating_sub(keep);
    if spare == 0 {
        return;
    }
    ended.sort_by_key(|(at, _)| *at);
    ended.truncate(spare);
    runs.retain(|r| !ended.iter().any(|(_, id)| *id == r.id));
}

/// What a caller working in `workspace` reads about a run: one started elsewhere says so, because its result is about
/// another project.
fn seen_from(workspace: &str, run: &Run, mut view: Value) -> Value {
    if run.authority.workspace_identity != workspace {
        view["otherWorkspace"] = json!(true);
    }
    view
}

impl SubagentService {
    /// Loads the settings and the model endpoints of `state_dir`. Nothing is contacted.
    pub fn open(state_dir: &Path) -> Arc<Self> {
        let (cfg, fault) = match config::open(state_dir) {
            Ok(c) => (c, None),
            Err(f) => (SubagentConfig::default(), Some(f)),
        };
        Arc::new(Self {
            api: ModelApiService::open(state_dir),
            path: config::file(state_dir),
            cfg: RwLock::new(cfg),
            fault,
            tools: OnceLock::new(),
            runs: Mutex::default(),
            stopping: AtomicBool::new(false),
            telling: AtomicBool::new(false),
            changes: watch::channel(0).0,
        })
    }

    /// Connects the runs to the gateway's pipeline.
    pub fn attach(&self, hub: Weak<Hub>, backend: Weak<dyn Backend>, registry: RegistryHandle) {
        let _ = self.tools.set(Tools {
            hub,
            backend,
            registry,
        });
    }

    /// The model endpoints.
    pub fn api(&self) -> &Arc<ModelApiService> {
        &self.api
    }

    fn runs(&self) -> MutexGuard<'_, Vec<Arc<Run>>> {
        self.runs.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn config(&self) -> SubagentConfig {
        self.cfg
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn find(&self, id: &str) -> Option<Arc<Run>> {
        self.runs().iter().find(|r| r.id == id).cloned()
    }

    /// A run of this caller. Another caller's id looks like one that does not exist.
    fn own(&self, ctx: &CallCtx, id: &str) -> Result<Arc<Run>, ProtocolError> {
        self.find(id)
            .filter(|r| r.ctx.caller == ctx.caller)
            .ok_or_else(unknown_run)
    }

    /// Something visible changed: wakes the waits now and tells the windows soon.
    pub(super) fn changed(self: &Arc<Self>) {
        self.changes.send_modify(|n| *n = n.wrapping_add(1));
        if self.telling.swap(true, Ordering::AcqRel) {
            return;
        }
        let me = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(TELL_AFTER).await;
            me.telling.store(false, Ordering::Release);
            if let Some(hub) = me.tools.get().and_then(|t| t.hub.upgrade()) {
                hub.broadcast();
            }
        });
    }

    // ---- who is calling ------------------------------------------------------------------------------------------

    /// The run that makes a call, `None` for every other caller. A session of a run that ended can call nothing: it
    /// never falls back to the rights of the caller that started it.
    pub fn caller(&self, ctx: &CallCtx) -> Result<Option<Arc<Run>>, ProtocolError> {
        let Some(session) = ctx.session.as_deref().filter(|s| s.starts_with(SESSION)) else {
            return Ok(None);
        };
        self.runs()
            .iter()
            .find(|r| r.ctx.session.as_deref() == Some(session) && r.ctx.caller == ctx.caller)
            .filter(|r| r.state() == State::Running && !r.cancel.is_cancelled())
            .cloned()
            .map(Some)
            .ok_or_else(|| ProtocolError::new(ErrorCode::Cancelled, "this subagent run has ended"))
    }

    // ---- admission -----------------------------------------------------------------------------------------------

    /// Why a `subagent_start` cannot run now, before the owner is asked about it. Returns the scopes it asks for.
    fn admissible(&self, ctx: &CallCtx, args: &Value) -> Result<Vec<Category>, ProtocolError> {
        let off = |m: &str| ProtocolError::new(ErrorCode::UnsupportedCapability, m);
        if self.stopping.load(Ordering::Acquire) {
            return Err(off("the gateway is stopping"));
        }
        if let Some(f) = &self.fault {
            return Err(off(&format!("subagents are not available: {f}")));
        }
        let cfg = self.config();
        if !cfg.enabled {
            return Err(off(
                "subagents are off; the owner turns them on on the Subagent page of the Control Center",
            ));
        }
        let scopes = scopes_of(args)?;
        for c in &scopes {
            if !cfg.scope_ceiling.contains(c) {
                return Err(invalid(format!(
                    "subagents may not use the {} scope (the owner limits them to: {})",
                    c.as_str(),
                    cfg.scope_ceiling
                        .iter()
                        .map(|c| c.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                )));
            }
            if !ctx.allows(*c) {
                return Err(invalid(format!(
                    "your own credential does not have the {} scope",
                    c.as_str()
                )));
            }
        }
        if let Some(f) = self.api.endpoints().fault() {
            return Err(off(&format!("model APIs are not available: {f}")));
        }
        // Only work that is asked for looks at old model lists again; reading the state never does.
        self.api.endpoints().refresh_stale();
        if let Some(why) = request::unrouted_reason(self.api.endpoints(), cfg.budget, args) {
            return Err(off(&format!("no model can take this task: {why}")));
        }
        Ok(scopes)
    }

    /// Refuses a start that cannot succeed, so that the owner is only asked about one that can.
    pub fn check_start(
        &self,
        ctx: &CallCtx,
        args: &Value,
        known_server: impl Fn(&str) -> bool,
    ) -> Result<(), ProtocolError> {
        self.admissible(ctx, args)?;
        match parse_policy(args)?
            .iter()
            .flat_map(|p| &p.capabilities)
            .find(|a| !known_server(a))
        {
            Some(a) => Err(invalid(format!(
                "there is no MCP server {a:?} in this workspace to delegate"
            ))),
            None => Ok(()),
        }
    }

    /// Fixes where the task goes, before the owner is asked: what is shown is all that is used.
    pub fn pin(&self, args: &mut Value) -> Result<(), ProtocolError> {
        args["routes"] =
            request::pin(self.api.endpoints(), self.config().budget, args).map_err(|why| {
                ProtocolError::new(
                    ErrorCode::UnsupportedCapability,
                    format!("no model can take this task: {why}"),
                )
            })?;
        Ok(())
    }

    /// The answer to a start that repeats an earlier one: the same key and arguments name the run that exists, so
    /// nobody is asked again. The same key for something else, or in another workspace, is a conflict.
    pub fn repeated(&self, ctx: &CallCtx, args: &Value) -> Result<Option<Value>, ProtocolError> {
        let Some(key) = args.get("idempotencyKey").and_then(Value::as_str) else {
            return Ok(None);
        };
        let workspace = self
            .tools
            .get()
            .and_then(|t| t.hub.upgrade())
            .and_then(|h| h.running_lease())
            .and_then(|l| l.workspace_identity);
        let found = self.keyed(&self.runs(), ctx, key, &digest(args), workspace.as_deref())?;
        let Some(run) = found else {
            return Ok(None);
        };
        let v = run.view(false);
        Ok(Some(reply(run_text(&v), v)))
    }

    /// The caller's run with this key, when it was started with the same arguments in `workspace` (when one is active).
    fn keyed(
        &self,
        runs: &[Arc<Run>],
        ctx: &CallCtx,
        key: &str,
        digest: &str,
        workspace: Option<&str>,
    ) -> Result<Option<Arc<Run>>, ProtocolError> {
        let same = runs
            .iter()
            .find(|r| r.ctx.caller == ctx.caller && r.key.as_ref().is_some_and(|(k, _)| k == key));
        match same {
            None => Ok(None),
            Some(r) if workspace.is_some_and(|w| w != r.authority.workspace_identity) => {
                Err(ProtocolError::new(
                    ErrorCode::Conflict,
                    format!(
                        "this idempotency key was used for subagent run {} in another workspace; nothing was started, use another key",
                        r.id
                    ),
                ))
            }
            Some(r) if r.key.as_ref().is_some_and(|(_, d)| d == digest) => Ok(Some(Arc::clone(r))),
            Some(_) => Err(ProtocolError::new(
                ErrorCode::Conflict,
                "this idempotency key was used for another task",
            )),
        }
    }

    /// What the owner reads about where a task goes; `None` when no model is routable.
    pub fn review_lines(&self, args: &Value) -> Option<Vec<String>> {
        let cfg = self.config();
        let mut lines = request::review_lines(cfg.budget, args)?;
        if !cfg.path_deny.is_empty() {
            lines.push(format!(
                "Paths you deny to every subagent: {}.",
                cfg.path_deny.join(", ")
            ));
        }
        Some(lines)
    }

    /// Admits a run. The call was reviewed, approved and bound to the workspace by the pipeline.
    fn start(
        self: &Arc<Self>,
        ctx: &CallCtx,
        env: &ExecutionEnvelope,
    ) -> Result<Arc<Run>, ProtocolError> {
        let args = &env.args;
        // Again: the settings may have changed while the owner was asked.
        let scopes = self.admissible(ctx, args)?;
        let cfg = self.config();
        let mut policy = parse_policy(args)?;
        if let Some(profiles) = args.get("profiles").and_then(Value::as_array) {
            policy.get_or_insert_with(RunPolicy::default).profiles = profiles
                .iter()
                .filter_map(|p| p.as_str().map(str::to_owned))
                .collect();
        }
        if !cfg.path_deny.is_empty() {
            policy
                .get_or_insert_with(RunPolicy::default)
                .path_layers
                .insert(0, cfg.denied());
        }
        if let Some(p) = &policy {
            p.validate()
                .map_err(|e| invalid(format!("invalid policy: {e}")))?;
        }
        let text = |k: &str| args.get(k).and_then(Value::as_str).map(str::to_owned);
        let task = text("task").ok_or_else(|| invalid("task is required"))?;
        // The pipeline moved the key into the envelope.
        let key = env.idempotency_key.clone().map(|k| (k, digest(args)));
        let id = format!("sub-{}", random_hex()?);
        let mut own = ctx.clone();
        own.session = Some(format!("{SESSION}{}", random_hex()?));
        own.tasks = false;
        // A run is offered its tools by name.
        own.mode = McpMode::Direct;
        let run = Arc::new(Run::new(
            id.clone(),
            own,
            text("title"),
            task,
            RunAuthority {
                run_id: id,
                workspace_identity: env.workspace_identity.clone(),
                generation: env.activation_generation,
                scopes,
                policy,
            },
            parse_options(Some(args), cfg.budget),
            key,
        ));
        {
            let mut runs = self.runs();
            // Under the lock: whoever turns subagents off, tightens a limit or stops the gateway looks for runs to end after
            // this.
            let now = self.config();
            if self.stopping.load(Ordering::Acquire) || !now.enabled {
                return Err(ProtocolError::new(
                    ErrorCode::UnsupportedCapability,
                    "subagents were turned off",
                ));
            }
            if now.scope_ceiling != cfg.scope_ceiling || now.path_deny != cfg.path_deny {
                return Err(ProtocolError::new(
                    ErrorCode::Conflict,
                    "the owner changed the limits of subagents meanwhile; start it again",
                ));
            }
            if let Some((k, d)) = &run.key
                && let Some(r) = self.keyed(&runs, ctx, k, d, Some(&env.workspace_identity))?
            {
                return Ok(r);
            }
            let busy = |m: &str| ProtocolError::new(ErrorCode::RateLimited, m);
            let open = |r: &&Arc<Run>| !r.state().ended();
            if runs
                .iter()
                .filter(open)
                .filter(|r| r.ctx.caller == ctx.caller)
                .count()
                >= MAX_PER_CALLER
            {
                return Err(busy(
                    "you already have the most subagent runs you may have at once; wait for one to end",
                ));
            }
            if runs.iter().filter(|r| r.state() == State::Queued).count() >= MAX_QUEUED {
                return Err(busy("too many subagent runs are waiting; try again later"));
            }
            forget(&mut runs, MAX_ENDED);
            runs.push(Arc::clone(&run));
        }
        // Access that ended while the run was being admitted found no run to end.
        if let Some(hub) = self.tools.get().and_then(|t| t.hub.upgrade())
            && let Err(e) = hub.authorize(ctx, env.category)
        {
            run.stop(State::Cancelled, "access_ended");
            return Err(e);
        }
        self.pump();
        Ok(run)
    }

    /// Starts waiting runs while there is room.
    fn pump(self: &Arc<Self>) {
        let limit = self.config().max_running;
        let mut next = Vec::new();
        {
            let runs = self.runs();
            let mut running = runs.iter().filter(|r| r.state() == State::Running).count();
            for r in runs.iter() {
                if running >= limit {
                    break;
                }
                let mut l = r.live();
                if l.state == State::Queued {
                    l.state = State::Running;
                    l.started_ms = Some(now_ms());
                    running += 1;
                    next.push(Arc::clone(r));
                }
            }
        }
        for run in next {
            let me = Arc::clone(self);
            tokio::spawn(async move {
                // A task of its own, so that a panic ends the run instead of leaving it running for ever.
                let work = tokio::spawn({
                    let (me, run) = (Arc::clone(&me), Arc::clone(&run));
                    async move { me.work(&run).await }
                });
                let end = work.await.unwrap_or_else(|_| End::Unknown {
                    reason: "internal".to_owned(),
                    detail: "the run ended unexpectedly".to_owned(),
                });
                run.finish(end);
                me.end_work(&run);
                me.pump();
                me.changed();
            });
        }
        self.changed();
    }

    /// Ends what the code of a finished run left running. Its calls ended with it.
    fn end_work(&self, run: &Run) {
        if !run.authority.scopes.contains(&Category::Execute) {
            return;
        }
        if let Some(hub) = self.tools.get().and_then(|t| t.hub.upgrade()) {
            hub.end_work(Worker::Run {
                principal: run.ctx.caller.clone(),
                id: run.id.clone(),
                generation: run.authority.generation,
                completed: run.state() == State::Completed,
            });
        }
    }

    /// The loop of one run.
    async fn work(self: &Arc<Self>, run: &Arc<Run>) -> End {
        let Some((backend, registry)) = self
            .tools
            .get()
            .and_then(|t| Some((t.backend.upgrade()?, t.registry.clone())))
        else {
            return End::failed("shutdown", "the gateway is shutting down");
        };
        let endpoints = self.api.endpoints();
        let source = match request::held(endpoints, &run.options) {
            Ok(r) => r,
            Err(why) => return End::failed("no_route", why),
        };
        let offer = offered(&run.authority, &run.ctx, &registry, backend.as_ref());
        run.live().offered = offer;
        let port = Port {
            service: Arc::downgrade(self),
            run: Arc::clone(run),
            tools: Arc::downgrade(&backend),
            registry,
            calls: AtomicU64::new(0),
        };
        drop(backend);
        let input = RunInput {
            instructions: request::instructions(),
            task: run.task.clone(),
            checkpoint: None,
            route: Arc::new(source),
            budget: run.options.loop_budget(),
            // Each route carries the effort its model accepts; the caller's own is part of the request above.
            effort: None,
            thinking: None,
            max_output_tokens: DEFAULT_MAX_OUTPUT,
            history: Vec::new(),
        };
        let runner = AgentLoop::new(Arc::new(SystemClock));
        let mut working = std::pin::pin!(runner.run(input, &port, &port, &run.cancel));
        let time = Duration::from_secs(run.options.budget.max_wall_seconds);
        let outcome = tokio::select! {
            o = &mut working => o,
            // The loop looks at the time between its steps only; one long step must not outlast the budget.
            () = tokio::time::sleep(time) => {
                run.stop(State::Failed, "budget_exhausted");
                working.await
            }
        };
        End::of(&outcome)
    }

    // ---- calls of a run --------------------------------------------------------------------------------------------

    /// A call of a run is about to leave the gateway. Refused once the run was stopped: a decision the owner made
    /// after that is not carried out.
    pub fn call_dispatched(&self, run: &Run, category: Category) -> Result<(), ProtocolError> {
        let mut l = run.live();
        if l.state != State::Running || l.stopped.is_some() {
            return Err(ProtocolError::new(
                ErrorCode::Cancelled,
                "this subagent run has ended",
            ));
        }
        if category.is_effectful() {
            l.dispatched += 1;
        }
        Ok(())
    }

    // ---- what ends runs ------------------------------------------------------------------------------------------

    fn stop_where(
        self: &Arc<Self>,
        state: State,
        reason: &'static str,
        which: impl Fn(&Run) -> bool,
    ) {
        let hit: Vec<Arc<Run>> = self
            .runs()
            .iter()
            .filter(|r| !r.state().ended() && which(r))
            .cloned()
            .collect();
        if hit.is_empty() {
            return;
        }
        for r in hit {
            r.stop(state, reason);
        }
        self.changed();
    }

    /// Ends the runs of the callers whose access ended or was cut back.
    pub(crate) fn end_access(self: &Arc<Self>, who: &Worker) {
        self.stop_where(State::Cancelled, "access_ended", |r| {
            who.owns(&r.ctx.caller, &r.ctx.transport, Some(&r.id))
        });
    }

    /// Ends these runs of the caller (the `execute` call that started them is over).
    pub fn cancel_runs(self: &Arc<Self>, ctx: &CallCtx, ids: &[String]) {
        self.stop_where(State::Cancelled, "cancelled", |r| {
            r.ctx.caller == ctx.caller && ids.contains(&r.id)
        });
    }

    /// Ends the runs of every generation but the one that is held. A handoff that waits still holds its generation.
    pub fn fence(self: &Arc<Self>, held: Option<i64>) {
        let held = held.and_then(|g| u64::try_from(g).ok());
        self.stop_where(State::Interrupted, "workspace_changed", |r| {
            Some(r.authority.generation) != held
        });
    }

    /// Ends every run and waits a little for calls in flight to say how they ended.
    pub async fn shutdown(self: &Arc<Self>) {
        self.stopping.store(true, Ordering::Release);
        self.stop_where(State::Interrupted, "shutdown", |_| true);
        let mut rx = self.changes.subscribe();
        let _ = tokio::time::timeout(SHUTDOWN, async {
            while self.runs().iter().any(|r| !r.state().ended()) {
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
        .await;
    }

    /// Whether a run of the caller has not ended.
    pub fn is_open(&self, ctx: &CallCtx, id: &str) -> bool {
        self.own(ctx, id).is_ok_and(|r| !r.state().ended())
    }

    /// Runs that have not ended, as the owner sees them, with the generation each belongs to.
    pub fn open_views(&self) -> Vec<(u64, Value)> {
        self.runs()
            .iter()
            .filter(|r| !r.state().ended())
            .map(|r| (r.authority.generation, r.view(true)))
            .collect()
    }

    /// Every run, newest first, as the owner sees it.
    pub fn views(&self) -> Vec<Value> {
        self.runs().iter().rev().map(|r| r.view(true)).collect()
    }

    /// Cancels a run for the owner and shows it.
    pub fn cancel_run(self: &Arc<Self>, id: &str) -> Option<Value> {
        let run = self.find(id)?;
        run.stop(State::Cancelled, "cancelled");
        self.changed();
        Some(run.view(true))
    }

    /// Makes a call with the identity of a run, past what the model is offered, so tests can exercise the pipeline's
    /// own refusals.
    #[doc(hidden)]
    pub async fn call_as(&self, id: &str, tool: &str, args: Value) -> Result<(), String> {
        let run = self.find(id).ok_or("no such run")?;
        let tools = self.tools.get().ok_or("not attached")?;
        let backend = tools.backend.upgrade().ok_or("stopped")?;
        let snapshot = tools.registry.load();
        let def = snapshot.tool(tool).ok_or("no such tool")?;
        backend
            .call_tool(&run.ctx, def, args)
            .await
            .map(|_| ())
            .map_err(|f| format!("{}: {}", f.code, f.message))
    }

    // ---- MCP tools -----------------------------------------------------------------------------------------------

    /// Runs one `subagent_*` tool.
    pub async fn dispatch(
        self: &Arc<Self>,
        ctx: &CallCtx,
        env: &ExecutionEnvelope,
    ) -> Result<Value, ProtocolError> {
        let id = || env.args.get("runId").and_then(Value::as_str).unwrap_or("");
        let here = env.workspace_identity.as_str();
        match env.tool.as_str() {
            "subagent_start" => {
                let run = self.start(ctx, env)?;
                let mut v = run.view(false);
                let text = run_text(&v);
                v["_task"] = task_view(&run);
                Ok(reply(text, v))
            }
            "subagent_get" => {
                let run = self.own(ctx, id())?;
                let v = seen_from(here, &run, run.detail(false));
                Ok(reply(run_text(&v), v))
            }
            "subagent_cancel" => {
                let run = self.own(ctx, id())?;
                run.stop(State::Cancelled, "cancelled");
                self.changed();
                let v = seen_from(here, &run, run.view(false));
                Ok(reply(run_text(&v), v))
            }
            "subagent_list" => self.list(ctx, &env.args, here),
            "subagent_wait" => self.wait(ctx, &env.args, here).await,
            "subagent_capacity" => {
                let v = self.capacity();
                let text = match v["reason"].as_str() {
                    None => format!(
                        "Subagents are ready: {} of {} running, {} waiting.",
                        v["running"], v["maxRunning"], v["queued"]
                    ),
                    Some(why) => format!("Subagents cannot run now: {why}."),
                };
                Ok(reply(text, v))
            }
            _ => Err(invalid("unknown subagent tool")),
        }
    }

    fn list(&self, ctx: &CallCtx, args: &Value, here: &str) -> Result<Value, ProtocolError> {
        let state = args.get("state").and_then(Value::as_str);
        let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(20);
        let limit = usize::try_from(limit.clamp(1, 50)).unwrap_or(20);
        let mut rows: Vec<Arc<Run>> = self
            .runs()
            .iter()
            .rev()
            .filter(|r| r.ctx.caller == ctx.caller)
            .filter(|r| state.is_none_or(|s| r.state().as_str() == s))
            .cloned()
            .collect();
        // The cursor is the last run shown, so runs that start meanwhile neither repeat nor hide a row.
        if let Some(c) = args.get("cursor").and_then(Value::as_str) {
            let last = self.own(ctx, c).map_err(|_| invalid("unknown cursor"))?;
            let order: Vec<String> = self.runs().iter().rev().map(|r| r.id.clone()).collect();
            let at = |id: &str| order.iter().position(|o| o == id);
            rows.retain(|r| at(&r.id) > at(&last.id));
        }
        let more = rows.len() > limit;
        rows.truncate(limit);
        let next = rows.last().filter(|_| more).map(|r| r.id.clone());
        let views: Vec<Value> = rows
            .iter()
            .map(|r| seen_from(here, r, r.view(false)))
            .collect();
        let text = if views.is_empty() {
            "No subagent runs.".to_owned()
        } else {
            views.iter().map(run_text).collect::<Vec<_>>().join("\n")
        };
        Ok(reply(text, json!({"runs": views, "nextCursor": next})))
    }

    async fn wait(&self, ctx: &CallCtx, args: &Value, here: &str) -> Result<Value, ProtocolError> {
        let ids = args.get("runIds").and_then(Value::as_array);
        let runs = ids
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|id| self.own(ctx, id))
            .collect::<Result<Vec<_>, _>>()?;
        if runs.is_empty() {
            return Err(invalid("runIds is required"));
        }
        let ms = args
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(WAIT_DEFAULT_MS)
            .clamp(1000, WAIT_MAX_MS);
        let mut rx = self.changes.subscribe();
        let any_ended = tokio::time::timeout(Duration::from_millis(ms), async {
            while !runs.iter().any(|r| r.state().ended()) {
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
        .await;
        let mut views: Vec<Value> = runs
            .iter()
            .map(|r| seen_from(here, r, r.detail(false)))
            .collect();
        let text = match views.as_slice() {
            [one] => run_text(one),
            _ => several(&mut views),
        };
        Ok(reply(
            text,
            json!({"runs": views, "timedOut": any_ended.is_err()}),
        ))
    }

    /// `(running, waiting)`.
    fn counts(&self) -> (usize, usize) {
        let runs = self.runs();
        let n = |s: State| runs.iter().filter(|r| r.state() == s).count();
        (n(State::Running), n(State::Queued))
    }

    fn readiness(&self) -> (&'static str, Option<String>) {
        let e = self.api.endpoints();
        if let Some(f) = self.fault.as_ref().or_else(|| e.fault()) {
            return ("fault", Some(f.to_string()));
        }
        let say = |code, m: &str| (code, Some(m.to_owned()));
        if !self.config().enabled {
            say("off", "the owner has not turned subagents on")
        } else if e.doc().endpoints.is_empty() {
            say("no_endpoint", "no model endpoint is configured")
        } else if !e.has_credential() {
            say("no_credential", "no endpoint has a key")
        } else if !e.routable() {
            say("no_route", "no model is routable")
        } else {
            ("ready", None)
        }
    }

    fn capacity(&self) -> Value {
        let cfg = self.config();
        let (running, queued) = self.counts();
        let (state, why) = self.readiness();
        let workloads: Vec<Value> = if state == "ready" {
            request::routes(self.api.endpoints(), cfg.budget)
        } else {
            Vec::new()
        };
        json!({
            "ready": state == "ready",
            "reason": why,
            "running": running, "maxRunning": cfg.max_running,
            "queued": queued, "maxQueued": MAX_QUEUED,
            "scopeCeiling": cfg.scope_ceiling.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
            "budget": cfg.budget.to_json(),
            "workloads": workloads,
        })
    }

    /// An MCP Task request about a run of the caller in the current workspace.
    pub fn task_op(
        self: &Arc<Self>,
        ctx: &CallCtx,
        op: TaskOp,
        id: &str,
        env: &ExecutionEnvelope,
    ) -> Result<Value, ProtocolError> {
        let run = self
            .own(ctx, id)
            .ok()
            .filter(|r| r.authority.workspace_identity == env.workspace_identity)
            .ok_or_else(|| invalid("unknown task"))?;
        Ok(match op {
            TaskOp::Get => task_view(&run),
            TaskOp::Update => json!({}),
            TaskOp::Cancel => {
                run.stop(State::Cancelled, "cancelled");
                self.changed();
                json!({})
            }
        })
    }

    // ---- the owner -----------------------------------------------------------------------------------------------

    /// Whether this service answers an owner request.
    pub fn answers(method: &str) -> bool {
        method.starts_with("subagent.") || ModelApiService::answers(method)
    }

    fn status(&self) -> Value {
        let cfg = self.config();
        let (running, queued) = self.counts();
        let fault = self.fault.as_ref().or_else(|| self.api.endpoints().fault());
        json!({
            "enabled": cfg.enabled,
            "fault": fault.map(StoreFault::code),
            "config": cfg.view(),
            "limits": {"budget": HARD.to_json(), "maxRunning": MAX_RUNNING},
            "readiness": self.readiness().0,
            "running": running, "queued": queued, "maxQueued": MAX_QUEUED,
        })
    }

    /// The patch of a request about the settings, once they can be changed at all.
    fn patch_of<'a>(&self, p: &'a Value, keys: &[&str]) -> Result<&'a Value, ProtocolError> {
        if let Some(f) = &self.fault {
            return Err(ProtocolError::new(
                ErrorCode::Conflict,
                format!("the subagent settings are not used and cannot be changed: {f}"),
            ));
        }
        if p.as_object()
            .is_some_and(|o| o.keys().any(|k| !keys.contains(&k.as_str())))
        {
            return Err(invalid("unknown field"));
        }
        p.get("patch").ok_or_else(|| invalid("patch is required"))
    }

    /// What a change would do now, without making it: the settings it starts from, and the runs it would end. The answer
    /// is what `configure` compares when the owner decided.
    fn review(&self, p: &Value) -> Result<Value, ProtocolError> {
        let patch = self.patch_of(p, &["patch"])?;
        let runs = self.runs();
        let now = self.config();
        let next = patched(&now, patch)?;
        let ends: Vec<Value> = ended_by(&runs, &now, &next)
            .iter()
            .map(|r| json!({"runId": r.id, "title": r.title}))
            .collect();
        Ok(json!({"config": now.view(), "revision": now.revision(), "endsRuns": ends}))
    }

    fn configure(self: &Arc<Self>, p: &Value) -> Result<Value, ProtocolError> {
        let patch = self.patch_of(p, &["patch", "expectedRevision", "expectedRuns"])?;
        let seen = Reviewed::parse(p)?;
        let (ends, reason) = {
            // The runs first, as in `start`: no run is admitted between the comparison and the write.
            let runs = self.runs();
            let mut cfg = self.cfg.write().unwrap_or_else(PoisonError::into_inner);
            if seen.revision.is_some_and(|r| r != cfg.revision()) {
                return Err(ProtocolError::new(
                    ErrorCode::Conflict,
                    "the subagent settings changed since they were read; nothing was changed",
                ));
            }
            let next = patched(&cfg, patch)?;
            let ends = ended_by(&runs, &cfg, &next);
            if let Some(shown) = seen.runs {
                let mut ids: Vec<&str> = ends.iter().map(|r| r.id.as_str()).collect();
                ids.sort_unstable();
                if ids != shown {
                    return Err(ProtocolError::new(
                        ErrorCode::Conflict,
                        "the runs this change ends are not the ones that were reviewed; nothing was changed",
                    ));
                }
            }
            next.save(&self.path).map_err(|_| {
                ProtocolError::new(ErrorCode::Internal, "the settings could not be saved")
            })?;
            let reason = if next.enabled {
                "settings_changed"
            } else {
                "cancelled"
            };
            *cfg = next;
            (ends, reason)
        };
        for r in ends {
            r.stop(State::Cancelled, reason);
        }
        // Also tells the windows and wakes the waits.
        self.pump();
        Ok(self.status())
    }

    /// Ends the running runs that hold a key or header value the owner cleared, replaced or gave another address:
    /// each has its own copy.
    fn end_moved(self: &Arc<Self>, before: &HashMap<(String, String), u64>) {
        let now = self.api.endpoints().held_secrets();
        let gone: Vec<&str> = before
            .iter()
            .filter(|(k, r)| now.get(k) != Some(r))
            .map(|((endpoint, _), _)| endpoint.as_str())
            .collect();
        if gone.is_empty() {
            return;
        }
        self.stop_where(State::Cancelled, "settings_changed", |r| {
            r.state() == State::Running
                && r.options
                    .routes
                    .iter()
                    .any(|to| gone.contains(&to.endpoint.as_str()))
        });
    }

    /// Runs one owner request (window only).
    pub async fn owner(self: &Arc<Self>, method: &str, p: &Value) -> Result<Value, ProtocolError> {
        if ModelApiService::answers(method) {
            let before = self.api.endpoints().held_secrets();
            let out = self.api.owner(method, p).await;
            if out.is_ok() && method != "model.endpoint.list" {
                self.end_moved(&before);
                self.changed();
            }
            return out;
        }
        match method {
            "subagent.status" => Ok(self.status()),
            "subagent.review" => self.review(p),
            "subagent.configure" => self.configure(p),
            "subagent.runs" => Ok(json!({"runs": self.views()})),
            "subagent.run" => p
                .get("runId")
                .and_then(Value::as_str)
                .and_then(|id| self.find(id))
                .map(|r| r.detail(true))
                .ok_or_else(unknown_run),
            "subagent.cancel" => p
                .get("runId")
                .and_then(Value::as_str)
                .and_then(|id| self.cancel_run(id))
                .ok_or_else(unknown_run),
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codemcp_mcp::Era;

    fn run(id: usize, budget: Value) -> Arc<Run> {
        let ctx = CallCtx {
            caller: "me".to_owned(),
            transport: "local".to_owned(),
            era: Era::Modern,
            request_id: "1".to_owned(),
            scopes: None,
            session: None,
            tasks: true,
            mode: McpMode::Direct,
        };
        let authority = RunAuthority {
            run_id: id.to_string(),
            workspace_identity: "w".to_owned(),
            generation: 1,
            scopes: vec![Category::Read],
            policy: None,
        };
        let options = parse_options(Some(&json!({"budget": budget})), HARD);
        Arc::new(Run::new(
            id.to_string(),
            ctx,
            None,
            "t".to_owned(),
            authority,
            options,
            None,
        ))
    }

    #[test]
    fn at_most_so_many_ended_runs_stay_and_those_that_ended_last_do() {
        let mut runs: Vec<Arc<Run>> = (0..100).map(|i| run(i, json!({}))).collect();
        // The first one started worked longest; the second still waits.
        for (i, r) in runs.iter().enumerate().filter(|(i, _)| *i != 1) {
            r.stop(State::Cancelled, "cancelled");
            r.live().finished_ms = Some(if i == 0 { 1_000 } else { i as u64 });
        }
        forget(&mut runs, MAX_ENDED);
        assert_eq!(runs.len(), MAX_ENDED + 1);
        let ids: Vec<&str> = runs.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids[..3], ["0", "1", "37"]);
    }

    #[test]
    fn a_task_is_promised_for_as_long_as_the_run_may_work_and_an_hour_more() {
        const HOUR: u64 = 3_600_000;
        let r = run(0, json!({"maxWallSeconds": 5 * 3600}));
        assert!(task_view(&r)["ttlMs"].as_u64().unwrap() >= 6 * HOUR);
        r.stop(State::Cancelled, "cancelled");
        r.live().finished_ms = Some(r.created_ms + 4 * HOUR);
        assert_eq!(task_view(&r)["ttlMs"], 5 * HOUR);
    }
}
