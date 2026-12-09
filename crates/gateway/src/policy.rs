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
    /// Commands run without a prompt; writes, network and control still ask.
    AutoExecute,
    /// Writes and commands run without a prompt; network and control still ask.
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
                "Commands and test runs start without asking. Edits, web actions and control still ask."
            }
            Mode::TrustedWorkspace => {
                "Edits and commands run without asking. Web actions and control still ask."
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

    /// Changes the mode and persists it (resetting to the default removes the entry).
    pub fn set(&self, workspace: &str, mode: Mode) -> std::io::Result<()> {
        let snapshot = {
            let mut m = self.lock();
            if mode == Mode::DEFAULT {
                m.remove(workspace);
            } else {
                m.insert(workspace.to_owned(), mode);
            }
            m.iter()
                .map(|(k, v)| (k.clone(), json!(v.id())))
                .collect::<serde_json::Map<_, _>>()
        };
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(
            &tmp,
            json!({"version": 1, "workspaces": snapshot}).to_string(),
        )?;
        std::fs::rename(&tmp, &self.path)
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
        s.set("ws1:a", Mode::FullControl).unwrap();
        s.set("ws1:b", Mode::ReadOnly).unwrap();
        let again = PolicyStore::open(path.clone());
        assert_eq!(again.mode("ws1:a"), Mode::FullControl);
        assert_eq!(again.mode("ws1:b"), Mode::ReadOnly);
        assert_eq!(
            again.mode("ws1:c"),
            Mode::Ask,
            "another workspace is untouched"
        );
        again.set("ws1:a", Mode::Ask).unwrap();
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
}
