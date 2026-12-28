//! Calls in progress and who made them, so that a call ends with whoever waits for it.
//!
//! Every call has a stop token. It descends from what the call belongs to: the `execute` cell or composite that made it,
//! the subagent run, or the ticket of the request. Ending one of those stops the calls below it, whether they wait for the
//! owner (the question is taken back) or run (their owner, the workspace host or this gateway, is asked to stop them).
//! A client that merely goes away stops nothing; one that cancels its request does.
//!
//! What a call started and left running (a process, a kernel, a browser session) is ended by [`Hub::end_work`].

use crate::access::Ingress;
use crate::backend::sanitize_id;
use crate::hub::Hub;
use codemcp_coordinator::State;
use codemcp_mcp::CallCtx;
use codemcp_protocol::{Category, ErrorCode, ExecutionEnvelope, ProtocolError};
use codemcp_upstream::CancellationToken;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tokio::sync::watch;

/// How often a stop that was not followed by the end of the call is repeated: the first may overtake the call itself.
const REPEAT_STOP: Duration = Duration::from_millis(500);
/// How long the end of resources waits for calls that may still be starting one.
const CALLS_END: Duration = Duration::from_secs(10);
/// Time the workspace host gets to end what it runs for somebody.
const HOST_END_MS: u64 = 25_000;

/// Whose work ends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Worker {
    /// A principal, with its subagent runs.
    Principal(String),
    /// Every principal whose id starts with this.
    Prefix(String),
    /// Whoever came in this way.
    Ingress(Ingress),
    /// One subagent run of a principal.
    Run {
        principal: String,
        id: String,
        generation: u64,
        /// It reported its result: the processes it started are then its caller's, who can see and stop them.
        completed: bool,
    },
}

impl Worker {
    /// Whether what `principal` did over `transport` (in subagent run `run`) is this one's.
    pub(crate) fn owns(&self, principal: &str, transport: &str, run: Option<&str>) -> bool {
        match self {
            Self::Principal(p) => p == principal,
            Self::Prefix(p) => principal.starts_with(p.as_str()),
            Self::Ingress(i) => transport == i.transport(),
            Self::Run {
                principal: p, id, ..
            } => p == principal && run == Some(id),
        }
    }

    /// The same for what is recorded under its owner's id alone: an MCP session, or a browser session, which knows it by
    /// its cleaned id. Never one of a run, which is its principal's.
    pub(crate) fn owns_id(&self, owner: &str) -> bool {
        let id = |s: &str| sanitize_id(s, "caller");
        match self {
            Self::Principal(p) => id(p) == id(owner),
            Self::Prefix(p) => id(owner).starts_with(&id(p)),
            Self::Ingress(i) => i.principals().owns_id(owner),
            Self::Run { .. } => false,
        }
    }

    fn host_args(&self) -> Value {
        let id = |s: &str| sanitize_id(s, "caller");
        match self {
            Self::Principal(p) => json!({"caller": id(p)}),
            Self::Prefix(p) => json!({"callerPrefix": id(p)}),
            Self::Ingress(i) => i.principals().host_args(),
            Self::Run {
                principal,
                id: run,
                completed,
                ..
            } => json!({"caller": id(principal), "agentId": run, "keepProcesses": completed}),
        }
    }
}

struct Call {
    seq: u64,
    principal: String,
    transport: String,
    session: Option<String>,
    request_id: String,
    run: Option<String>,
    stop: CancellationToken,
}

impl Call {
    fn of(&self, who: &Worker) -> bool {
        who.owns(&self.principal, &self.transport, self.run.as_deref())
    }
}

#[derive(Default)]
struct Table {
    seq: u64,
    open: Vec<Call>,
}

/// All calls in progress.
#[derive(Default)]
pub(crate) struct Calls {
    table: Mutex<Table>,
    left: watch::Sender<()>,
}

/// One call in progress; forgotten when dropped.
pub(crate) struct OpenCall {
    all: Arc<Calls>,
    seq: u64,
}

impl Drop for OpenCall {
    fn drop(&mut self) {
        self.all.table().open.retain(|c| c.seq != self.seq);
        self.all.left.send_replace(());
    }
}

impl Calls {
    fn table(&self) -> MutexGuard<'_, Table> {
        self.table.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Records a call until the guard is dropped.
    pub fn open(
        self: &Arc<Self>,
        ctx: &CallCtx,
        run: Option<&str>,
        stop: &CancellationToken,
    ) -> OpenCall {
        let mut t = self.table();
        t.seq += 1;
        let seq = t.seq;
        t.open.push(Call {
            seq,
            principal: ctx.caller.clone(),
            transport: ctx.transport.clone(),
            session: ctx.session.clone(),
            request_id: ctx.request_id.clone(),
            run: run.map(str::to_owned),
            stop: stop.clone(),
        });
        OpenCall {
            all: Arc::clone(self),
            seq,
        }
    }

    fn stop_where(&self, which: impl Fn(&Call) -> bool) {
        // Cancelled outside the lock: waking a waiter may drop its guard.
        let hit: Vec<CancellationToken> = self
            .table()
            .open
            .iter()
            .filter(|c| which(c))
            .map(|c| c.stop.clone())
            .collect();
        for stop in hit {
            stop.cancel();
        }
    }

    /// The client cancelled a request of its session.
    pub fn cancel_request(&self, principal: &str, session: &str, request_id: &str) {
        self.stop_where(|c| {
            c.principal == principal
                && c.session.as_deref() == Some(session)
                && c.request_id == request_id
        });
    }

    /// Resolves when `who` has no call in progress, at the latest after `limit`.
    async fn ended(&self, who: &Worker, limit: Duration) {
        let mut left = self.left.subscribe();
        let _ = tokio::time::timeout(limit, async {
            loop {
                left.borrow_and_update();
                let busy = self.table().open.iter().any(|c| c.of(who));
                if !busy || left.changed().await.is_err() {
                    return;
                }
            }
        })
        .await;
    }
}

/// The error of a call that was stopped before it left the gateway.
pub(crate) fn cancelled_before_it_ran() -> ProtocolError {
    ProtocolError::new(
        ErrorCode::Cancelled,
        "this call was cancelled before it ran; nothing ran",
    )
}

impl Hub {
    /// Asks whoever runs an operation to stop it: this gateway for its own tools, else the workspace host.
    pub(crate) async fn stop_operation(
        self: &Arc<Self>,
        window: &str,
        generation: u64,
        operation: &str,
    ) {
        if !self.ops.cancel_local(operation) {
            let _ = self
                .request_window(
                    window,
                    "host.cancel",
                    json!({"operationId": operation, "generation": generation}),
                    Duration::from_secs(5),
                )
                .await;
        }
    }

    /// Runs the dispatched operation of `env` to its end. When `stop` fires it is asked to stop until it says how it ended;
    /// its own deadline still bounds it.
    pub(crate) async fn until_ended<T>(
        self: &Arc<Self>,
        env: &ExecutionEnvelope,
        stop: &CancellationToken,
        work: impl Future<Output = T>,
    ) -> T {
        let mut work = std::pin::pin!(work);
        tokio::select! {
            biased;
            r = &mut work => return r,
            () = stop.cancelled() => {}
        }
        let _ = self.lock().coord.set_cancel_requested(&env.operation_id);
        loop {
            let again = async {
                self.stop_operation(
                    &env.window_instance_id,
                    env.activation_generation,
                    &env.operation_id,
                )
                .await;
                tokio::time::sleep(REPEAT_STOP).await;
            };
            tokio::select! {
                r = &mut work => return r,
                () = again => {}
            }
        }
    }

    /// Ends everything `who` has running: calls now, and what they left running as soon as they have ended.
    pub(crate) fn end_work(self: &Arc<Self>, who: Worker) {
        self.calls.stop_where(|c| c.of(&who));
        let hub = Arc::clone(self);
        tokio::spawn(async move { hub.end_resources(&who).await });
    }

    async fn end_resources(self: &Arc<Self>, who: &Worker) {
        let mut moves = self.lease_moves();
        let generation = match who {
            Worker::Run { generation, .. } => i64::try_from(*generation).ok(),
            _ => self.held_generation(),
        };
        self.calls.ended(who, CALLS_END).await;
        for b in self.browser.summaries() {
            if who.owns_id(&b.owner) {
                self.browser.close(&b.owner, &b.id).await;
            }
        }
        // While a handoff waits the host takes no request. When the lease really moves it ends everything by itself.
        loop {
            moves.borrow_and_update();
            match self.running_lease() {
                Some(l) if Some(l.generation) == generation => {
                    if l.state == State::Active {
                        break;
                    }
                }
                _ => return,
            }
            if moves.changed().await.is_err() {
                return;
            }
        }
        // What could not be ended, or proven to have ended, stays listed at Operations. It counts as a read, because it
        // must neither hold a handoff nor leave the workspace blocked when the window closes meanwhile: the host then ends
        // everything anyway.
        let _ = self
            .internal_call(
                "operations_end",
                Category::Read,
                who.host_args(),
                HOST_END_MS,
            )
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_belongs_to_its_principal_and_a_run_only_to_itself() {
        let all = Worker::Principal("access:a@b.c".into());
        assert!(all.owns("access:a@b.c", "", None) && all.owns("access:a@b.c", "", Some("sub-1")));
        assert!(!all.owns("access:a@b.cd", "", None) && !all.owns("access:a_b.c", "", None));
        // A browser session has the cleaned id.
        assert!(all.owns_id("access:a_b.c") && !all.owns_id("access:a_b.cd"));
        let grants = Worker::Prefix("oauth:".into());
        assert!(grants.owns("oauth:x", "", None) && !grants.owns("token:x", "", None));
        let run = Worker::Run {
            principal: "p".into(),
            id: "sub-1".into(),
            generation: 1,
            completed: false,
        };
        assert!(run.owns("p", "", Some("sub-1")) && !run.owns_id("p"));
        assert!(!run.owns("p", "", None) && !run.owns("p", "", Some("sub-2")));
        assert!(!run.owns("q", "", Some("sub-1")));
    }

    #[test]
    fn an_ingress_owns_every_call_that_came_in_and_the_ids_only_it_gives() {
        let local = Worker::Ingress(Ingress::Local);
        assert!(local.owns("local-token", "local-http", None));
        assert!(local.owns("token:x", "local-http", Some("sub-1")));
        assert!(!local.owns("token:x", "cloudflare-named", None));
        assert!(local.owns_id("local-token") && local.owns_id("local-none"));
        assert!(!local.owns_id("token:x"));
        assert_eq!(local.host_args(), json!({"callerPrefix": "local-"}));
    }
}
