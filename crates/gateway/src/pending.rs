//! Calls that wait for a person, and commands that run longer than a client waits.
//!
//! A command or cell that still runs when its request has been open for [`crate::Config::run_inline`] is answered the same
//! way as one that waits for a person: it keeps running under its ticket, which `wait` (action `call`) follows and
//! `process_cancel` stops. It stays one operation of the gateway: journal, audit and the calls of its code are unchanged.
//!
//! MCP clients give up on a tool call after a time of their own (often a minute), which is shorter than a person needs
//! to answer a prompt. So a call that waits for a decision is not tied to the request that made it: after a short wait
//! the request is answered with a **ticket**, the call stays with the gateway, runs once when it is approved, and its
//! caller collects the result with `wait` (in code mode through `execute`, like every native tool).
//!
//! * A ticket belongs to its principal (and, for a subagent, to that run). Another caller's id looks unknown.
//! * Repeating the same call while its ticket is open, or before its result was collected, returns the same ticket: the
//!   action never runs twice because a client retried. That includes a call that asked nobody and whose client went away
//!   while it ran, but not one the client cancelled.
//! * Tickets live in memory only. After a restart an id is unknown and its caller is told to check the effect.

use crate::hub::now_ms;
use crate::wait::{approval_call, running_call};
use codemcp_mcp::{McpMode, is_dynamic_name};
use codemcp_protocol::{ErrorCode, ExecutionEnvelope, ProtocolError};
use codemcp_upstream::CancellationToken;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::watch;

/// Open tickets of one owner; the calls beyond it wait inside their request, as if there were no tickets.
const MAX_OPEN: usize = 8;
/// How long a finished ticket can still be collected.
const RETAIN: Duration = Duration::from_secs(600);
/// How long a stop waits for the call to end before it answers that it is still running.
const STOP_WAIT: Duration = Duration::from_secs(10);
/// Bytes of finished results kept over all tickets; the oldest go first.
const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;

/// Who may see a ticket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Owner {
    pub principal: String,
    /// The subagent run that made the call.
    pub agent: Option<(String, i64)>,
}

/// What makes two calls the same call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Key {
    /// What a dynamic tool was bound to; a call of another binding is another call.
    pub route: Option<String>,
    pub args: String,
    pub workspace: Option<String>,
    pub generation: i64,
}

/// Where a dispatched call runs.
#[derive(Debug, Clone)]
pub(crate) struct Run {
    pub window: String,
    pub generation: u64,
    pub operation: String,
    /// The deadline of the operation, ms since the epoch.
    ends_by: u64,
}

/// What the person decides.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    /// A tool call; it runs when approved.
    Tool,
    /// Moving a connection to the active workspace; nothing runs afterwards.
    Rebind,
}

#[derive(Default)]
struct St {
    /// Prompts open right now.
    waiting: usize,
    since: Option<Instant>,
    /// Time spent waiting in earlier prompts of the same call.
    waited: Duration,
    /// The caller was given the id, or its request is gone: only `wait` can deliver the result now.
    detached: bool,
    /// The call left the gateway, to here.
    run: Option<Run>,
    /// Its request was answered because it ran long, not because of a person: `wait` follows it with action `call`.
    long: bool,
    /// That answer left: cancelling the request no longer touches the call.
    answered_long: bool,
    expired: bool,
    collected: bool,
    outcome: Option<Result<Value, ProtocolError>>,
    finished: Option<Instant>,
    bytes: usize,
}

/// One call (or one connection move) that waits, or waited, for a person.
pub(crate) struct Ticket {
    pub id: String,
    pub owner: Owner,
    transport: String,
    pub kind: Kind,
    pub tool: String,
    key: Option<Key>,
    session: Option<String>,
    request_id: String,
    expires_ms: AtomicU64,
    created: Instant,
    st: Mutex<St>,
    changed: watch::Sender<()>,
    /// Stops the call; the stop tokens of all it does descend from it.
    pub cancel: CancellationToken,
}

/// Whether the finished call of a tool reports its own failure. In what a native tool returns the flag means nothing.
pub(crate) fn tool_failed(tool: &str, result: &Value) -> bool {
    is_dynamic_name(tool) && result.get("isError") == Some(&Value::Bool(true))
}

/// Marks a prompt of the ticket's call as open until dropped.
pub(crate) struct Waiting<'a>(&'a Ticket);

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        {
            let mut s = self.0.st();
            s.waiting = s.waiting.saturating_sub(1);
            if s.waiting == 0
                && let Some(t) = s.since.take()
            {
                s.waited += t.elapsed();
            }
        }
        self.0.changed.send_replace(());
    }
}

impl Ticket {
    fn st(&self) -> MutexGuard<'_, St> {
        self.st.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A prompt that stays open until `expires_ms` was put in front of the person.
    pub fn waiting(&self, expires_ms: u64) -> Waiting<'_> {
        self.expires_ms.store(expires_ms, Ordering::Relaxed);
        {
            let mut s = self.st();
            s.waiting += 1;
            s.since.get_or_insert_with(Instant::now);
        }
        self.changed.send_replace(());
        Waiting(self)
    }

    /// The call left the gateway.
    pub fn dispatched(&self, env: &ExecutionEnvelope) {
        self.st().run = Some(Run {
            window: env.window_instance_id.clone(),
            generation: env.activation_generation,
            operation: env.operation_id.clone(),
            ends_by: env.deadline_unix_ms,
        });
        self.changed.send_replace(());
    }

    /// Where the call runs, while it does.
    pub fn running(&self) -> Option<Run> {
        let s = self.st();
        s.outcome.is_none().then(|| s.run.clone()).flatten()
    }

    /// Resolves once the call runs and its request is `after` old.
    pub async fn ran_over(&self, after: Duration) {
        tokio::time::sleep(after.saturating_sub(self.created.elapsed())).await;
        let mut rx = self.changed.subscribe();
        loop {
            rx.borrow_and_update();
            if self.st().run.is_some() {
                return;
            }
            // The sender lives in `self`, so this cannot fail.
            let _ = rx.changed().await;
        }
    }

    /// The request is answered because the call ran long.
    pub fn mark_long(&self) {
        self.st().long = true;
    }

    /// The answer that says the call runs on is being returned.
    pub fn answered_long(&self) {
        self.st().answered_long = true;
    }

    /// Whether the call goes on without its request: it was put in front of a person, or it runs.
    pub fn outlives_request(&self) -> bool {
        let s = self.st();
        s.run.is_some() || s.waiting > 0 || s.waited > Duration::ZERO
    }

    /// Takes the outcome of a call that ended inside its request.
    pub fn take(&self) -> Option<Result<Value, ProtocolError>> {
        self.st().outcome.take()
    }

    /// The prompt of the call itself ran out (as opposed to being denied).
    pub fn expired(&self) {
        self.st().expired = true;
    }

    /// Resolves once the call is waiting for a person and has done so for `limit` in total.
    pub async fn overdue(&self, limit: Duration) {
        let mut rx = self.changed.subscribe();
        loop {
            rx.borrow_and_update();
            let left = {
                let s = self.st();
                s.since
                    .map(|t| limit.saturating_sub(s.waited + t.elapsed()))
            };
            match left {
                Some(d) if d.is_zero() => return,
                Some(d) => {
                    let _ = tokio::time::timeout(d, rx.changed()).await;
                }
                None => {
                    let _ = rx.changed().await;
                }
            }
        }
    }

    /// Records how the call ended.
    pub fn finish(&self, outcome: Result<Value, ProtocolError>) {
        {
            let mut s = self.st();
            s.bytes = outcome.as_ref().map_or(0, |v| v.to_string().len());
            s.outcome = Some(outcome);
            s.finished = Some(Instant::now());
        }
        self.changed.send_replace(());
    }

    fn state(&self) -> &'static str {
        let s = self.st();
        match &s.outcome {
            None if s.waiting > 0 => "pending",
            None => "running",
            Some(Ok(v)) if tool_failed(&self.tool, v) => "failed",
            Some(Ok(_)) => "done",
            Some(Err(_)) if s.expired => "expired",
            Some(Err(e)) => match e.code {
                ErrorCode::ApprovalDenied => "denied",
                ErrorCode::Cancelled => "cancelled",
                _ => "failed",
            },
        }
    }

    fn open(&self) -> bool {
        self.st().outcome.is_none()
    }

    /// Waits until the call ended, at most `limit`.
    async fn settled(&self, limit: Duration) {
        let mut rx = self.changed.subscribe();
        let _ = tokio::time::timeout(limit, async {
            while self.open() {
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
        .await;
    }

    fn view(&self) -> Value {
        let status = self.state();
        let s = self.st();
        if !s.long {
            return json!({
                "approvalId": self.id,
                "kind": match self.kind { Kind::Tool => "tool", Kind::Rebind => "workspace" },
                "tool": self.tool,
                "status": status,
                "expiresAt": self.expires_ms.load(Ordering::Relaxed),
            });
        }
        // A call of a cell that waits for the owner says so: the ticket itself runs.
        let status = if status == "pending" {
            "pending_approval"
        } else {
            status
        };
        let mut v = json!({"callId": self.id, "tool": self.tool, "status": status});
        if let (None, Some(run)) = (&s.outcome, &s.run) {
            v["elapsedMs"] =
                json!(u64::try_from(self.created.elapsed().as_millis()).unwrap_or(u64::MAX));
            v["endsBy"] = json!(run.ends_by);
        }
        v
    }

    /// The `wait` call that follows this ticket.
    fn next(&self, mode: McpMode) -> Value {
        if self.st().long {
            running_call(mode, &self.id)
        } else {
            approval_call(mode, &self.id)
        }
    }

    /// The answer to a request whose call ran long: it was not stopped, and this is how to get its result.
    pub fn running_answer(&self, mode: McpMode) -> Value {
        let next = self.next(mode);
        let text = format!(
            "`{tool}` is still running; it was not stopped. Next: {call}, and again while its status is \"running\". Do not repeat the original call. To stop it: `process_cancel` with its `callId`.",
            tool = self.tool,
            call = spelled(&next),
        );
        let mut v = self.view();
        v["next"] = next;
        json!({"content": [{"type": "text", "text": text}], "structuredContent": v})
    }

    /// The answer to the request that made the call: it is not finished, and this is how to get its result.
    pub fn pending_answer(&self, mode: McpMode) -> Value {
        let next = self.next(mode);
        let call = spelled(&next);
        let state = self.state();
        let text = match self.kind {
            // Only a repeated call gets here: it finds the first one, which waits for nobody (any more).
            Kind::Tool if state == "running" => format!(
                "Your earlier, identical call of `{tool}` is still running, so it was not started again. Next: {call}, and again while its status is \"running\".",
                tool = self.tool,
            ),
            Kind::Tool if state != "pending" => format!(
                "Your earlier, identical call of `{tool}` has ended and its result was not collected, so it was not started again. Next: {call} for the result. Repeat the call after that if you want it to run again.",
                tool = self.tool,
            ),
            Kind::Tool => format!(
                "Waiting for the owner to approve `{tool}`. The call is kept and runs by itself once approved. Next: {call}, and again while its status is \"pending\" or \"running\". Do not repeat the original call, and do not end your turn while it is pending.",
                tool = self.tool,
            ),
            Kind::Rebind => format!(
                "WorkspaceChanged: this connection belongs to another workspace, so nothing ran. The owner was asked to move it to the active workspace. Next: {call}, and again while its status is \"pending\". Once it is \"done\", read again what you rely on (paths and files are those of the new workspace), then make your call again.",
            ),
        };
        let mut v = self.view();
        if state == "pending" || self.kind == Kind::Rebind {
            v["status"] = json!("pending_approval");
        }
        v["next"] = next;
        json!({"content": [{"type": "text", "text": text}], "structuredContent": v})
    }

    /// The answer of `wait`; a result that is handed out counts as collected.
    fn answer(&self, mode: McpMode) -> Value {
        let mut view = self.view();
        let status = view["status"].as_str().unwrap_or_default().to_owned();
        let next = self.next(mode);
        let tool = &self.tool;
        let mut s = self.st();
        s.collected = s.outcome.is_some();
        let line = |t: String| json!({"type": "text", "text": t});
        let mut failed = false;
        let content = match &s.outcome {
            None => {
                view["next"] = next;
                vec![line(if status.starts_with("pending") {
                    "Still waiting for the owner. Make this same call again.".to_owned()
                } else {
                    format!("`{tool}` is running. Make this same call again for its result.")
                })]
            }
            Some(Ok(v)) => {
                if let Some(r) = v.get("structuredContent") {
                    view["result"] = r.clone();
                    // The handle of the Tasks extension belongs to the answer of the original request only.
                    if let Some(o) = view["result"].as_object_mut() {
                        o.remove("_task");
                    }
                }
                failed = tool_failed(tool, v);
                let mut c = match self.kind {
                    Kind::Tool if failed => {
                        vec![line(format!("`{tool}` ran and reported a failure:"))]
                    }
                    Kind::Tool => vec![line(format!("`{tool}` ran. Its result:"))],
                    Kind::Rebind => Vec::new(),
                };
                c.extend(
                    v.get("content")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .cloned(),
                );
                c
            }
            Some(Err(e)) => {
                view["error"] = json!({"code": e.code.to_string(), "message": e.message});
                vec![line(format!(
                    "`{tool}` did not complete ({status}): {}: {}",
                    e.code, e.message
                ))]
            }
        };
        let mut out = json!({"content": content, "structuredContent": view});
        // The flag of the call itself, as its own request would have carried it.
        if failed {
            out["isError"] = json!(true);
        }
        out
    }
}

/// A `next` call, in words.
fn spelled(next: &Value) -> String {
    format!(
        "call {} with {}",
        next["tool"].as_str().unwrap_or_default(),
        next["arguments"]
    )
}

/// A new ticket's call.
pub(crate) struct NewTicket<'a> {
    pub owner: Owner,
    /// How the call came in.
    pub transport: String,
    pub kind: Kind,
    pub tool: &'a str,
    pub key: Option<Key>,
    pub session: Option<String>,
    pub request_id: String,
    pub expires_ms: u64,
}

/// All tickets of the gateway.
#[derive(Default)]
pub(crate) struct Tickets {
    map: Mutex<HashMap<String, Arc<Ticket>>>,
    seq: AtomicU64,
}

impl Tickets {
    fn map(&self) -> MutexGuard<'_, HashMap<String, Arc<Ticket>>> {
        self.map.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Records a call that may have to wait. It is private to its request until [`Self::detach`].
    pub fn create(&self, n: NewTicket<'_>) -> Arc<Ticket> {
        // The time makes ids of an earlier run of the gateway unknown instead of somebody else's.
        let id = format!(
            "ask-{:x}-{}",
            now_ms(),
            self.seq.fetch_add(1, Ordering::Relaxed) + 1
        );
        let t = Arc::new(Ticket {
            id: id.clone(),
            owner: n.owner,
            transport: n.transport,
            kind: n.kind,
            tool: n.tool.to_owned(),
            key: n.key,
            session: n.session,
            request_id: n.request_id,
            expires_ms: AtomicU64::new(n.expires_ms),
            created: Instant::now(),
            st: Mutex::new(St::default()),
            changed: watch::Sender::new(()),
            cancel: CancellationToken::new(),
        });
        self.map().insert(id, Arc::clone(&t));
        self.prune();
        t
    }

    pub fn remove(&self, id: &str) {
        self.map().remove(id);
    }

    /// Hands the call over to its ticket. False when the owner already has as many open tickets as allowed; `forced`
    /// (the request is gone, there is nobody to wait inside it) ignores that limit.
    pub fn detach(&self, t: &Ticket, forced: bool) -> bool {
        let map = self.map();
        let open = map
            .values()
            .filter(|o| o.owner == t.owner && o.id != t.id && o.open() && o.st().detached)
            .count();
        if !forced && open >= MAX_OPEN {
            return false;
        }
        t.st().detached = true;
        true
    }

    /// The ticket the same call already has: still open, or finished and not collected. An open one is shared by all
    /// sessions of the owner; a finished result goes only to the session that made the call, when both are known.
    pub fn same_call(
        &self,
        owner: &Owner,
        tool: &str,
        key: &Key,
        session: Option<&str>,
    ) -> Option<Arc<Ticket>> {
        // Or a result nobody may collect any more would be offered.
        self.prune();
        self.map()
            .values()
            .find(|t| {
                t.kind == Kind::Tool
                    && t.tool == tool
                    && t.owner == *owner
                    && !t.cancel.is_cancelled()
                    && {
                        let s = t.st();
                        s.detached
                            && !s.collected
                            && (s.outcome.is_none()
                                || session.is_none()
                                || t.session.as_deref().is_none_or(|own| session == Some(own)))
                    }
                    && t.key.as_ref() == Some(key)
            })
            .cloned()
    }

    /// The open request to move this principal's connection.
    pub fn open_rebind(&self, principal: &str) -> Option<Arc<Ticket>> {
        self.map()
            .values()
            .find(|t| t.kind == Kind::Rebind && t.owner.principal == principal && t.open())
            .cloned()
    }

    /// Calls of anyone that wait for a person or run detached (not the requests to move a connection).
    pub fn open_calls(&self) -> usize {
        self.map()
            .values()
            .filter(|t| t.kind == Kind::Tool && t.open() && (t.st().detached || t.st().waiting > 0))
            .count()
    }

    /// The client cancelled a request of its session: its prompt is withdrawn, or what it runs is stopped. `false` when
    /// the request was already answered because its call ran long: that call goes on, and nothing else of the request
    /// may be stopped either.
    #[must_use]
    pub fn cancel_request(&self, principal: &str, session: &str, request_id: &str) -> bool {
        let mut stands = true;
        for t in self.map().values() {
            if t.owner.principal == principal
                && t.session.as_deref() == Some(session)
                && t.request_id == request_id
                && t.open()
            {
                if t.st().answered_long {
                    stands = false;
                } else {
                    t.cancel.cancel();
                }
            }
        }
        stands
    }

    /// The access of these callers ended: nothing they asked for may still be approved, and nobody who connects later
    /// under the same principal finds their calls or collects their results.
    pub fn revoke(&self, who: &crate::calls::Worker) {
        self.map().retain(|_, t| {
            let ended = who.owns(&t.owner.principal, &t.transport, None);
            if ended && t.open() {
                t.cancel.cancel();
            }
            !ended
        });
    }

    /// Drops what nobody can collect any more, then the oldest results over the memory limit.
    fn prune(&self) {
        let mut map = self.map();
        map.retain(|_, t| t.st().finished.is_none_or(|f| f.elapsed() < RETAIN));
        let mut done: Vec<(Instant, usize, String)> = map
            .values()
            .filter_map(|t| {
                let s = t.st();
                s.finished.map(|f| (f, s.bytes, t.id.clone()))
            })
            .collect();
        let mut total: usize = done.iter().map(|d| d.1).sum();
        done.sort();
        for (_, bytes, id) in done {
            if total <= MAX_RESULT_BYTES {
                break;
            }
            total -= bytes;
            map.remove(&id);
        }
    }

    /// The ticket `id` of `owner` that runs on without its request.
    fn find(&self, owner: &Owner, id: &str) -> Result<Arc<Ticket>, ProtocolError> {
        self.map()
            .get(id)
            .filter(|t| t.owner == *owner && t.st().detached)
            .cloned()
            .ok_or_else(|| {
                ProtocolError::new(
                    ErrorCode::InvalidRequest,
                    "unknown approval or call: it was collected long ago, the gateway restarted, or it is not yours. Check whether the action took effect before repeating it",
                )
            })
    }

    /// Where the call of ticket `id` of `owner` runs, while it does.
    pub fn running(&self, owner: &Owner, id: &str) -> Option<Run> {
        self.find(owner, id).ok()?.running()
    }

    /// Stops the call of ticket `id` and waits a moment for its end.
    pub async fn stop(
        &self,
        owner: &Owner,
        id: &str,
        mode: McpMode,
    ) -> Result<Value, ProtocolError> {
        self.prune();
        let ticket = self.find(owner, id)?;
        ticket.cancel.cancel();
        ticket.settled(STOP_WAIT).await;
        Ok(ticket.answer(mode))
    }

    /// Waits for ticket `id`, at most `limit`; without an id lists the caller's.
    pub async fn wait(
        &self,
        owner: &Owner,
        id: Option<&str>,
        limit: Duration,
        mode: McpMode,
    ) -> Result<Value, ProtocolError> {
        self.prune();
        let Some(id) = id else {
            let mut list: Vec<Arc<Ticket>> = self
                .map()
                .values()
                .filter(|t| t.owner == *owner && t.st().detached)
                .cloned()
                .collect();
            list.sort_by(|a, b| a.id.cmp(&b.id));
            let views: Vec<Value> = list.iter().map(|t| t.view()).collect();
            let text = if views.is_empty() {
                "No approvals of yours are open.".to_owned()
            } else {
                views
                    .iter()
                    .map(|v| {
                        format!(
                            "{} {}: {}",
                            v["approvalId"]
                                .as_str()
                                .or(v["callId"].as_str())
                                .unwrap_or_default(),
                            v["tool"].as_str().unwrap_or_default(),
                            v["status"].as_str().unwrap_or_default()
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            };
            return Ok(json!({
                "content": [{"type": "text", "text": text}],
                "structuredContent": {"approvals": views},
            }));
        };
        let ticket = self.find(owner, id)?;
        ticket.settled(limit).await;
        Ok(ticket.answer(mode))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner(p: &str) -> Owner {
        Owner {
            principal: p.into(),
            agent: None,
        }
    }

    fn key() -> Key {
        Key {
            route: None,
            args: "h".into(),
            workspace: Some("ws".into()),
            generation: 1,
        }
    }

    fn ticket(t: &Tickets, p: &str) -> Arc<Ticket> {
        t.create(NewTicket {
            owner: owner(p),
            transport: "local-http".into(),
            kind: Kind::Tool,
            tool: "run_command",
            key: Some(key()),
            session: Some("s".into()),
            request_id: "7".into(),
            expires_ms: 0,
        })
    }

    #[tokio::test]
    async fn the_waits_of_all_prompts_of_a_call_add_up() {
        let all = Tickets::default();
        let t = ticket(&all, "a");
        let due = |within: u64| {
            let t = Arc::clone(&t);
            async move {
                tokio::time::timeout(
                    Duration::from_millis(within),
                    t.overdue(Duration::from_millis(200)),
                )
                .await
                .is_ok()
            }
        };
        assert!(!due(300).await, "work that waits for nobody never detaches");
        let first = t.waiting(0);
        tokio::time::sleep(Duration::from_millis(150)).await;
        drop(first);
        assert!(!due(300).await, "the prompt was answered in time");
        let _second = t.waiting(0);
        let started = Instant::now();
        assert!(due(5_000).await);
        assert!(started.elapsed() < Duration::from_millis(190));
    }

    #[test]
    fn a_repeated_call_finds_its_ticket_until_the_result_is_collected() {
        let all = Tickets::default();
        let t = ticket(&all, "a");
        let find = |p: &str| {
            all.same_call(&owner(p), "run_command", &key(), Some("s"))
                .is_some()
        };
        assert!(!find("a"), "a call still inside its request is not shared");
        assert!(all.detach(&t, false));
        assert!(find("a") && !find("b"));
        t.finish(Ok(json!({"content": [], "structuredContent": {"x": 1}})));
        assert!(find("a"), "finished but nobody has the result yet");
        assert_eq!(
            t.answer(McpMode::Direct)["structuredContent"]["result"]["x"],
            1
        );
        assert!(!find("a"), "a later identical call is a new call");
    }

    #[test]
    fn a_finished_result_goes_only_to_the_session_that_made_the_call() {
        let all = Tickets::default();
        let t = ticket(&all, "a");
        all.detach(&t, false);
        let find = |session: Option<&str>| {
            all.same_call(&owner("a"), "run_command", &key(), session)
                .is_some()
        };
        assert!(find(Some("other")), "an open ticket is shared");
        t.finish(Ok(json!({"content": []})));
        assert!(!find(Some("other")));
        assert!(find(Some("s")) && find(None));
    }

    #[test]
    fn a_result_past_its_keeping_time_is_not_offered() {
        let all = Tickets::default();
        let t = ticket(&all, "a");
        all.detach(&t, false);
        t.finish(Ok(json!({"content": []})));
        let Some(long_ago) = Instant::now().checked_sub(RETAIN + Duration::from_secs(1)) else {
            return; // the machine started a moment ago
        };
        t.st().finished = Some(long_ago);
        assert!(
            all.same_call(&owner("a"), "run_command", &key(), Some("s"))
                .is_none()
        );
    }

    #[test]
    fn open_tickets_are_limited_per_owner() {
        let all = Tickets::default();
        for _ in 0..MAX_OPEN {
            assert!(all.detach(&ticket(&all, "a"), false));
        }
        assert!(!all.detach(&ticket(&all, "a"), false));
        assert!(all.detach(&ticket(&all, "b"), false));
        assert!(all.detach(&ticket(&all, "a"), true));
    }

    #[tokio::test]
    async fn only_the_owner_can_wait_and_only_its_session_can_cancel() {
        let all = Tickets::default();
        let t = ticket(&all, "a");
        all.detach(&t, false);
        let (id, limit, mode) = (
            Some(t.id.as_str()),
            Duration::from_millis(1),
            McpMode::Direct,
        );
        assert!(all.wait(&owner("b"), id, limit, mode).await.is_err());
        let v = all.wait(&owner("a"), id, limit, mode).await.unwrap();
        assert_eq!(v["structuredContent"]["status"], "running");
        assert!(all.cancel_request("a", "other", "7"));
        assert!(!t.cancel.is_cancelled());
        assert!(
            all.same_call(&owner("a"), "run_command", &key(), None)
                .is_some(),
            "a repeated call finds the running one"
        );
        assert!(all.cancel_request("a", "s", "7"));
        assert!(t.cancel.is_cancelled());
        assert!(
            all.same_call(&owner("a"), "run_command", &key(), None)
                .is_none(),
            "what the client cancelled is not what it asks for now"
        );
    }

    #[test]
    fn results_over_the_memory_limit_are_dropped_oldest_first() {
        let all = Tickets::default();
        let big = "x".repeat(MAX_RESULT_BYTES / 2);
        let ids: Vec<String> = (0..3)
            .map(|_| {
                let t = ticket(&all, "a");
                t.finish(Ok(json!({ "content": big })));
                std::thread::sleep(Duration::from_millis(2));
                t.id.clone()
            })
            .collect();
        all.prune();
        let map = all.map();
        assert!(!map.contains_key(&ids[0]) && map.contains_key(&ids[2]));
    }
}
