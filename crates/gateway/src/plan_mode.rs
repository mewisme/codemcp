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
//! Role proof: a session that is bound to no managed agent is `Caller::Normal`, which includes a child that has not
//! claimed yet. While a claim is pending, plan mutations therefore need a *main attestation*: either given by
//! `plan_mode_enter` when no claim was pending, or by the owner in the Control Center.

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
/// Sessions refused during a claim window that the owner may enroll.
const MAX_CANDIDATES: usize = 16;
const CANDIDATE_TTL_MS: u64 = 10 * 60 * 1000;
const FILE_VERSION: u64 = 1;

/// Tools that change a plan (anything but a read).
fn is_plan_mutation(tool: &str, category: Category) -> bool {
    tool.starts_with("plan_") && category != Category::Read
}

/// Plan tools a planning session may not call: executing an approved plan belongs to the implementor.
fn denied_while_planning(tool: &str) -> bool {
    matches!(tool, "plan_progress" | "plan_complete")
}

/// Agent tools a planning session may use: research children read only.
fn is_agent_tool(tool: &str) -> bool {
    matches!(
        tool,
        "agent_list"
            | "agent_get"
            | "agent_poll"
            | "agent_send"
            | "agent_cancel"
            | "agent_spawn"
            | "agent_fanout"
            | "agent_revive"
    )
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

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    /// The session is restricted.
    planning: bool,
    /// The session is attested as a main agent (not a managed child).
    main: bool,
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
    /// Sessions whose plan mode ran out and whose next successful result must say so.
    notices: HashSet<Key>,
    /// Sessions refused a plan mutation during a claim window: the owner may enroll one as a main agent.
    candidates: HashMap<Key, u64>,
    persisted_ms: u64,
}

/// What the gate decided for one call.
#[derive(Debug, Clone, Default)]
pub struct Admit {
    /// The caller's session key, when it has one (used to deliver the expiry notice).
    key: Option<Key>,
    /// `plan_mode_enter` may attest the session as a main agent (no claim is pending).
    pub main_ok: bool,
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

    /// The gate every call of a session that is not a managed agent passes, after the call is bound to the current
    /// workspace and before anything is asked or dispatched. It is evaluated once, at admission: a call admitted
    /// before the session entered plan mode keeps its authority, a call admitted afterwards obeys it (that includes
    /// the tool calls of an eval cell that was already running: they carry the starting session).
    ///
    /// `claim_open` says that a managed agent is waiting to claim its session.
    pub fn admit(
        &self,
        ctx: &CallCtx,
        workspace: &str,
        tool: &str,
        category: Category,
        args: &Value,
        claim_open: bool,
    ) -> Result<Admit, ProtocolError> {
        let key = Self::key_of(ctx, workspace);
        let now = now_ms();
        let mut guard = self.lock();
        let g: &mut Inner = &mut guard;
        let mut planning = false;
        let mut main = false;
        if let Some(k) = &key {
            let snapshot = g.entries.get(k).map(|e| {
                (
                    e.planning,
                    e.main,
                    e.stamped,
                    now.saturating_sub(e.last_seen_ms) > ttl(e),
                )
            });
            match snapshot {
                Some((was_planning, _, _, true)) => {
                    g.entries.remove(k);
                    if was_planning {
                        if g.notices.len() < 64 {
                            g.notices.insert(k.clone());
                        }
                        self.persist(g);
                    }
                }
                Some((p, m, stamped, false)) => {
                    (planning, main) = (p, m);
                    if let Some(e) = g.entries.get_mut(k) {
                        e.last_seen_ms = now;
                    }
                    if stamped && now.saturating_sub(g.persisted_ms) > 60_000 {
                        self.persist(g);
                    }
                }
                None => {}
            }
        }
        if tool == "plan_mode_enter" {
            let Some(k) = &key else {
                return Err(ProtocolError::new(
                    ErrorCode::UnsupportedCapability,
                    "plan mode needs a client that identifies its conversation (an MCP session id, or the ChatGPT conversation stamp); this connection does not, so plan mode cannot be limited to one agent",
                ));
            };
            if claim_open && !main {
                Self::remember_candidate(g, k.clone(), now);
                return Err(denied(
                    "a managed agent is waiting to claim its session, so this session cannot yet prove it is a main agent; ask the owner to enroll it in the Control Center (Plans), or try again when no claim is pending",
                ));
            }
            return Ok(Admit {
                key,
                main_ok: !claim_open,
            });
        }
        if planning {
            let ok = category == Category::Read
                || (tool.starts_with("plan_") && !denied_while_planning(tool))
                || (is_agent_tool(tool) && scopes_read_only(args));
            if !ok {
                return Err(denied(format!(
                    "this session is in plan mode: {tool} is not available while planning (reading, editing work plans and read-only research agents are); the owner can end plan mode in the Control Center (Plans)"
                )));
            }
        } else if is_plan_mutation(tool, category)
            && claim_open
            && !main
            && let Some(k) = &key
        {
            Self::remember_candidate(g, k.clone(), now);
            return Err(denied(
                "a managed agent is waiting to claim its session, so this session cannot yet prove it is a main agent and may not change plans; ask the owner to enroll it in the Control Center (Plans), or try again when no claim is pending",
            ));
        } else if is_plan_mutation(tool, category) && claim_open && !main {
            return Err(denied(
                "a managed agent is waiting to claim its session and this connection cannot be told apart from it, so plans cannot be changed right now",
            ));
        }
        Ok(Admit {
            key,
            main_ok: false,
        })
    }

    fn remember_candidate(g: &mut Inner, k: Key, now: u64) {
        g.candidates
            .retain(|_, at| now.saturating_sub(*at) < CANDIDATE_TTL_MS);
        if g.candidates.len() < MAX_CANDIDATES || g.candidates.contains_key(&k) {
            g.candidates.insert(k, now);
        }
    }

    /// Puts the session of `ctx` into plan mode (the `plan_mode_enter` tool). `admit` has already refused a caller
    /// without a session or a role.
    pub fn enter(
        &self,
        ctx: &CallCtx,
        workspace: &str,
        admit: &Admit,
    ) -> Result<Value, ProtocolError> {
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
            main: false,
            stamped,
            entered_ms: now,
            last_seen_ms: now,
        });
        let already = e.planning;
        e.planning = true;
        e.main |= admit.main_ok;
        e.last_seen_ms = now;
        if !already {
            e.entered_ms = now;
        }
        let expires = now + ttl(e);
        g.notices.remove(&key);
        g.candidates.remove(&key);
        self.persist(&mut g);
        Ok(json!({
            "planMode": "active",
            "alreadyActive": already,
            "sessionKind": if stamped { "conversation-stamp" } else { "mcp-session" },
            "idleExpiresAtUnixMs": expires,
            "idleTtlMs": if stamped { STAMPED_TTL_MS } else { LEGACY_TTL_MS },
            "allowed": "reading, work plan tools and read-only research agents (agent_spawn with read scope only)",
            "blocked": "every call that writes, deletes, executes or uses the network, and plan_progress / plan_complete",
            "next": "Research with read tools and read-only agents, write the plan with plan_create, plan_patch and plan_ledger_update, check it with plan_lint and plan_status, then plan_submit. A person reviews and approves it in the Control Center (Plans). See codemcp://help/plans/workflow.",
        }))
    }

    /// The expiry notice a session still owes, delivered once with its next successful result.
    pub fn take_notice(&self, admit: &Admit) -> bool {
        let Some(k) = &admit.key else { return false };
        self.lock().notices.remove(k)
    }

    /// Sessions for the Control Center: masked handle, principal, ingress, workspace, state and idle expiry.
    pub fn list(&self) -> Value {
        let now = now_ms();
        let mut g = self.lock();
        g.candidates
            .retain(|_, at| now.saturating_sub(*at) < CANDIDATE_TTL_MS);
        let mut rows: Vec<Value> = g
            .entries
            .iter()
            .filter(|(_, e)| now.saturating_sub(e.last_seen_ms) <= ttl(e))
            .map(|(k, e)| {
                json!({
                    "handle": handle_of(k),
                    "principal": k.principal,
                    "transport": k.transport,
                    "workspace": k.workspace,
                    "state": if e.planning { "planning" } else { "enrolled" },
                    "main": e.main,
                    "stamped": e.stamped,
                    "enteredAtUnixMs": e.entered_ms,
                    "lastSeenUnixMs": e.last_seen_ms,
                    "idleExpiresAtUnixMs": e.last_seen_ms + ttl(e),
                })
            })
            .collect();
        for (k, at) in &g.candidates {
            if !g.entries.contains_key(k) {
                rows.push(json!({
                    "handle": handle_of(k),
                    "principal": k.principal,
                    "transport": k.transport,
                    "workspace": k.workspace,
                    "state": "awaiting-enrollment",
                    "main": false,
                    "stamped": is_stamped(&k.session),
                    "enteredAtUnixMs": at,
                    "lastSeenUnixMs": at,
                    "idleExpiresAtUnixMs": at + CANDIDATE_TTL_MS,
                }));
            }
        }
        rows.sort_by(|a, b| a["handle"].as_str().cmp(&b["handle"].as_str()));
        json!({"sessions": rows})
    }

    /// The masked handle of the session of `ctx` (what the Control Center lists), or `None` for a connection that cannot
    /// be named. The gateway adds it to `plan_submit` so a review can offer to end exactly that session's plan mode.
    pub fn handle(&self, ctx: &CallCtx, workspace: &str) -> Option<String> {
        Self::key_of(ctx, workspace).map(|k| handle_of(&k))
    }

    /// Owner action: ends plan mode (and any attestation) of one session. Returns whether it existed.
    pub fn end(&self, handle: &str) -> bool {
        let mut g = self.lock();
        let found: Vec<Key> = g
            .entries
            .keys()
            .chain(g.candidates.keys())
            .filter(|k| handle_of(k) == handle)
            .cloned()
            .collect();
        for k in &found {
            g.entries.remove(k);
            g.candidates.remove(k);
            g.notices.remove(k);
        }
        self.persist(&mut g);
        !found.is_empty()
    }

    /// Owner action: attests a session that was refused during a claim window as a main agent.
    pub fn enroll(&self, handle: &str) -> bool {
        let now = now_ms();
        let mut g = self.lock();
        let Some(k) = g
            .candidates
            .keys()
            .find(|k| handle_of(k) == handle)
            .cloned()
        else {
            return false;
        };
        g.candidates.remove(&k);
        let stamped = is_stamped(&k.session);
        g.entries.insert(
            k,
            Entry {
                planning: false,
                main: true,
                stamped,
                entered_ms: now,
                last_seen_ms: now,
            },
        );
        self.persist(&mut g);
        true
    }

    /// A session became bound to a managed agent: it never keeps a main attestation or a restriction of its own.
    pub fn forget_child(&self, ctx: &CallCtx, workspace: &str) {
        let Some(k) = Self::key_of(ctx, workspace) else {
            return;
        };
        let mut g = self.lock();
        if g.entries.remove(&k).is_some() {
            self.persist(&mut g);
        }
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
        claim: bool,
    ) -> Result<Admit, ProtocolError> {
        s.admit(c, "ws1:a", tool, cat, &json!({}), claim)
    }

    fn enter(s: &PlanSessions, c: &CallCtx, claim: bool) {
        let a = call(s, c, "plan_mode_enter", Category::Control, claim).unwrap();
        s.enter(c, "ws1:a", &a).unwrap();
    }

    #[test]
    fn planning_restricts_only_its_own_session() {
        let s = PlanSessions::memory();
        let (a, b) = (ctx("p", Some("openai:a")), ctx("p", Some("openai:b")));
        enter(&s, &a, false);
        assert!(call(&s, &a, "read_file", Category::Read, false).is_ok());
        assert!(call(&s, &a, "plan_update", Category::Write, false).is_ok());
        assert!(call(&s, &a, "write_file", Category::Write, false).is_err());
        assert!(call(&s, &a, "run_command", Category::Execute, false).is_err());
        assert!(call(&s, &a, "plan_progress", Category::Write, false).is_err());
        assert!(call(&s, &b, "write_file", Category::Write, false).is_ok());
        assert!(call(&s, &b, "run_command", Category::Execute, false).is_ok());
        // Another workspace is unaffected.
        assert!(
            s.admit(
                &a,
                "ws1:other",
                "write_file",
                Category::Write,
                &json!({}),
                false
            )
            .is_ok()
        );
    }

    #[test]
    fn entering_needs_a_proved_session() {
        let s = PlanSessions::memory();
        let e = call(
            &s,
            &ctx("p", None),
            "plan_mode_enter",
            Category::Control,
            false,
        )
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::UnsupportedCapability);
    }

    #[test]
    fn children_of_a_planner_stay_read_only() {
        let s = PlanSessions::memory();
        let a = ctx("p", Some("openai:a"));
        enter(&s, &a, false);
        let ok = |args: Value| s.admit(&a, "ws1:a", "agent_spawn", Category::Control, &args, false);
        assert!(ok(json!({"prompt": "x"})).is_ok());
        assert!(ok(json!({"scopes": ["read"]})).is_ok());
        assert!(ok(json!({"scopes": ["read", "execute"]})).is_err());
        assert!(ok(json!({"tasks": [{"scopes": ["write"]}]})).is_err());
    }

    #[test]
    fn claim_window_needs_a_main_attestation() {
        let s = PlanSessions::memory();
        let stranger = ctx("p", Some("openai:x"));
        assert!(call(&s, &stranger, "plan_update", Category::Write, true).is_err());
        assert!(call(&s, &stranger, "plan_mode_enter", Category::Control, true).is_err());
        // Reads and ordinary tools are not this gate's business.
        assert!(call(&s, &stranger, "plan_read", Category::Read, true).is_ok());
        // A planner that entered while no claim was pending keeps its attestation.
        let planner = ctx("p", Some("openai:y"));
        enter(&s, &planner, false);
        assert!(call(&s, &planner, "plan_update", Category::Write, true).is_ok());
        // The owner can enroll the refused session.
        let listed = s.list();
        let h = listed["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["state"] == "awaiting-enrollment")
            .unwrap()["handle"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(s.enroll(&h));
        assert!(call(&s, &stranger, "plan_update", Category::Write, true).is_ok());
    }

    #[test]
    fn a_bound_child_loses_its_attestation() {
        let s = PlanSessions::memory();
        let a = ctx("p", Some("openai:a"));
        enter(&s, &a, false);
        s.forget_child(&a, "ws1:a");
        assert!(call(&s, &a, "plan_update", Category::Write, true).is_err());
        assert!(call(&s, &a, "write_file", Category::Write, false).is_ok());
    }

    #[test]
    fn expiry_reports_once_and_ends_the_restriction() {
        let s = PlanSessions::memory();
        let a = ctx("p", Some("mcp-legacy"));
        enter(&s, &a, false);
        {
            let mut g = s.lock();
            for e in g.entries.values_mut() {
                e.last_seen_ms = now_ms() - LEGACY_TTL_MS - 1;
            }
        }
        let admit = call(&s, &a, "write_file", Category::Write, false).unwrap();
        assert!(s.take_notice(&admit));
        assert!(!s.take_notice(&admit));
        assert!(call(&s, &a, "write_file", Category::Write, false).is_ok());
    }

    #[test]
    fn owner_can_end_a_session_and_stamped_sessions_survive_a_restart() {
        let dir = std::env::temp_dir().join(format!("plan-sessions-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("plan-sessions.json");
        let _ = std::fs::remove_file(&path);
        let s = PlanSessions::open(path.clone());
        let (st, lg) = (ctx("p", Some("openai:s")), ctx("p", Some("legacy-1")));
        enter(&s, &st, false);
        enter(&s, &lg, false);
        let s2 = PlanSessions::open(path.clone());
        assert!(call(&s2, &st, "write_file", Category::Write, false).is_err());
        assert!(call(&s2, &lg, "write_file", Category::Write, false).is_ok());
        let h = s2.list()["sessions"][0]["handle"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(s2.end(&h));
        assert!(call(&s2, &st, "write_file", Category::Write, false).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
