//! `custom__` and `workflow__` definitions: how they become published tools and how one call of a target is made.
//!
//! A composite has no execution authority of its own. Publishing one only needs the owner's trust of its exact
//! definition; every call it makes goes through [`HubBackend::run_with`](crate::backend::HubBackend), so scopes, plan
//! mode, the permission mode, approvals, the journal and the trace decide each step as they would a direct call.

use super::{Active, Failure, Route, Trust, TrustStore, WindowSnapshot, clip};
use crate::backend::HubBackend;
use crate::hub::{Hub, now_ms};
use crate::nested::{LiveEval, is_bridge_refused};
use crate::pending::Ticket;
use codemcp_capability_config::{
    CustomTool, MAX_TIMEOUT_MS, Resolved, Scope, ServerState, Template, Workflow, render_arguments,
};
use codemcp_mcp::{BoxFuture, CallCtx, Publication, RegistryHandle, ToolDef, is_dynamic_name};
use codemcp_protocol::{Category, ErrorCode, ExecutionEnvelope, ProtocolError};
use codemcp_upstream::CancellationToken;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// What a composite does when called.
pub(crate) enum Body {
    Custom(CustomTool),
    Workflow(Workflow),
}

impl Body {
    pub(crate) fn origin(&self) -> &'static str {
        match self {
            Body::Custom(_) => "custom",
            Body::Workflow(_) => "workflow",
        }
    }
}

/// The binding of a `custom__` or `workflow__` tool.
pub(crate) struct Composite {
    pub(crate) name: String,
    pub(crate) body: Body,
    pub(crate) scope: &'static str,
    pub(crate) definition_digest: String,
    pub(crate) schema_digest: String,
    /// The tools it calls, as they were when it was published: name, binding and category.
    pub(crate) targets: Vec<(String, String, Category)>,
    pub(crate) workspace: String,
    pub(crate) lease_generation: u64,
    pub(crate) timeout_ms: u64,
    /// Some step reads or writes something whose content must not be traced.
    pub(crate) sensitive: bool,
}

/// The name a definition is published under. A folder's definition of a name that several definitions
/// carry is suffixed with that folder, so the name keeps meaning the same project after a reorder.
pub(super) fn exposed_name<T>(
    prefix: &str,
    r: &Resolved<T>,
    list: &[Resolved<T>],
    folders: &[String],
) -> String {
    let exposed = format!("{prefix}{}", r.name);
    match r.root {
        Some(root) if list.iter().filter(|o| o.name == r.name).count() > 1 => {
            let folder = folders
                .get(root as usize)
                .map_or_else(|| root.to_string(), Clone::clone);
            format!("{exposed}-r{folder}")
        }
        _ => exposed,
    }
}

/// A composite may not reach another composite, agents, code execution or the gateway's own waiting tools.
fn refused_target(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("custom__")
        || lower.starts_with("workflow__")
        || lower.starts_with("agent_")
        || lower == "eval"
        || lower.starts_with("eval_")
        || is_bridge_refused(&lower)
        || crate::managed_authority::is_child_tool(&lower)
}

/// The order categories restrict a caller in: the wrapper is as restricted as its most restricted target.
fn risk(c: Category) -> u8 {
    match c {
        Category::Read => 0,
        Category::Write => 1,
        Category::Execute => 2,
        Category::Network => 3,
        Category::Control => 4,
    }
}

/// One definition that may become a tool.
struct Candidate<'a> {
    exposed: String,
    source: Scope,
    root: Option<u32>,
    digest: &'a str,
    path: &'a str,
    description: &'a str,
    input_schema: &'a Value,
    calls: Vec<(&'a str, &'a Template)>,
    timeout_ms: Option<u64>,
    body: Body,
}

/// The usable definitions with the names they are published under, which are decided by every definition
/// of the list so that enabling one never renames another.
fn effective<'a, T>(
    prefix: &'static str,
    list: &'a [Resolved<T>],
    folders: &'a [String],
) -> impl Iterator<Item = (String, &'a Resolved<T>, &'a T)> {
    list.iter().filter_map(move |r| {
        let exposed = exposed_name(prefix, r, list, folders);
        let value = r.value.as_ref()?;
        (r.state == ServerState::Effective).then_some((exposed, r, value))
    })
}

fn candidates(snap: &WindowSnapshot) -> Vec<Candidate<'_>> {
    let mut out = Vec::new();
    for (exposed, r, v) in effective("custom__", &snap.resolution.tools, &snap.folders) {
        out.push(Candidate {
            exposed,
            source: r.source.scope,
            root: r.root,
            digest: &r.digest,
            path: &r.source.path,
            description: &v.description,
            input_schema: &v.input_schema,
            calls: vec![(&v.tool, &v.arguments)],
            timeout_ms: v.timeout_ms,
            body: Body::Custom(v.clone()),
        });
    }
    for (exposed, r, v) in effective("workflow__", &snap.resolution.workflows, &snap.folders) {
        out.push(Candidate {
            exposed,
            source: r.source.scope,
            root: r.root,
            digest: &r.digest,
            path: &r.source.path,
            description: &v.description,
            input_schema: &v.input_schema,
            calls: v
                .steps
                .iter()
                .map(|s| (s.tool.as_str(), &s.arguments))
                .collect(),
            timeout_ms: v.timeout_ms,
            body: Body::Workflow(v.clone()),
        });
    }
    out
}

/// Adds the trusted composites of `snap` whose targets exist to what is being published, and says why the others are
/// missing. `defs` and `routes` hold the upstream tools of this publication.
#[allow(clippy::too_many_arguments)]
pub(super) fn publish(
    trust: &TrustStore,
    registry: &RegistryHandle,
    snap: &WindowSnapshot,
    active: &Active,
    defs: &mut Vec<ToolDef>,
    routes: &mut HashMap<String, Arc<Route>>,
    problems: &mut Vec<Value>,
) {
    if snap.resolution.tools.is_empty() && snap.resolution.workflows.is_empty() {
        return;
    }
    let upstream: HashMap<String, (Category, String)> = defs
        .iter()
        .filter_map(|d| {
            let route = routes.get(&*d.name)?;
            Some((d.name.to_string(), (d.category, route.identity())))
        })
        .collect();
    let catalogue = registry.load();
    for c in candidates(snap) {
        let mut targets = Vec::with_capacity(c.calls.len());
        let mut sensitive = false;
        let mut missing = None;
        for (tool, arguments) in &c.calls {
            let found = if refused_target(tool) {
                None
            } else if is_dynamic_name(tool) {
                upstream.get(*tool).cloned()
            } else {
                catalogue
                    .tool(tool)
                    .map(|t| (t.category, (*tool).to_owned()))
            };
            let Some((category, identity)) = found else {
                missing = Some(*tool);
                break;
            };
            sensitive |= crate::browser_tools::carries_secrets(tool)
                || codemcp_trace::redact::touches_sensitive_path(&arguments.0);
            targets.push(((*tool).to_owned(), identity, category));
        }
        if let Some(tool) = missing {
            problems.push(json!({"severity": "warning", "code": "missingReference", "path": c.path,
                "message": format!("`{}` is not offered: the tool `{tool}` is not available to it", c.exposed)}));
            continue;
        }
        let root = c
            .root
            .and_then(|r| super::root_path(&snap.roots, r))
            .unwrap_or("");
        let key = super::trust::key(c.source, &active.workspace, root, &c.exposed);
        if !snap.trusted || trust.status(&key, c.digest) != Trust::Trusted {
            continue;
        }
        let category = targets
            .iter()
            .map(|t| t.2)
            .max_by_key(|c| risk(*c))
            .unwrap_or(Category::Read);
        let kind = match c.body {
            Body::Custom(_) => "Custom tool",
            Body::Workflow(_) => "Workflow",
        };
        defs.push(ToolDef {
            name: c.exposed.clone().into(),
            title: c.exposed.clone().into(),
            description: format!(
                "[{kind} from the {} capability files] {}",
                super::scope_label(c.source),
                clip(c.description, super::MAX_DESCRIPTION)
            )
            .into(),
            input_schema: c.input_schema.clone(),
            category,
        });
        routes.insert(
            c.exposed.clone(),
            Arc::new(Route::Composite(Composite {
                name: c.exposed,
                body: c.body,
                scope: super::scope_label(c.source),
                definition_digest: c.digest.to_owned(),
                schema_digest: super::route::schema_digest(c.input_schema),
                targets,
                workspace: active.workspace.clone(),
                lease_generation: active.generation,
                timeout_ms: c.timeout_ms.unwrap_or(MAX_TIMEOUT_MS).min(MAX_TIMEOUT_MS),
                sensitive,
            })),
        );
    }
}

/// Publishes `defs`. A composite whose target (or itself) the registry refused is withdrawn and reported.
pub(super) fn register(
    registry: &RegistryHandle,
    defs: Vec<ToolDef>,
    routes: &mut HashMap<String, Arc<Route>>,
    problems: &mut Vec<Value>,
) -> Publication {
    if !routes.values().any(|r| matches!(**r, Route::Composite(_))) {
        return registry.publish(defs);
    }
    let first = registry.publish(defs.clone());
    let refused: HashSet<&str> = first.rejected.iter().map(|(n, _)| n.as_str()).collect();
    let orphans: HashSet<String> = routes
        .values()
        .filter_map(|r| match &**r {
            Route::Composite(c) => (refused.contains(c.name.as_str())
                || c.targets.iter().any(|t| refused.contains(t.0.as_str())))
            .then(|| c.name.clone()),
            Route::Upstream(_) => None,
        })
        .collect();
    if orphans.is_empty() {
        return first;
    }
    for name in &orphans {
        problems.push(json!({"severity": "warning", "code": "invalidValue", "path": "",
            "message": format!("`{name}` is not offered: its schema or a tool it calls cannot be offered")}));
        routes.remove(name);
    }
    registry.publish(
        defs.into_iter()
            .filter(|d| !orphans.contains(&*d.name))
            .collect(),
    )
}

/// What the request that makes a composite call is tied to.
pub(crate) struct Link {
    pub(crate) ticket: Option<Arc<Ticket>>,
    /// The `execute` whose code makes the call.
    pub(crate) outer: Option<Arc<LiveEval>>,
    /// Cancelled when the request that waits for the answer is dropped.
    pub(crate) gone: CancellationToken,
    /// Set when a call of the run handled content that must not be traced.
    pub(crate) withheld: Arc<AtomicBool>,
}

/// One running composite call: what every call it makes is bound to.
pub(super) struct Run {
    backend: Arc<HubBackend>,
    ctx: CallCtx,
    route: Arc<Route>,
    pub(super) env: ExecutionEnvelope,
    ticket: Option<Arc<Ticket>>,
    withheld: Arc<AtomicBool>,
}

impl Run {
    fn composite(&self) -> &Composite {
        match &*self.route {
            Route::Composite(c) => c,
            Route::Upstream(_) => unreachable!("only composite routes are run"),
        }
    }
}

/// How one call of a target ended.
pub(super) struct Called {
    pub(super) result: Result<Value, ProtocolError>,
    /// It was sent, it may have had its effect, and what happened is not known. It is never repeated.
    pub(super) unknown: bool,
}

impl Called {
    pub(super) fn refused(error: ProtocolError) -> Self {
        Self {
            result: Err(error),
            unknown: false,
        }
    }
}

pub(super) fn cancelled_before_dispatch() -> ProtocolError {
    ProtocolError::new(ErrorCode::Cancelled, "cancelled before it ran")
}

async fn stop(hub: &Arc<Hub>, env: &ExecutionEnvelope, operation: &str) {
    if !hub.ops.cancel_local(operation) {
        let _ = hub
            .request_window(
                &env.window_instance_id,
                "host.cancel",
                json!({"operationId": operation, "generation": env.activation_generation}),
                Duration::from_secs(5),
            )
            .await;
    }
}

/// Makes one call of a composite through the ordinary pipeline, as a child of the composite's operation.
pub(super) async fn call_target(
    run: &Run,
    step: &str,
    name: &str,
    mut args: Value,
    cancel: &CancellationToken,
) -> Called {
    if cancel.is_cancelled() {
        return Called::refused(cancelled_before_dispatch());
    }
    let hub = &run.backend.hub;
    // Trust, definition and targets are still the ones this call was admitted with.
    if let Err(e) = hub
        .capabilities
        .ensure_current(&run.composite().name, &run.route)
    {
        return Called::refused(e);
    }
    let registry = run.backend.registry.load();
    let Some(tool) = registry.tool(name) else {
        return Called::refused(ProtocolError::new(
            ErrorCode::UnsupportedCapability,
            format!("the tool `{name}` is not available"),
        ));
    };
    crate::tools::normalize_provider_alias(name, &mut args);
    // The run's report repeats what its calls answered.
    if crate::backend::withholds(name, &args) {
        run.withheld.store(true, Ordering::Relaxed);
    }
    if let Err(m) = registry.validate(name, &args) {
        return Called::refused(ProtocolError::new(
            ErrorCode::InvalidRequest,
            format!("invalid arguments for `{name}`: {m}"),
        ));
    }
    let mut ctx = run.ctx.clone();
    ctx.request_id = format!("{}.{step}", run.env.operation_id);
    let live = LiveEval::step(
        &run.env,
        &ctx,
        run.ticket.clone(),
        run.composite().name.clone(),
        Arc::clone(&run.route),
    );
    let mut call =
        Box::pin(
            run.backend
                .run_with(&ctx, tool, args, Some(&live), run.ticket.as_ref()),
        );
    let result = tokio::select! {
        biased;
        r = &mut call => r,
        () = cancel.cancelled() => {
            // Not dispatched yet: dropping the call withdraws its prompt and nothing ran.
            let Some(operation) = live.dispatched() else {
                return Called::refused(cancelled_before_dispatch());
            };
            loop {
                tokio::select! {
                    r = &mut call => break r,
                    () = async {
                        stop(hub, &run.env, operation).await;
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    } => {}
                }
            }
        }
    };
    let unknown = tool.category.is_effectful()
        && live.dispatched().is_some()
        && result.as_ref().is_err_and(|e| {
            matches!(
                e.code,
                ErrorCode::RemoteDisconnected | ErrorCode::DeadlineExceeded
            ) || (e.code == ErrorCode::TransportUnavailable && !tool.is_dynamic())
        });
    let result = result.map(|mut v| {
        // Only the upstream's own failure flag means something; a host's task handle stays with the host.
        if !tool.is_dynamic()
            && let Some(o) = v.as_object_mut()
        {
            o.remove("isError");
            if let Some(s) = o
                .get_mut("structuredContent")
                .and_then(Value::as_object_mut)
            {
                s.remove("_task");
            }
        }
        v
    });
    Called { result, unknown }
}

/// Whether the run's time is up, within a timer's granularity: a step's own wait ends at the same moment and can report
/// it before the run's stop fires.
pub(super) fn expired(env: &ExecutionEnvelope) -> bool {
    now_ms().saturating_add(10) >= env.deadline_unix_ms
}

/// The error of a run that was stopped or ran out of time.
pub(super) fn interrupted(env: &ExecutionEnvelope, unknown: bool, detail: &str) -> Failure {
    let (code, what) = if unknown {
        (ErrorCode::RemoteDisconnected, "was interrupted")
    } else if expired(env) {
        (ErrorCode::DeadlineExceeded, "ran out of time")
    } else {
        (ErrorCode::Cancelled, "was cancelled")
    };
    let warning = if unknown {
        "; a call may have taken effect: check before repeating it"
    } else {
        ""
    };
    Failure {
        error: ProtocolError::new(code, format!("the run {what}{warning}{detail}")),
        unknown,
        auth: false,
    }
}

async fn custom(
    run: &Run,
    tool: &CustomTool,
    args: &Map<String, Value>,
    cancel: &CancellationToken,
) -> Result<Value, Failure> {
    let rendered =
        render_arguments(&tool.arguments, args, &BTreeMap::new()).map_err(|e| Failure {
            error: ProtocolError::new(ErrorCode::InvalidRequest, e.to_string()),
            unknown: false,
            auth: false,
        })?;
    let called = call_target(run, "call", &tool.tool, Value::Object(rendered), cancel).await;
    match called.result {
        Ok(v) => Ok(v),
        Err(_) if cancel.is_cancelled() => Err(interrupted(&run.env, called.unknown, "")),
        Err(error) => Err(Failure {
            error,
            unknown: called.unknown,
            auth: false,
        }),
    }
}

/// Runs a composite call that was admitted: under `cancel` (deadline and the person's stop) and what `link` ties it to:
/// the life of the `execute` call for a call made by code, else the caller's ticket, else the request itself.
pub(crate) fn run(
    backend: Arc<HubBackend>,
    ctx: CallCtx,
    env: ExecutionEnvelope,
    route: Arc<Route>,
    link: Link,
    cancel: CancellationToken,
) -> BoxFuture<'static, Result<Value, Failure>> {
    Box::pin(async move {
        let Link {
            ticket,
            outer,
            gone,
            withheld,
        } = link;
        let run = Arc::new(Run {
            backend,
            ctx,
            route,
            env,
            ticket,
            withheld,
        });
        let body = async {
            let empty = Map::new();
            let args = run.env.args.as_object().unwrap_or(&empty);
            match &run.composite().body {
                Body::Custom(tool) => custom(&run, tool, args, &cancel).await,
                Body::Workflow(w) => super::workflow::execute(&run, w, args, &cancel).await,
            }
        };
        let abandoned = async {
            // A call made by code follows its cell; a direct one, the request the client may cancel.
            match (&outer, &run.ticket) {
                (Some(p), _) => p.parent_ended().await,
                (None, Some(t)) => t.cancelled().await,
                (None, None) => gone.cancelled().await,
            }
        };
        let mut body = std::pin::pin!(body);
        tokio::select! {
            r = &mut body => r,
            () = abandoned => {
                cancel.cancel();
                body.await
            }
        }
    })
}

impl super::Capabilities {
    /// Whether the published tool `name` handles content that must not be traced.
    pub(crate) fn sensitive(&self, name: &str) -> bool {
        matches!(
            self.lock().routes.get(name).map(|r| &**r),
            Some(Route::Composite(c)) if c.sensitive
        )
    }
}
