//! Permission modes: how the approval step treats each tool category. This is the only place that decides it.
//!
//! A mode only chooses between *asking the person*, *proceeding without a prompt* and *refusing*. It never grants
//! authority: authentication, ingress scopes, Workspace Trust, resource ownership, argument validation, path guards,
//! rate limits, the per-call review and the audit trail all run before and regardless of it.

use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

/// A permission mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Mode {
    /// Reading only; everything effectful is refused.
    ReadOnly,
    /// Every effectful call asks (the default).
    Ask,
    /// Commands and scripts (in a page too) run without a prompt; writes, network and control still ask.
    AutoExecute,
    /// Writes, commands and scripts (in a page too) run without a prompt; network and control still ask.
    TrustedWorkspace,
    /// Nothing asks (everything that is otherwise authorized).
    FullControl,
}

/// What the mode decides for one category.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// Reads: no approval step exists.
    Allow,
    /// Refused before anything runs.
    Deny,
    /// The person is asked.
    Ask,
    /// Runs without a prompt.
    Auto,
}

impl Verdict {
    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Verdict::Allow => "allow",
            Verdict::Deny => "deny",
            Verdict::Ask => "ask",
            Verdict::Auto => "auto",
        }
    }
}

/// Every mode, in the order they are offered.
pub const MODES: [Mode; 5] = [
    Mode::ReadOnly,
    Mode::Ask,
    Mode::AutoExecute,
    Mode::TrustedWorkspace,
    Mode::FullControl,
];

const CATEGORIES: [Category; 5] = [
    Category::Read,
    Category::Write,
    Category::Execute,
    Category::Network,
    Category::Control,
];

impl Mode {
    /// The default for every workspace, including every existing install.
    pub const DEFAULT: Mode = Mode::Ask;

    /// Wire id.
    pub fn id(self) -> &'static str {
        match self {
            Mode::ReadOnly => "read_only",
            Mode::Ask => "ask",
            Mode::AutoExecute => "auto_execute",
            Mode::TrustedWorkspace => "trusted_workspace",
            Mode::FullControl => "full_control",
        }
    }

    /// Parses a wire id.
    pub fn parse(s: &str) -> Option<Mode> {
        MODES.into_iter().find(|m| m.id() == s)
    }

    fn label(self) -> &'static str {
        match self {
            Mode::ReadOnly => "Read Only",
            Mode::Ask => "Ask for Approval",
            Mode::AutoExecute => "Auto Execute",
            Mode::TrustedWorkspace => "Trusted Workspace",
            Mode::FullControl => "Full Control",
        }
    }

    fn description(self) -> &'static str {
        match self {
            Mode::ReadOnly => {
                "MCP clients can read and search. Anything that changes something is refused."
            }
            Mode::Ask => "Reads run. Every change, command, web action and control asks you first.",
            Mode::AutoExecute => {
                "Commands, test runs, code cells and page scripts start without asking. Edits, other web actions and control still ask."
            }
            Mode::TrustedWorkspace => {
                "Edits, commands, code cells and page scripts run without asking. Other web actions and control still ask."
            }
            Mode::FullControl => "Nothing asks. Only for a workspace and clients you fully trust.",
        }
    }

    /// The decision for `category`.
    pub fn verdict(self, category: Category) -> Verdict {
        use Category::{Control, Execute, Network, Read, Write};
        use Verdict::{Allow, Ask, Auto, Deny};
        match (self, category) {
            (_, Read) => Allow,
            (Mode::ReadOnly, _) => Deny,
            (Mode::Ask, _) => Ask,
            (Mode::AutoExecute, Execute) => Auto,
            (Mode::AutoExecute, Write | Network | Control) => Ask,
            (Mode::TrustedWorkspace, Write | Execute) => Auto,
            (Mode::TrustedWorkspace, Network | Control) => Ask,
            (Mode::FullControl, _) => Auto,
        }
    }
}

fn row(m: Mode) -> Value {
    let mut o = serde_json::Map::new();
    for c in CATEGORIES {
        o.insert(c.as_str().to_owned(), json!(m.verdict(c).as_str()));
    }
    Value::Object(o)
}

/// What each mode still does not change. Shown next to the matrix so a mode is never read as more than it is.
pub fn restrictions() -> Vec<&'static str> {
    vec![
        "Sign-in, the scopes of each connection (a limited tunnel or key stays limited), Workspace Trust and rate limits apply in every mode.",
        "Callers still only see and stop their own work; arguments are still validated and paths stay inside the workspace.",
        "Credential files and other protected paths are still refused, and every call is still recorded (metadata only).",
        "Stopping your own task, process, test or browser session never asks, in any mode.",
    ]
}

/// The persisted mode of each workspace (by workspace identity).
pub struct PolicyStore {
    path: PathBuf,
    modes: Mutex<BTreeMap<String, Mode>>,
    /// Serializes writers so the file always holds the state that was last published.
    writer: Mutex<()>,
}

impl PolicyStore {
    /// Opens the store. A missing or unreadable file means every workspace uses the default; a mode is never inferred.
    pub fn open(path: PathBuf) -> Self {
        let modes = std::fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.get("workspaces").and_then(Value::as_object).cloned())
            .map(|o| {
                o.into_iter()
                    .filter_map(|(k, v)| Mode::parse(v.as_str()?).map(|m| (k, m)))
                    .collect()
            })
            .unwrap_or_default();
        Self {
            path,
            modes: Mutex::new(modes),
            writer: Mutex::new(()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Mode>> {
        self.modes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The mode in force for a workspace.
    pub fn mode(&self, workspace: &str) -> Mode {
        self.lock().get(workspace).copied().unwrap_or(Mode::DEFAULT)
    }

    /// Changes the mode as one transaction. The intended map is written to disk first (private temporary file,
    /// flushed, renamed); only when that succeeded is the new mode published, and `on_change` (which ends the session
    /// grants) runs inside the same critical section, so no request ever sees the new mode with grants of the old
    /// one. A failed save changes nothing: the old mode stays in force, in memory and on disk. Concurrent calls are
    /// serialized. Returns whether the mode changed (resetting to the default removes the entry).
    pub fn set(
        &self,
        workspace: &str,
        mode: Mode,
        on_change: impl FnOnce(),
    ) -> std::io::Result<bool> {
        let _writer = self
            .writer
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut next = self.lock().clone();
        let before = next.get(workspace).copied().unwrap_or(Mode::DEFAULT);
        if mode == Mode::DEFAULT {
            next.remove(workspace);
        } else {
            next.insert(workspace.to_owned(), mode);
        }
        let snapshot = next
            .iter()
            .map(|(k, v)| (k.clone(), json!(v.id())))
            .collect::<serde_json::Map<_, _>>();
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        crate::endpoint::write_json_private(
            &self.path,
            &json!({"version": 1, "workspaces": snapshot}),
        )?;
        let mut live = self.lock();
        *live = next;
        let changed = before != mode;
        if changed {
            on_change();
        }
        Ok(changed)
    }

    /// `policy.get` / `policy.set` answer for a workspace (`None`: no workspace is active, the default is described).
    pub fn describe(&self, workspace: Option<&str>) -> Value {
        let mode = workspace.map_or(Mode::DEFAULT, |w| self.mode(w));
        let mut matrix = serde_json::Map::new();
        for m in MODES {
            matrix.insert(m.id().to_owned(), row(m));
        }
        json!({
            "mode": mode.id(),
            "label": mode.label(),
            "default": Mode::DEFAULT.id(),
            "modes": MODES.iter().map(|m| json!({"id": m.id(), "label": m.label(), "description": m.description()})).collect::<Vec<_>>(),
            "matrix": matrix,
            "effective": row(mode),
            "restrictions": restrictions(),
            "workspace": workspace,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_matrix_is_exactly_the_documented_one() {
        use Category::{Control, Execute, Network, Read, Write};
        use Verdict::{Allow, Ask, Auto, Deny};
        let expect = [
            (Mode::ReadOnly, [Allow, Deny, Deny, Deny, Deny]),
            (Mode::Ask, [Allow, Ask, Ask, Ask, Ask]),
            (Mode::AutoExecute, [Allow, Ask, Auto, Ask, Ask]),
            (Mode::TrustedWorkspace, [Allow, Auto, Auto, Ask, Ask]),
            (Mode::FullControl, [Allow, Auto, Auto, Auto, Auto]),
        ];
        for (m, row) in expect {
            for (c, v) in [Read, Write, Execute, Network, Control]
                .into_iter()
                .zip(row)
            {
                assert_eq!(m.verdict(c), v, "{} / {}", m.id(), c.as_str());
            }
        }
    }

    #[test]
    fn modes_persist_per_workspace_and_default_to_ask() {
        let dir = std::env::temp_dir().join(format!("cm-policy-{}", std::process::id()));
        let path = dir.join("permissions.json");
        let _ = std::fs::remove_dir_all(&dir);
        let s = PolicyStore::open(path.clone());
        assert_eq!(s.mode("ws1:a"), Mode::Ask);
        s.set("ws1:a", Mode::FullControl, || {}).unwrap();
        s.set("ws1:b", Mode::ReadOnly, || {}).unwrap();
        let again = PolicyStore::open(path.clone());
        assert_eq!(again.mode("ws1:a"), Mode::FullControl);
        assert_eq!(again.mode("ws1:b"), Mode::ReadOnly);
        assert_eq!(
            again.mode("ws1:c"),
            Mode::Ask,
            "another workspace is untouched"
        );
        again.set("ws1:a", Mode::Ask, || {}).unwrap();
        assert_eq!(PolicyStore::open(path).mode("ws1:a"), Mode::Ask);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_damaged_or_foreign_file_never_raises_a_mode() {
        let dir = std::env::temp_dir().join(format!("cm-policy-bad-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("permissions.json");
        std::fs::write(&path, "{ not json").unwrap();
        assert_eq!(PolicyStore::open(path.clone()).mode("x"), Mode::Ask);
        std::fs::write(&path, r#"{"workspaces":{"x":"root","y":"full_control"}}"#).unwrap();
        let s = PolicyStore::open(path);
        assert_eq!(s.mode("x"), Mode::Ask, "an unknown mode is ignored");
        assert_eq!(s.mode("y"), Mode::FullControl);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cm-policy-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_failed_save_changes_nothing_and_never_ends_grants() {
        // The target is a directory: the final rename must fail.
        let dir = temp("rename");
        let path = dir.join("permissions.json");
        let s = PolicyStore::open(path.clone());
        s.set("w", Mode::TrustedWorkspace, || {}).unwrap();
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        let mut ended = false;
        assert!(s.set("w", Mode::FullControl, || ended = true).is_err());
        assert_eq!(
            s.mode("w"),
            Mode::TrustedWorkspace,
            "old mode still in force"
        );
        assert!(!ended, "grants of the old mode are untouched");
        assert!(s.set("w", Mode::ReadOnly, || ended = true).is_err());
        assert_eq!(
            s.mode("w"),
            Mode::TrustedWorkspace,
            "lowering fails closed too: nothing half-applied"
        );
        let leftovers = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .count();
        assert_eq!(leftovers, 0, "no temporary file is left behind");

        // The directory cannot be created: the write itself fails.
        let blocker = temp("write").join("file");
        std::fs::write(&blocker, "x").unwrap();
        let t = PolicyStore::open(blocker.join("sub").join("permissions.json"));
        assert!(t.set("w", Mode::FullControl, || ended = true).is_err());
        assert_eq!(t.mode("w"), Mode::Ask);
        assert!(!ended);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn grants_end_with_the_change_and_only_when_the_mode_really_changed() {
        let dir = temp("grants");
        let s = PolicyStore::open(dir.join("permissions.json"));
        let mut n = 0;
        assert!(s.set("w", Mode::TrustedWorkspace, || n += 1).unwrap());
        assert!(!s.set("w", Mode::TrustedWorkspace, || n += 1).unwrap());
        assert!(s.set("w", Mode::Ask, || n += 1).unwrap());
        assert_eq!(n, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_changes_leave_the_file_equal_to_the_live_state() {
        let dir = temp("race");
        let path = dir.join("permissions.json");
        let s = std::sync::Arc::new(PolicyStore::open(path.clone()));
        let handles: Vec<_> = (0..16)
            .map(|i| {
                let s = s.clone();
                std::thread::spawn(move || {
                    let ws = format!("w{}", i % 4);
                    let m = MODES[1 + i % 4];
                    s.set(&ws, m, || {}).unwrap();
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        let reopened = PolicyStore::open(path);
        for i in 0..4 {
            let ws = format!("w{i}");
            assert_eq!(reopened.mode(&ws), s.mode(&ws), "{ws}: disk matches memory");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
