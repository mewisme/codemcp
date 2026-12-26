//! What the owner trusted: the exact digest of a definition, per workspace for project scopes. Kept in the gateway's
//! private state (ADR-7). A file that cannot be read trusts nothing.

use codemcp_capability_config::Scope;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};

#[derive(Default, Serialize, Deserialize)]
struct File {
    entries: BTreeMap<String, String>,
}

/// How the current definition compares with what was trusted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Trust {
    Trusted,
    Untrusted,
    Changed,
}

impl Trust {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Trust::Trusted => "trusted",
            Trust::Untrusted => "untrusted",
            Trust::Changed => "changed",
        }
    }
}

/// Which definition a trust decision is about. `workspace` is the window's workspace identity and `root` the folder of
/// the project root; both only matter for project scopes.
pub(crate) fn key(scope: Scope, workspace: &str, root: &str, alias: &str) -> String {
    match scope {
        Scope::Project => format!("project\n{workspace}\n{root}\n{alias}"),
        Scope::ProjectLocal => format!("projectLocal\n{workspace}\n{root}\n{alias}"),
        _ => format!("global\n{alias}"),
    }
}

pub(crate) struct TrustStore {
    path: PathBuf,
    file: Mutex<File>,
}

impl TrustStore {
    pub(crate) fn open(path: PathBuf) -> Self {
        let file = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Self {
            path,
            file: Mutex::new(file),
        }
    }

    pub(crate) fn status(&self, key: &str, digest: &str) -> Trust {
        let file = self.file.lock().unwrap_or_else(PoisonError::into_inner);
        match file.entries.get(key) {
            None => Trust::Untrusted,
            Some(d) if d == digest => Trust::Trusted,
            Some(_) => Trust::Changed,
        }
    }

    /// Records (`Some`) or revokes (`None`) a decision; it takes effect only when it was saved.
    pub(crate) fn set(&self, key: String, digest: Option<&str>) -> std::io::Result<()> {
        let mut file = self.file.lock().unwrap_or_else(PoisonError::into_inner);
        let mut next = File {
            entries: file.entries.clone(),
        };
        match digest {
            Some(d) => next.entries.insert(key, d.to_owned()),
            None => next.entries.remove(&key),
        };
        let tmp = self.path.with_extension("tmp");
        std::fs::write(&tmp, serde_json::to_vec(&next)?)?;
        std::fs::rename(&tmp, &self.path)?;
        *file = next;
        Ok(())
    }
}
