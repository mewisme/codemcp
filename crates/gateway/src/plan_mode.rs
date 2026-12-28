//! Plan mode: a restriction on ONE main MCP session, never on the workspace.
//!
//! A session enters plan mode with `plan_mode_enter`. From then on the calls it makes may only read, edit work plans
//! and run read-only research children; everything else is refused. Other sessions of the same principal and
//! workspace keep their rights, and entering waits for nothing and stops nothing. The workspace permission mode is
//! untouched: it stays the boundary. This is a cooperative guard (a client that reconnects on a legacy session gets a
//! new session, and the conversation stamp of a remote ingress is client-supplied metadata), and the docs say so.
//!
//! State is keyed by workspace identity, principal, ingress and the session the transport proved. A session that
//! cannot be named (stateless, no stamp) cannot enter plan mode: there is no principal-wide fallback.
//!
//! A subagent run keeps no plan state of its own: a planning session may start one only with read scope.

use codemcp_mcp::CallCtx;
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;

/// Idle lifetime of a session proved by a conversation stamp (persisted; survives a gateway restart).
pub const STAMPED_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// Idle lifetime of a session proved by `Mcp-Session-Id`: the dispatcher forgets those after an hour and a restart
/// forgets them all, so the restriction never outlives the session it was set on.
pub const LEGACY_TTL_MS: u64 = 60 * 60 * 1000;
/// Most sessions tracked at once.
const MAX_ENTRIES: usize = 256;
const FILE_VERSION: u64 = 1;

/// Plan tools a planning session may not call: executing an approved plan belongs to the implementor.
fn denied_while_planning(tool: &str) -> bool {
    matches!(tool, "plan_progress" | "plan_complete")
}

/// Subagent tools a planning session may use: research that only reads.
fn is_agent_tool(tool: &str) -> bool {
    tool.starts_with("subagent_")
}

/// True when every `scopes` array anywhere in `args` names only `read`.
fn scopes_read_only(args: &Value) -> bool {
    match args {
        Value::Object(o) => o.iter().all(|(k, v)| {
            if k == "scopes" {
                v.as_array()
                    .is_none_or(|a| a.iter().all(|s| s.as_str() == Some("read")))
            } else {
                scopes_read_only(v)
            }
        }),
        Value::Array(a) => a.iter().all(scopes_read_only),
        _ => true,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
struct Key {
    workspace: String,
    principal: String,
    transport: String,
    session: String,
}

impl Key {
    /// The same client session, in whatever workspace.
    fn same_session(&self, other: &Self) -> bool {
        self.session == other.session
            && self.principal == other.principal
            && self.transport == other.transport
    }
}

/// What the next successful result of a session has to say about its plan mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Notice {
    /// Plan mode of the session ran out.
    Expired,
    /// The session is in plan mode for another workspace, so nothing restricts it in this one.
    OtherWorkspace,
}

impl Notice {
    /// The `planMode` value of the result.
    pub fn state(self) -> &'static str {
        match self {
            Self::Expired => "expired",
            Self::OtherWorkspace => "otherWorkspace",
        }
    }

    /// The `planModeNotice` text of the result.
    pub fn text(self) -> &'static str {
        match self {
            Self::Expired => {
                "Plan mode for this session ended (idle too long or ended by the owner); the usual permissions apply again."
            }
            Self::OtherWorkspace => {
                "This session is in plan mode for another workspace (the active workspace or its folders changed); the usual permissions apply here. To go on planning here, call plan_mode_enter."
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    /// The session is restricted.
    planning: bool,
    stamped: bool,
    entered_ms: u64,
    last_seen_ms: u64,
}

#[derive(Debug, Serialize, Deserialize)]
struct File {
    version: u64,
    entries: Vec<(Key, Entry)>,
}

#[derive(Default)]
struct Inner {
    entries: HashMap<Key, Entry>,
    /// What the next successful result of these sessions must say.
    notices: HashMap<Key, Notice>,
    /// Sessions already told that they plan in another workspace; told again after they planned in between.
    told: HashSet<Key>,
    persisted_ms: u64,
}

/// What the gate decided for one call.
#[derive(Debug, Clone, Default)]
pub struct Admit {
    /// The caller's session key, when it has one (used to deliver a notice).
    key: Option<Key>,
}

/// The plan-mode sessions of the gateway.
pub struct PlanSessions {
    path: Option<PathBuf>,
    inner: Mutex<Inner>,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn denied(msg: impl Into<String>) -> ProtocolError {
    ProtocolError::new(ErrorCode::ApprovalDenied, msg)
}

fn is_stamped(session: &str) -> bool {
    session.starts_with("openai:")
}

fn ttl(e: &Entry) -> u64 {
    if e.stamped {
        STAMPED_TTL_MS
    } else {
        LEGACY_TTL_MS
    }
}

fn handle_of(k: &Key) -> String {
    let mut h = Sha256::new();
    for part in [&k.workspace, &k.principal, &k.transport, &k.session] {
        h.update(part.as_bytes());
        h.update([0]);
    }
    h.finalize()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

impl Default for PlanSessions {
    fn default() -> Self {
        Self::memory()
    }
}

impl PlanSessions {
    /// A table that is never written to disk (tests, and a gateway without a state directory).
    pub fn memory() -> Self {
        Self {
            path: None,
            inner: Mutex::new(Inner::default()),
        }
    }

    /// Opens the table kept at `path`. Only conversation-stamped sessions are loaded: a legacy session does not
    /// survive a restart, and an unreadable or newer file starts empty rather than guessing.
    pub fn open(path: PathBuf) -> Self {
        let mut inner = Inner::default();
        if let Ok(text) = std::fs::read_to_string(&path)
            && let Ok(f) = serde_json::from_str::<File>(&text)
            && f.version == FILE_VERSION
        {
            for (k, e) in f.entries {
                if e.stamped {
                    inner.entries.insert(k, e);
                }
            }
        }
        Self {
            path: Some(path),
            inner: Mutex::new(inner),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn persist(&self, g: &mut Inner) {
        let Some(path) = &self.path else { return };
        g.persisted_ms = now_ms();
        let f = File {
            version: FILE_VERSION,
            entries: g
                .entries
                .iter()
                .filter(|(_, e)| e.stamped)
                .map(|(k, e)| (k.clone(), e.clone()))
                .collect(),
        };
        let Ok(text) = serde_json::to_string(&f) else {
            return;
        };
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, text).is_ok() {
            let _ = std::fs::rename(&tmp, path);
        }
    }

    fn key_of(ctx: &CallCtx, workspace: &str) -> Option<Key> {
        Some(Key {
            workspace: workspace.to_owned(),
            principal: ctx.caller.clone(),
            transport: ctx.transport.clone(),
            session: ctx.session.clone()?,
        })
    }

    /// The gate every call of a session that is not a subagent run passes, after the call is bound to the current
    /// workspace and before anything is asked or dispatched. It is evaluated once, at admission: a call admitted
    /// before the session entered plan mode keeps its authority, a call admitted afterwards obeys it (that includes
    /// the tool calls of an eval cell that was already running: they carry the starting session).
    pub fn admit(
        &self,
        ctx: &CallCtx,
        workspace: &str,
        tool: &str,
        category: Category,
        args: &Value,
    ) -> Result<Admit, ProtocolError> {
        let key = Self::key_of(ctx, workspace);
        let now = now_ms();
        let mut guard = self.lock();
        let g: &mut Inner = &mut guard;
        let mut planning = false;
        if let Some(k) = &key {
            let snapshot = g.entries.get(k).map(|e| {
                (
                    e.planning,
                    e.stamped,
                    now.saturating_sub(e.last_seen_ms) > ttl(e),
                )
            });
            match snapshot {
                Some((was_planning, _, true)) => {
                    g.entries.remove(k);
                    if was_planning {
                        if g.notices.len() < 64 {
                            g.notices.insert(k.clone(), Notice::Expired);
                        }
                        self.persist(g);
                    }
                }
                Some((p, stamped, false)) => {
                    planning = p;
                    g.told.retain(|o| !o.same_session(k));
                    if let Some(e) = g.entries.get_mut(k) {
                        e.last_seen_ms = now;
                    }
                    if stamped && now.saturating_sub(g.persisted_ms) > 60_000 {
                        self.persist(g);
                    }
                }
                None => {
                    // Plan mode is kept per workspace: say so once instead of ending the restriction in silence.
                    let elsewhere = g.entries.iter().any(|(o, e)| {
                        e.planning
                            && o.same_session(k)
                            && now.saturating_sub(e.last_seen_ms) <= ttl(e)
                    });
                    if elsewhere && g.told.len() < MAX_ENTRIES && g.told.insert(k.clone()) {
                        g.notices.insert(k.clone(), Notice::OtherWorkspace);
                    }
                }
            }
        }
        if tool == "plan_mode_enter" {
            if key.is_none() {
                return Err(ProtocolError::new(
                    ErrorCode::UnsupportedCapability,
                    "plan mode needs a client that identifies its conversation (an MCP session id, or the ChatGPT conversation stamp); this connection does not, so plan mode cannot be limited to one agent",
                ));
            }
            return Ok(Admit { key });
        }
        if planning {
            let ok = category == Category::Read
                || (tool.starts_with("plan_") && !denied_while_planning(tool))
                || (is_agent_tool(tool) && scopes_read_only(args));
            if !ok {
                return Err(denied(format!(
                    "this session is in plan mode: {tool} is not available while planning (reading, editing work plans and read-only subagents are); the owner can end plan mode in the Control Center (Plans)"
                )));
            }
        }
        Ok(Admit { key })
    }

    /// Puts the session of `ctx` into plan mode (the `plan_mode_enter` tool). `admit` has already refused a caller
    /// without a session or a role.
    pub fn enter(&self, ctx: &CallCtx, workspace: &str) -> Result<Value, ProtocolError> {
        let Some(key) = Self::key_of(ctx, workspace) else {
            return Err(ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                "plan mode needs a session",
            ));
        };
        let now = now_ms();
        let mut g = self.lock();
        if !g.entries.contains_key(&key) && g.entries.len() >= MAX_ENTRIES {
            g.entries
                .retain(|_, e| now.saturating_sub(e.last_seen_ms) <= ttl(e));
            if g.entries.len() >= MAX_ENTRIES {
                return Err(ProtocolError::new(
                    ErrorCode::Conflict,
                    "too many sessions are in plan mode; the owner can end some in the Control Center",
                ));
            }
        }
        let stamped = is_stamped(&key.session);
        let e = g.entries.entry(key.clone()).or_insert(Entry {
            planning: false,
            stamped,
            entered_ms: now,
            last_seen_ms: now,
        });
        let already = e.planning;
        e.planning = true;
        e.last_seen_ms = now;
        if !already {
            e.entered_ms = now;
        }
        let expires = now + ttl(e);
        g.notices.remove(&key);
        self.persist(&mut g);
        Ok(json!({
            "planMode": "active",
            "alreadyActive": already,
            "sessionKind": if stamped { "conversation-stamp" } else { "mcp-session" },
            "idleExpiresAtUnixMs": expires,
            "idleTtlMs": if stamped { STAMPED_TTL_MS } else { LEGACY_TTL_MS },
            "allowed": "reading, work plan tools and read-only subagents (subagent_start with read scope only)",
            "blocked": "every call that writes, deletes, executes or uses the network, and plan_progress / plan_complete",
            "next": "Research with read tools and read-only subagents, write the plan with plan_create, plan_patch and plan_ledger_update, check it with plan_lint and plan_status, then plan_submit. A person reviews and approves it in the Control Center (Plans). See codemcp://help/plans/workflow.",
        }))
    }

    /// The notice a session still has to get, delivered once with its next successful result.
    pub fn take_notice(&self, admit: &Admit) -> Option<Notice> {
        self.lock().notices.remove(admit.key.as_ref()?)
    }

    /// Sessions for the Control Center: masked handle, principal, ingress, workspace, state and idle expiry.
    pub fn list(&self) -> Value {
        let now = now_ms();
        let g = self.lock();
        let mut rows: Vec<Value> = g
            .entries
            .iter()
            .filter(|(_, e)| e.planning && now.saturating_sub(e.last_seen_ms) <= ttl(e))
            .map(|(k, e)| {
                json!({
                    "handle": handle_of(k),
                    "principal": k.principal,
                    "transport": k.transport,
                    "workspace": k.workspace,
                    "state": "planning",
                    "stamped": e.stamped,
                    "enteredAtUnixMs": e.entered_ms,
                    "lastSeenUnixMs": e.last_seen_ms,
                    "idleExpiresAtUnixMs": e.last_seen_ms + ttl(e),
                })
            })
            .collect();
        rows.sort_by(|a, b| a["handle"].as_str().cmp(&b["handle"].as_str()));
        json!({"sessions": rows})
    }

    /// The masked handle of the session of `ctx` (what the Control Center lists), or `None` for a connection that cannot
    /// be named. The gateway adds it to `plan_submit` so a review can offer to end exactly that session's plan mode.
    pub fn handle(&self, ctx: &CallCtx, workspace: &str) -> Option<String> {
        Self::key_of(ctx, workspace).map(|k| handle_of(&k))
    }

    /// Owner action: ends plan mode of one session. Returns whether it existed.
    pub fn end(&self, handle: &str) -> bool {
        let mut g = self.lock();
        let found: Vec<Key> = g
            .entries
            .keys()
            .filter(|k| handle_of(k) == handle)
            .cloned()
            .collect();
        for k in &found {
            g.entries.remove(k);
            // Its own notice, and what the session was still to be told elsewhere about this one.
            g.notices
                .retain(|o, n| o != k && !(*n == Notice::OtherWorkspace && o.same_session(k)));
            g.told.retain(|o| !o.same_session(k));
        }
        self.persist(&mut g);
        !found.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codemcp_mcp::Era;

    fn ctx(caller: &str, session: Option<&str>) -> CallCtx {
        CallCtx {
            caller: caller.to_owned(),
            transport: "openai-tunnel".to_owned(),
            era: Era::Modern,
            request_id: "1".to_owned(),
            scopes: None,
            session: session.map(str::to_owned),
            tasks: false,
            mode: codemcp_mcp::McpMode::Direct,
        }
    }

    fn call(
        s: &PlanSessions,
        c: &CallCtx,
        tool: &str,
        cat: Category,
    ) -> Result<Admit, ProtocolError> {
        s.admit(c, "ws1:a", tool, cat, &json!({}))
    }

    fn enter(s: &PlanSessions, c: &CallCtx) {
        call(s, c, "plan_mode_enter", Category::Control).unwrap();
        s.enter(c, "ws1:a").unwrap();
    }

    #[test]
    fn planning_restricts_only_its_own_session() {
        let s = PlanSessions::memory();
        let (a, b) = (ctx("p", Some("openai:a")), ctx("p", Some("openai:b")));
        enter(&s, &a);
        assert!(call(&s, &a, "read_file", Category::Read).is_ok());
        assert!(call(&s, &a, "plan_update", Category::Write).is_ok());
        assert!(call(&s, &a, "write_file", Category::Write).is_err());
        assert!(call(&s, &a, "run_command", Category::Execute).is_err());
        assert!(call(&s, &a, "plan_progress", Category::Write).is_err());
        assert!(call(&s, &b, "write_file", Category::Write).is_ok());
        assert!(call(&s, &b, "run_command", Category::Execute).is_ok());
        // Another workspace is unaffected.
        assert!(
            s.admit(&a, "ws1:other", "write_file", Category::Write, &json!({}),)
                .is_ok()
        );
    }

    #[test]
    fn entering_needs_a_proved_session() {
        let s = PlanSessions::memory();
        let e = call(&s, &ctx("p", None), "plan_mode_enter", Category::Control).unwrap_err();
        assert_eq!(e.code, ErrorCode::UnsupportedCapability);
    }

    #[test]
    fn children_of_a_planner_stay_read_only() {
        let s = PlanSessions::memory();
        let a = ctx("p", Some("openai:a"));
        enter(&s, &a);
        let ok = |args: Value| s.admit(&a, "ws1:a", "subagent_start", Category::Control, &args);
        assert!(ok(json!({"task": "x"})).is_ok());
        assert!(ok(json!({"scopes": ["read"]})).is_ok());
        assert!(ok(json!({"scopes": ["read", "execute"]})).is_err());
        assert!(ok(json!({"tasks": [{"scopes": ["write"]}]})).is_err());
    }

    #[test]
    fn expiry_reports_once_and_ends_the_restriction() {
        let s = PlanSessions::memory();
        let a = ctx("p", Some("mcp-legacy"));
        enter(&s, &a);
        {
            let mut g = s.lock();
            for e in g.entries.values_mut() {
                e.last_seen_ms = now_ms() - LEGACY_TTL_MS - 1;
            }
        }
        let admit = call(&s, &a, "write_file", Category::Write).unwrap();
        assert_eq!(s.take_notice(&admit), Some(Notice::Expired));
        assert_eq!(s.take_notice(&admit), None);
        assert!(call(&s, &a, "write_file", Category::Write).is_ok());
    }

    #[test]
    fn a_planner_is_told_once_that_another_workspace_is_not_restricted() {
        let s = PlanSessions::memory();
        let (a, b) = (ctx("p", Some("openai:a")), ctx("p", Some("openai:b")));
        enter(&s, &a);
        let there = |c: &CallCtx| {
            let admit = s
                .admit(c, "ws1:other", "write_file", Category::Write, &json!({}))
                .unwrap();
            s.take_notice(&admit)
        };
        assert_eq!(there(&b), None, "another session never planned");
        assert_eq!(there(&a), Some(Notice::OtherWorkspace));
        assert_eq!(there(&a), None, "once");
        // Back in the first workspace it is restricted again; leaving it again is told again.
        assert!(call(&s, &a, "write_file", Category::Write).is_err());
        assert_eq!(there(&a), Some(Notice::OtherWorkspace));
        // Ended by the owner: nothing left to tell anywhere.
        let handle = s.list()["sessions"][0]["handle"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(s.end(&handle));
        assert_eq!(there(&a), None);
    }

    #[test]
    fn owner_can_end_a_session_and_stamped_sessions_survive_a_restart() {
        let dir = std::env::temp_dir().join(format!("plan-sessions-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("plan-sessions.json");
        let _ = std::fs::remove_file(&path);
        let s = PlanSessions::open(path.clone());
        let (st, lg) = (ctx("p", Some("openai:s")), ctx("p", Some("legacy-1")));
        enter(&s, &st);
        enter(&s, &lg);
        let s2 = PlanSessions::open(path.clone());
        assert!(call(&s2, &st, "write_file", Category::Write).is_err());
        assert!(call(&s2, &lg, "write_file", Category::Write).is_ok());
        let h = s2.list()["sessions"][0]["handle"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(s2.end(&h));
        assert!(call(&s2, &st, "write_file", Category::Write).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
