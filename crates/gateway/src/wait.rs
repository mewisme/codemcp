//! `wait`: one read-only tool for what a client waits for, chosen by `action`.
//!
//! One call waits a short time only, because clients give up on a request by themselves; an answer that is not final
//! names the call to make next. A wait holds no lock, ends as soon as its client cancels the request or goes away, and
//! needs no active workspace: what it waits for is often the workspace itself.
//!
//! An action is one entry of [`ACTIONS`] and one arm of [`run`]. Add one only for something that wakes its waiters.

use crate::hub::Hub;
use crate::pending::Owner;
use codemcp_coordinator::{Lease, State};
use codemcp_mcp::{CallCtx, EXECUTE_TOOL, McpMode};
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Map, Value, json};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tokio::sync::watch;

/// The tool's name.
pub const WAIT_TOOL: &str = "wait";
/// Longest one call waits: shorter than the time common clients give a request.
pub const WAIT_MAX_MS: u64 = 25_000;
const WAIT_DEFAULT_MS: u64 = 20_000;

/// An argument of an action.
struct Field {
    name: &'static str,
    required: bool,
    schema: fn() -> Value,
}

struct Action {
    name: &'static str,
    fields: &'static [Field],
}

const APPROVAL: &str = "approval";
const WORKSPACE: &str = "workspace";

/// What can be waited for, with the arguments each action takes besides `timeoutMs`.
const ACTIONS: [Action; 2] = [
    Action {
        name: APPROVAL,
        fields: &[Field {
            name: "approvalId",
            required: false,
            schema: || json!({"type": "string", "minLength": 1, "maxLength": 64, "description": "action `approval`: the id a call returned with status `pending_approval`. Omit to list your open approvals."}),
        }],
    },
    Action {
        name: WORKSPACE,
        fields: &[Field {
            name: "generation",
            required: true,
            schema: || json!({"type": "integer", "minimum": 0, "description": "action `workspace`: the `generation` you know from `workspace_info`. The call returns at once when another one is active already."}),
        }],
    },
];

fn names() -> String {
    ACTIONS.map(|a| format!("`{}`", a.name)).join(", ")
}

/// The input schema: the arguments of all actions side by side, each saying where it belongs. Which of them an action
/// takes is checked by [`parse`]; many clients cannot use a schema with alternatives.
pub(crate) fn schema() -> Value {
    let mut p = Map::new();
    p.insert(
        "action".into(),
        json!({"type": "string", "enum": ACTIONS.map(|a| a.name), "description": "What to wait for."}),
    );
    for f in ACTIONS.iter().flat_map(|a| a.fields) {
        p.insert(f.name.into(), (f.schema)());
    }
    p.insert(
        "timeoutMs".into(),
        json!({"type": "integer", "minimum": 0, "maximum": WAIT_MAX_MS, "description": "How long this call may wait. Default 20000."}),
    );
    json!({"type": "object", "properties": p, "required": ["action"], "additionalProperties": false})
}

/// The action and time limit of a call, or what is wrong with its arguments.
fn parse(args: &Value) -> Result<(&'static Action, Duration), ProtocolError> {
    let bad = |m: String| ProtocolError::new(ErrorCode::InvalidRequest, m);
    let name = args.get("action").and_then(Value::as_str);
    let action = ACTIONS
        .iter()
        .find(|a| Some(a.name) == name)
        .ok_or_else(|| {
            bad(match name {
                Some(n) => format!("unknown action `{n}`; use one of {}", names()),
                None => format!("`action` is required: one of {}", names()),
            })
        })?;
    if let Some(f) = action
        .fields
        .iter()
        .find(|f| f.required && args.get(f.name).is_none_or(Value::is_null))
    {
        return Err(bad(format!("action `{}` needs `{}`", action.name, f.name)));
    }
    if let Some(k) = args.as_object().into_iter().flat_map(Map::keys).find(|k| {
        !["action", "timeoutMs"].contains(&k.as_str())
            && !action.fields.iter().any(|f| f.name == *k)
    }) {
        return Err(bad(format!(
            "`{k}` does not belong to action `{}`",
            action.name
        )));
    }
    let ms = args
        .get("timeoutMs")
        .and_then(Value::as_u64)
        .unwrap_or(WAIT_DEFAULT_MS)
        .min(WAIT_MAX_MS);
    Ok((action, Duration::from_millis(ms)))
}

/// Whether the answer may repeat what another call returned, whose own record already has (or withholds) it.
pub(crate) fn withholds(args: &Value) -> bool {
    args.get("action").and_then(Value::as_str) != Some(WORKSPACE)
}

/// The call that waits with `args`, as a client of `mode` has to make it.
pub(crate) fn next_call(mode: McpMode, args: &Value) -> Value {
    match mode {
        McpMode::Direct => json!({"tool": WAIT_TOOL, "arguments": args}),
        McpMode::Code => json!({
            "tool": EXECUTE_TOOL,
            "arguments": {"action": "call", "tool": WAIT_TOOL, "args": args},
        }),
    }
}

/// [`next_call`] for a ticket.
pub(crate) fn approval_call(mode: McpMode, id: &str) -> Value {
    next_call(mode, &json!({"action": APPROVAL, "approvalId": id}))
}

/// Runs a `wait` call.
pub(crate) async fn run(hub: &Hub, ctx: &CallCtx, args: &Value) -> Result<Value, ProtocolError> {
    let (action, limit) = parse(args)?;
    let request = hub.waits.open(ctx);
    let wait = async {
        match action.name {
            APPROVAL => {
                // Only a client of its own waits for approvals, never a subagent run, so there is no agent to name.
                let owner = Owner {
                    principal: ctx.caller.clone(),
                    agent: None,
                };
                let id = args.get("approvalId").and_then(Value::as_str);
                hub.tickets.wait(&owner, id, limit, ctx.mode).await
            }
            _ => workspace(hub, ctx, args, limit).await,
        }
    };
    tokio::select! {
        r = wait => r,
        () = request.cancelled() => Err(ProtocolError::new(
            ErrorCode::Cancelled,
            "the client cancelled the wait",
        )),
    }
}

/// How a wait for the workspace ended.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Seen {
    /// Another activation than the caller's is active.
    Changed,
    /// The handoff ended without a change.
    Unchanged,
    /// Nothing the caller waits for happened yet.
    Waiting,
}

/// Waits until another activation than `generation` is active, a handoff ends, or the workspace stops being active.
async fn workspace(
    hub: &Hub,
    ctx: &CallCtx,
    args: &Value,
    limit: Duration,
) -> Result<Value, ProtocolError> {
    let known = args
        .get("generation")
        .and_then(Value::as_i64)
        .ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::InvalidRequest,
                "`generation` must be the integer `workspace_info` returned",
            )
        })?;
    let lease = || {
        hub.lease()
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "coordination storage error"))
    };
    // Subscribed before the first look, so that no change falls between the two.
    let mut moves = hub.lease_moves();
    let end = tokio::time::Instant::now() + limit;
    let mut last = lease()?.state;
    let (now, seen) = loop {
        moves.borrow_and_update();
        let now = lease()?;
        if now.state == State::Active && now.generation != known {
            break (now, Seen::Changed);
        }
        if now.state != last && now.state != State::Transferring {
            let seen = if now.state == State::Active {
                Seen::Unchanged
            } else {
                Seen::Waiting
            };
            break (now, seen);
        }
        last = now.state;
        if tokio::time::timeout_at(end, moves.changed()).await.is_err() {
            break (now, Seen::Waiting);
        }
    };
    Ok(workspace_answer(hub, ctx, args, &now, seen))
}

fn workspace_answer(hub: &Hub, ctx: &CallCtx, args: &Value, now: &Lease, seen: Seen) -> Value {
    let mut view = json!({
        "action": WORKSPACE,
        "status": match seen { Seen::Changed => "changed", Seen::Unchanged => "unchanged", Seen::Waiting => "waiting" },
        "state": now.state,
    });
    // A connection approved for one workspace learns of another no more than `workspace_info` would tell it: that it
    // has to ask the owner.
    let told = ctx.transport != "oauth"
        || now
            .workspace_identity
            .as_deref()
            .is_some_and(|w| hub.check_oauth_workspace(&ctx.caller, w).is_ok());
    let text = match seen {
        Seen::Changed if told => {
            view["generation"] = json!(now.generation);
            "The active workspace changed. Call workspace_info, and read again what you rely on: paths and files are those of the workspace that is active now."
        }
        Seen::Changed => {
            "Another workspace is active now, and this connection was approved for the earlier one. Call workspace_info: the owner is asked to move the connection."
        }
        Seen::Unchanged => {
            view["generation"] = json!(now.generation);
            "The handoff ended without a change: the workspace you know is active."
        }
        Seen::Waiting => {
            view["next"] = next_call(ctx.mode, args);
            match now.state {
                State::Active => {
                    "The workspace has not changed. Make this same call again to go on waiting."
                }
                State::Transferring => {
                    "The workspace is being handed to another window, which waits for running calls. Make this same call again."
                }
                State::Blocked => {
                    "The workspace is blocked until the owner reconciles it in VS Code. Make this same call again."
                }
                State::None => {
                    "No workspace is active; the owner has to activate one in VS Code. Make this same call again."
                }
            }
        }
    };
    json!({"content": [{"type": "text", "text": text}], "structuredContent": view})
}

/// The requests that wait now, so that a client's cancellation ends the right one.
#[derive(Default)]
pub(crate) struct Waits {
    open: Mutex<Vec<Arc<Entry>>>,
    seq: AtomicU64,
}

struct Entry {
    seq: u64,
    principal: String,
    session: Option<String>,
    request_id: String,
    cancel: watch::Sender<bool>,
}

/// One waiting request; forgotten when dropped.
struct Request<'a> {
    all: &'a Waits,
    entry: Arc<Entry>,
}

impl Request<'_> {
    async fn cancelled(&self) {
        let _ = self.entry.cancel.subscribe().wait_for(|c| *c).await;
    }
}

impl Drop for Request<'_> {
    fn drop(&mut self) {
        self.all.list().retain(|e| e.seq != self.entry.seq);
    }
}

impl Waits {
    fn list(&self) -> MutexGuard<'_, Vec<Arc<Entry>>> {
        self.open.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn open(&self, ctx: &CallCtx) -> Request<'_> {
        let entry = Arc::new(Entry {
            seq: self.seq.fetch_add(1, Ordering::Relaxed),
            principal: ctx.caller.clone(),
            session: ctx.session.clone(),
            request_id: ctx.request_id.clone(),
            cancel: watch::Sender::new(false),
        });
        self.list().push(Arc::clone(&entry));
        Request { all: self, entry }
    }

    /// The client cancelled a request of its session.
    pub fn cancel_request(&self, principal: &str, session: &str, request_id: &str) {
        self.end(|e| {
            e.principal == principal
                && e.session.as_deref() == Some(session)
                && e.request_id == request_id
        });
    }

    /// The credential of these principals ended.
    pub fn revoke(&self, prefix: &str) {
        self.end(|e| e.principal.starts_with(prefix));
    }

    fn end(&self, which: impl Fn(&Entry) -> bool) {
        for e in self.list().iter().filter(|e| which(e)) {
            e.cancel.send_replace(true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refusal(args: Value) -> String {
        parse(&args).err().expect("refused").message
    }

    #[test]
    fn each_action_takes_its_own_arguments_and_says_what_is_wrong() {
        assert!(refusal(json!({})).contains("`approval`, `workspace`"));
        assert!(refusal(json!({"action": "subagent"})).contains("unknown action `subagent`"));
        assert_eq!(
            refusal(json!({"action": "workspace"})),
            "action `workspace` needs `generation`"
        );
        assert_eq!(
            refusal(json!({"action": "workspace", "generation": 1, "approvalId": "ask-1"})),
            "`approvalId` does not belong to action `workspace`"
        );
        assert!(refusal(json!({"action": "approval", "generation": 1})).contains("`generation`"));
        assert!(parse(&json!({"action": "approval"})).is_ok());
    }

    #[test]
    fn one_call_never_waits_longer_than_a_client_does() {
        let limit = |ms: Value| {
            parse(&json!({"action": "approval", "timeoutMs": ms}))
                .ok()
                .map(|p| p.1)
        };
        assert_eq!(
            limit(json!(600_000)),
            Some(Duration::from_millis(WAIT_MAX_MS))
        );
        assert_eq!(limit(json!(0)), Some(Duration::ZERO));
        assert_eq!(
            limit(Value::Null),
            Some(Duration::from_millis(WAIT_DEFAULT_MS))
        );
    }

    #[test]
    fn the_schema_names_every_argument_an_action_takes() {
        let s = schema();
        for f in ACTIONS.iter().flat_map(|a| a.fields) {
            assert!(s["properties"].get(f.name).is_some(), "{}", f.name);
        }
        assert_eq!(s["required"], json!(["action"]));
    }

    #[test]
    fn only_the_answer_about_the_workspace_is_recorded() {
        assert!(!withholds(&json!({"action": "workspace", "generation": 1})));
        assert!(withholds(&json!({"action": "approval"})) && withholds(&json!({})));
    }
}
