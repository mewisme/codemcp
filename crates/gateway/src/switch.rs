//! Changes of the active workspace, and telling the clients about them.
//!
//! A client whose connection follows the active workspace does not know that its paths and file contents are those of
//! another project now. So every client known before the change is owed a **notice**, whichever way the workspace
//! changed: its reads carry it, and its first call that changes something is returned once, without running, until it was
//! told. An OAuth connection that stays with the old workspace is refused anyway and owed nothing.
//!
//! The owner can also switch from outside the editor (the Telegram `/workspace` screen). The connections follow then:
//! every OAuth grant is moved with the activation and no client is refused for belonging to the old workspace.
//!
//! No call can be bound between the activation and the notices: binding takes the gate shared, whatever may grant the
//! lease takes it exclusively.

use crate::endpoint::write_json_private;
use crate::hub::{Hub, now_ms, perr};
use codemcp_coordinator::{Coordinator, State, Transfer};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock, RwLockReadGuard};

/// Clients remembered as seen in this run.
const MAX_SEEN: usize = 1024;

/// The workspace that was active last, and who still has to be told about the switch to it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Notice {
    generation: i64,
    /// Its name.
    workspace: String,
    /// Its identity; absent until an activation was seen.
    identity: Option<String>,
    owing: BTreeSet<String>,
}

/// Switch state of the gateway.
pub(crate) struct Switches {
    path: PathBuf,
    gate: RwLock<()>,
    notice: Mutex<Notice>,
    /// Last call of each client in this run, ms since the epoch.
    seen: Mutex<HashMap<String, u64>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Switches {
    pub fn open(state_dir: &Path) -> Self {
        let path = state_dir.join("workspace-switch.json");
        // A damaged file counts as none; the notice is advice, the fencing of old calls does not depend on it.
        let notice = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Self {
            path,
            gate: RwLock::new(()),
            notice: Mutex::new(notice),
            seen: Mutex::default(),
        }
    }

    /// Held while a call is bound to the active workspace.
    pub fn binding(&self) -> RwLockReadGuard<'_, ()> {
        self.gate.read().unwrap_or_else(PoisonError::into_inner)
    }

    fn set(&self, n: Notice) {
        let _ = write_json_private(&self.path, &n);
        *lock(&self.notice) = n;
    }

    /// Whether the activation of `identity` as `generation` is one the clients have to be told about. Another activation
    /// of the same workspace is not, but keeps what is owed.
    fn is_change(&self, identity: &str, generation: i64) -> bool {
        let mut n = lock(&self.notice);
        match n.identity.as_deref() {
            Some(last) if last != identity => return true,
            Some(_) if n.generation == generation => return false,
            _ => {}
        }
        n.identity = Some(identity.to_owned());
        n.generation = generation;
        let _ = write_json_private(&self.path, &*n);
        false
    }

    /// Notes a call of this client.
    pub fn seen(&self, principal: &str) {
        let mut m = lock(&self.seen);
        if m.len() >= MAX_SEEN && !m.contains_key(principal) {
            m.clear();
        }
        m.insert(principal.to_owned(), now_ms());
    }

    /// When any client last made a call in this run.
    pub fn last_call_ms(&self) -> Option<u64> {
        lock(&self.seen).values().max().copied()
    }

    /// The name of the workspace this client has to be told about, when it was not told yet. `settle` ends the notice.
    pub fn owed(&self, principal: &str, generation: u64, settle: bool) -> Option<String> {
        let mut n = lock(&self.notice);
        if u64::try_from(n.generation).ok() != Some(generation) || !n.owing.contains(principal) {
            return None;
        }
        if settle {
            n.owing.remove(principal);
            let _ = write_json_private(&self.path, &*n);
        }
        Some(n.workspace.clone())
    }
}

/// The sentence a client is told, on a read (`refused` false) or on the call that is returned.
pub(crate) fn notice_text(workspace: &str, refused: bool) -> String {
    let base = format!(
        "The owner switched CodeMCP to another workspace, {workspace:?}: paths, file contents and ids you got before belong to the previous one."
    );
    if refused {
        format!(
            "{base} This call did not run. Read again what you rely on, then make the call again if it is still right; no approval is needed for the switch"
        )
    } else {
        base
    }
}

/// Adds the notice to the result of a read.
pub(crate) fn annotate(payload: &mut Value, workspace: &str) {
    let text = notice_text(workspace, false);
    if let Some(o) = payload.as_object_mut()
        && let Some(c) = o
            .entry("content")
            .or_insert_with(|| json!([]))
            .as_array_mut()
    {
        c.push(json!({"type": "text", "text": text}));
    }
    if let Some(o) = payload
        .get_mut("structuredContent")
        .and_then(Value::as_object_mut)
    {
        o.insert("notice".to_owned(), json!(text));
    }
}

/// An open editor window as the switch screen shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OpenWindow {
    pub id: String,
    /// Workspace name (never a path).
    pub label: String,
    pub environment: String,
    pub active: bool,
    /// It has a folder and a workspace host, so it can become the active one.
    pub ready: bool,
}

impl Hub {
    /// Makes a change that may grant the lease. When it leaves another workspace active than the last one, every client
    /// that may remember that one is owed a notice before any call can be bound to the new one.
    pub(crate) fn move_lease<T>(&self, change: impl FnOnce(&mut Coordinator) -> T) -> T {
        let _gate = self
            .switches
            .gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        let out = change(&mut self.lock().coord);
        self.note_workspace();
        out
    }

    /// Records the active workspace and who has to be told about it. The caller holds the gate.
    fn note_workspace(&self) {
        let Ok(lease) = self.lease() else { return };
        let (State::Active, Some(identity)) = (lease.state, lease.workspace_identity) else {
            return;
        };
        if !self.switches.is_change(&identity, lease.generation) {
            return;
        }
        let mut owing = self.known_clients();
        owing.retain(|p| {
            !p.starts_with(crate::auth::OAUTH_PREFIX)
                || self.check_oauth_workspace(p, &identity).is_ok()
        });
        let workspace = self
            .open_windows()
            .into_iter()
            .find(|w| w.active)
            .map(|w| w.label)
            .unwrap_or_default();
        self.switches.set(Notice {
            generation: lease.generation,
            workspace,
            identity: Some(identity),
            owing,
        });
    }

    /// The connected editor windows, by name.
    pub(crate) fn open_windows(&self) -> Vec<OpenWindow> {
        let connected = self.connected_windows();
        let Ok(s) = self.lock().coord.snapshot() else {
            return Vec::new();
        };
        let mut out: Vec<OpenWindow> = s
            .windows
            .into_iter()
            .filter(|w| connected.contains(&w.info.window_id))
            .map(|w| OpenWindow {
                active: w.is_holder && s.lease.state == State::Active,
                ready: w.info.workspace_identity.is_some() && w.host_connected,
                id: w.info.window_id,
                label: w.info.label,
                environment: w.info.environment,
            })
            .collect();
        out.sort_by(|a, b| (&a.label, &a.id).cmp(&(&b.label, &b.id)));
        out
    }

    /// Every client that may remember the workspace that is active now.
    fn known_clients(&self) -> BTreeSet<String> {
        let mut known: BTreeSet<String> = lock(&self.switches.seen).keys().cloned().collect();
        known.extend(self.catalogs.principals());
        if let Some(o) = self.oauth_manager() {
            known.extend(
                o.grant_clients()
                    .into_iter()
                    .filter(|(_, _, live)| *live)
                    .map(|(p, _, _)| p),
            );
        }
        if self.tunnel_used_before() {
            known.insert(crate::tunnel::OPENAI_PRINCIPAL.to_owned());
        }
        known
    }

    /// Makes the workspace of the window `target` the active one. Refused, with the reason, while anything of the
    /// present workspace is running, waits for an approval or cannot be checked. Returns the name of the workspace.
    pub(crate) async fn switch_workspace(self: &Arc<Self>, target: &str) -> Result<String, String> {
        // No new effectful call is admitted from here on, whatever the way out.
        let _quiet = self.ops.quiesce();
        let before = self
            .lease()
            .map_err(|_| "coordination storage error".to_owned())?;
        match before.state {
            State::Blocked => {
                return Err(
                    "the active workspace is blocked; reconcile it in VS Code first".into(),
                );
            }
            State::Transferring => {
                return Err("the workspace is already being handed to another window".into());
            }
            State::Active if before.window_id.as_deref() == Some(target) => {
                return Err("this workspace is already active".into());
            }
            State::Active => self.refuse_running_work().await?,
            State::None => {}
        }
        let label = self
            .open_windows()
            .into_iter()
            .find(|w| w.id == target)
            .ok_or("the window is not open any more")
            .and_then(|w| {
                w.ready
                    .then_some(w.label)
                    .ok_or("the window has no folder, or its workspace host is not running")
            })?;
        self.activate_and_notify(target, &before)?;
        self.broadcast();
        Ok(label)
    }

    /// The part nothing may interleave with: no call is bound and no operation is admitted meanwhile.
    fn activate_and_notify(
        self: &Arc<Self>,
        target: &str,
        before: &codemcp_coordinator::Lease,
    ) -> Result<(), String> {
        let _gate = self
            .switches
            .gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        if self.ops.prompts() > 0 || self.tickets.open_calls() > 0 {
            return Err("a call is waiting for an approval; decide it first".into());
        }
        let generation = {
            let mut g = self.lock();
            let now = g.coord.lease().map_err(|e| perr(e).message)?;
            if now.generation != before.generation || now.state != before.state {
                return Err("the active workspace changed meanwhile; look again".into());
            }
            let open = g
                .coord
                .open_effectful(now.generation)
                .map_err(|e| perr(e).message)?;
            if open > 0 {
                return Err(format!("{open} operation(s) are still running"));
            }
            match g.coord.activate(target) {
                Ok(Transfer::Completed { generation }) => generation,
                other => {
                    drop(g);
                    return Err(match other {
                        Err(e) => perr(e).message,
                        Ok(_) => {
                            // Unreachable with nothing running; a handoff that waits still gets its deadline.
                            self.schedule_deadline();
                            "the handover did not complete; check VS Code".into()
                        }
                    });
                }
            }
        };
        if let (Some(o), Some(identity)) = (
            self.oauth_manager(),
            self.lease().ok().and_then(|l| l.workspace_identity),
        ) {
            o.move_grants(&identity, generation);
        }
        // A crash before this is made up for at the next start, which finds another workspace active than the last one.
        self.note_workspace();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_notice_is_owed_once_per_client_and_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("codemcp-switch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let s = Switches::open(&dir);
        s.set(Notice {
            generation: 4,
            workspace: "api".into(),
            identity: Some("ws-api".into()),
            owing: ["a".to_owned(), "b".to_owned()].into(),
        });
        assert_eq!(
            s.owed("a", 3, true),
            None,
            "another activation owes nothing"
        );
        assert_eq!(
            s.owed("a", 4, false).as_deref(),
            Some("api"),
            "a read does not settle it"
        );
        assert!(s.owed("a", 4, true).is_some());
        let again = Switches::open(&dir);
        assert_eq!(again.owed("a", 4, true), None);
        // The same workspace, released and activated again, still owes it; another one is a change.
        assert!(!again.is_change("ws-api", 5));
        assert!(again.is_change("ws-web", 6));
        assert!(again.owed("b", 5, true).is_some());
        assert_eq!(again.owed("c", 5, true), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
