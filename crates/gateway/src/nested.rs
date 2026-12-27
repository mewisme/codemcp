//! Calls that the code of an `execute` cell makes through the capability bridge.
//!
//! The cell runs in the workspace host's kernel; its `tool.*` helpers ask the host, the host asks the gateway over the
//! window's own authenticated connection (`eval.toolCall`), and the gateway runs the call through the SAME pipeline as a
//! direct MCP call (rate limit, subagent authority, permission mode, review, the person's approval, session grants,
//! dispatch, audit). What this module adds is only the identity of the call and its lifetime:
//!
//! * a **registry of live `execute` operations**, filled when `execute` is dispatched and emptied when it ends, holds the
//!   principal (the parent's own [`CallCtx`], so a subagent's call stays that run's call), the window, the
//!   workspace identity, the activation generation and the deadline. A child takes all of them from there; the cell
//!   never names a principal, an agent, a root or a window;
//! * a child is refused when its parent is unknown, belongs to another window, has ended, or when the lease moved;
//! * a child is cancelled when its parent ends (cancelled, timed out, window gone) and is bounded by the parent's deadline;
//! * `execute` and the eval management tools cannot be called from a cell (no recursion, no waiting cycles).
//!
//! Nothing here takes a lock across an await: the registry is a short critical section, and the wait for the person's
//! approval happens in the ordinary pipeline with no gateway state held.

use codemcp_mcp::CallCtx;
use codemcp_protocol::{ErrorCode, ExecutionEnvelope, ProtocolError};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

/// Tools a cell can never call through the bridge: `execute` itself (a cell waiting on a cell of the same kernel is a
/// deadlock) and the tools that manage eval sessions (a cell could end its own kernel, or inspect its siblings).
pub const BRIDGE_REFUSED: [&str; 6] = [
    "execute",
    // A cell could wait for the ticket of its own call, or for a handoff that waits for the cell.
    crate::wait::WAIT_TOOL,
    "execute_sessions",
    "execute_status",
    "execute_interrupt",
    "execute_reset",
];

/// True for a tool the bridge refuses.
pub fn is_bridge_refused(tool: &str) -> bool {
    BRIDGE_REFUSED.contains(&tool)
}

/// Most nested calls of one cell that may be in flight at once.
pub const MAX_CHILDREN_IN_FLIGHT: usize = 8;
/// Most nested calls one `execute` operation may make in total.
pub const MAX_CHILDREN_TOTAL: u64 = 1000;
/// Most subagents one `execute` operation may start in total, and at most this many of them working at once. An agent a
/// cell started never outlives the call: when the `execute` call ends, the ones still running are cancelled.
pub const MAX_AGENTS_STARTED: u64 = 8;
/// See [`MAX_AGENTS_STARTED`].
pub const MAX_AGENTS_RUNNING: usize = 4;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// One running `execute` operation, as far as nested calls are concerned.
pub struct LiveEval {
    /// Operation id of the `execute` call (the parent of every child).
    pub operation_id: String,
    /// Window the call was dispatched to; children run in this window only.
    pub window: String,
    /// Workspace identity of the call.
    pub workspace: String,
    /// Activation generation of the call.
    pub generation: u64,
    /// The principal's call context, exactly as the parent had it.
    pub ctx: CallCtx,
    /// When the `execute` call ends, in ms since the epoch; a child never outlives it.
    pub deadline_unix_ms: u64,
    ended: watch::Sender<bool>,
    children: Mutex<HashMap<String, watch::Sender<bool>>>,
    total: AtomicU64,
    agent_starts: AtomicU64,
    agents: Mutex<Vec<String>>,
    /// The ticket of the call: a prompt of its code counts as the call waiting for the person.
    pub(crate) ticket: Option<Arc<crate::pending::Ticket>>,
    /// Set when the parent is a `custom__` or `workflow__` call rather than running code.
    pub(crate) composite: Option<CompositeStep>,
    /// The workspace folder the call selected, as (root id, topology of the folder list it was admitted against).
    pub(crate) root: Option<(String, String)>,
}

/// The folder a call names explicitly. A composite names none, so its calls inherit none.
fn selected_root(env: &ExecutionEnvelope) -> Option<(String, String)> {
    env.args.get("root")?;
    let id = crate::roots::selected_id(env)?;
    Some((id.to_owned(), env.roots.as_ref()?.topology.clone()))
}

/// One call a composite makes.
pub(crate) struct CompositeStep {
    /// Exposed name of the composite.
    pub(crate) name: String,
    /// The binding the composite call was admitted with.
    pub(crate) route: Arc<crate::capabilities::Route>,
    /// Operation id of the step, once it was dispatched.
    dispatched: std::sync::OnceLock<String>,
}

/// Waits until the flag turns true or its sender is gone (both mean: stop).
async fn flagged(mut rx: watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

impl LiveEval {
    /// The parent of one call of the composite that runs as `env`: the call is bound to the same window, workspace and
    /// generation, never outlives it and is recorded as its child.
    pub(crate) fn step(
        env: &ExecutionEnvelope,
        ctx: &CallCtx,
        ticket: Option<Arc<crate::pending::Ticket>>,
        name: String,
        route: Arc<crate::capabilities::Route>,
    ) -> Arc<Self> {
        Arc::new(Self {
            operation_id: env.operation_id.clone(),
            window: env.window_instance_id.clone(),
            workspace: env.workspace_identity.clone(),
            generation: env.activation_generation,
            ctx: ctx.clone(),
            deadline_unix_ms: env.deadline_unix_ms,
            ended: watch::channel(false).0,
            children: Mutex::default(),
            total: AtomicU64::new(0),
            agent_starts: AtomicU64::new(0),
            agents: Mutex::default(),
            ticket,
            composite: Some(CompositeStep {
                name,
                route,
                dispatched: std::sync::OnceLock::new(),
            }),
            root: selected_root(env),
        })
    }

    /// Records that the step was dispatched as `operation_id`.
    pub(crate) fn note_dispatched(&self, operation_id: &str) {
        if let Some(c) = &self.composite {
            let _ = c.dispatched.set(operation_id.to_owned());
        }
    }

    /// The operation of a composite's step that was dispatched.
    pub(crate) fn dispatched(&self) -> Option<&str> {
        self.composite
            .as_ref()?
            .dispatched
            .get()
            .map(String::as_str)
    }

    /// Resolves when the parent has ended (or was cancelled).
    pub async fn parent_ended(&self) {
        flagged(self.ended.subscribe()).await;
    }

    /// True once the parent has ended.
    pub fn is_ended(&self) -> bool {
        *self.ended.borrow()
    }

    /// Admits one child. `request_id` is the host's name for the request, used to cancel exactly this child.
    pub fn child(self: &Arc<Self>, request_id: &str) -> Result<Child, ProtocolError> {
        if self.is_ended() {
            return Err(parent_gone());
        }
        if self.total.fetch_add(1, Ordering::SeqCst) >= MAX_CHILDREN_TOTAL {
            return Err(ProtocolError::new(
                ErrorCode::RateLimited,
                "this execute call has made too many tool calls",
            ));
        }
        let (tx, rx) = watch::channel(false);
        {
            let mut g = lock(&self.children);
            if g.len() >= MAX_CHILDREN_IN_FLIGHT {
                return Err(ProtocolError::new(
                    ErrorCode::RateLimited,
                    "too many tool calls of this execute cell are waiting; wait for some to finish",
                ));
            }
            if g.contains_key(request_id) {
                return Err(ProtocolError::new(
                    ErrorCode::InvalidRequest,
                    "this request id is already in use",
                ));
            }
            g.insert(request_id.to_owned(), tx);
        }
        Ok(Child {
            parent: Arc::clone(self),
            request_id: request_id.to_owned(),
            cancelled: rx,
        })
    }

    /// Cancels one child (the cell gave up on it). False when no such child is in flight.
    pub fn cancel_child(&self, request_id: &str) -> bool {
        lock(&self.children)
            .get(request_id)
            .is_some_and(|tx| tx.send(true).is_ok())
    }

    /// Admits one more subagent start (a cell may start at most [`MAX_AGENTS_STARTED`] per `execute` call).
    pub fn reserve_agent_start(&self) -> Result<(), ProtocolError> {
        if self.agent_starts.fetch_add(1, Ordering::SeqCst) >= MAX_AGENTS_STARTED {
            return Err(ProtocolError::new(
                ErrorCode::RateLimited,
                "this execute call has started too many subagents",
            ));
        }
        Ok(())
    }

    /// Remembers a subagent run this call started, so it can be ended with the call.
    pub fn note_agent(&self, id: &str) {
        let mut g = lock(&self.agents);
        if !g.iter().any(|a| a == id) {
            g.push(id.to_owned());
        }
    }

    /// The subagent runs this call started.
    pub fn agents(&self) -> Vec<String> {
        lock(&self.agents).clone()
    }

    /// Children in flight.
    pub fn in_flight(&self) -> usize {
        lock(&self.children).len()
    }
}

/// An admitted child; leaves the parent's table when dropped.
pub struct Child {
    parent: Arc<LiveEval>,
    request_id: String,
    cancelled: watch::Receiver<bool>,
}

impl Child {
    /// Resolves when this child was cancelled.
    pub async fn cancelled(&self) {
        flagged(self.cancelled.clone()).await;
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        lock(&self.parent.children).remove(&self.request_id);
    }
}

/// The error of a call whose parent is not (or no longer) a running eval of the asking window. Unknown, foreign and
/// finished parents are indistinguishable on purpose.
pub fn parent_gone() -> ProtocolError {
    ProtocolError::new(
        ErrorCode::Cancelled,
        "the execute call that made this request is not running (any more)",
    )
}

/// All running `execute` operations of the gateway.
#[derive(Default)]
pub struct LiveEvals {
    map: Mutex<HashMap<String, Arc<LiveEval>>>,
}

impl LiveEvals {
    /// Records a dispatched `execute` call. The returned guard removes it (and cancels its children) when dropped, whatever
    /// the path out.
    pub(crate) fn begin(
        self: &Arc<Self>,
        env: &ExecutionEnvelope,
        ctx: &CallCtx,
        ticket: Option<Arc<crate::pending::Ticket>>,
    ) -> EvalGuard {
        let (ended, _) = watch::channel(false);
        let live = Arc::new(LiveEval {
            operation_id: env.operation_id.clone(),
            window: env.window_instance_id.clone(),
            workspace: env.workspace_identity.clone(),
            generation: env.activation_generation,
            ctx: ctx.clone(),
            deadline_unix_ms: env.deadline_unix_ms,
            ended,
            children: Mutex::new(HashMap::new()),
            total: AtomicU64::new(0),
            agent_starts: AtomicU64::new(0),
            agents: Mutex::new(Vec::new()),
            ticket,
            composite: None,
            root: selected_root(env),
        });
        lock(&self.map).insert(env.operation_id.clone(), live);
        EvalGuard {
            registry: Arc::clone(self),
            operation_id: env.operation_id.clone(),
        }
    }

    /// The live eval `operation_id` belongs to, but only for the window it was dispatched to.
    pub fn find(&self, operation_id: &str, window: &str) -> Result<Arc<LiveEval>, ProtocolError> {
        let live = lock(&self.map).get(operation_id).cloned();
        match live {
            Some(l) if l.window == window && !l.is_ended() => Ok(l),
            _ => Err(parent_gone()),
        }
    }

    /// Number of running `execute` calls.
    pub fn len(&self) -> usize {
        lock(&self.map).len()
    }

    /// True when no `execute` call is running.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Ends the registration of one `execute` call.
pub struct EvalGuard {
    registry: Arc<LiveEvals>,
    operation_id: String,
}

impl EvalGuard {
    /// Ends the call and names the subagent runs it started. The end comes first: a start that is recorded later sees
    /// it and ends its own run, so none is missed.
    pub fn end(self) -> Vec<String> {
        self.close().map(|l| l.agents()).unwrap_or_default()
    }

    fn close(&self) -> Option<Arc<LiveEval>> {
        let live = lock(&self.registry.map).remove(&self.operation_id)?;
        // Not `send`: that keeps the old value when no child is listening.
        live.ended.send_replace(true);
        Some(live)
    }
}

impl Drop for EvalGuard {
    fn drop(&mut self) {
        self.close();
    }
}
