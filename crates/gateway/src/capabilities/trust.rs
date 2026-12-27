//! What the owner trusted: the exact digest of a definition, per workspace for project scopes. Kept in the gateway's
//! private state (ADR-7). A file that cannot be read trusts nothing.
//!
//! It also remembers what each definition of a workspace hid, so that one revealed by the removal of a definition of
//! higher precedence is reviewed again, after a restart too. That review is owed by the workspace it happened in: a
//! global decision other workspaces rely on stays theirs.

use codemcp_capability_config::Scope;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

#[derive(Default, Clone, PartialEq, Serialize, Deserialize)]
struct File {
    entries: BTreeMap<String, String>,
    /// Decisions a workspace has to take again.
    #[serde(default)]
    review: BTreeSet<String>,
    /// Sources each definition of a workspace hid when it was last seen, by workspace and definition.
    #[serde(default)]
    shadowed: BTreeMap<String, BTreeSet<String>>,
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

/// Which definition a trust decision is about, and the workspace it is asked in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Key {
    entry: String,
    review: String,
}

/// Which definition a trust decision is about. `workspace` is the window's workspace identity and `root` the folder of
/// the project root; both only matter for project scopes.
pub(crate) fn key(scope: Scope, workspace: &str, root: &str, alias: &str) -> Key {
    let entry = match scope {
        Scope::Project => format!("project\n{workspace}\n{root}\n{alias}"),
        Scope::ProjectLocal => format!("projectLocal\n{workspace}\n{root}\n{alias}"),
        _ => format!("global\n{alias}"),
    };
    Key {
        review: format!("{workspace}\n{entry}"),
        entry,
    }
}

/// One definition of a workspace as it resolves now.
#[derive(Default)]
pub(crate) struct Seen {
    /// The sources in force, each with the decision it needs.
    pub(crate) in_force: BTreeMap<String, Key>,
    /// The sources they hide.
    pub(crate) shadowed: BTreeSet<String>,
}

/// Writes `value` beside `path` and renames it into place.
pub(super) fn save(path: &Path, value: &impl Serialize) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec(value)?)?;
    std::fs::rename(&tmp, path)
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

    pub(crate) fn status(&self, key: &Key, digest: &str) -> Trust {
        let file = self.file.lock().unwrap_or_else(PoisonError::into_inner);
        match file.entries.get(&key.entry) {
            _ if file.review.contains(&key.review) => Trust::Untrusted,
            None => Trust::Untrusted,
            Some(d) if d == digest => Trust::Trusted,
            Some(_) => Trust::Changed,
        }
    }

    /// Records (`Some`) or revokes (`None`) a decision; it takes effect only when it was saved.
    pub(crate) fn set(&self, key: Key, digest: Option<&str>) -> std::io::Result<()> {
        self.update(|file| match digest {
            Some(d) => {
                file.review.remove(&key.review);
                file.entries.insert(key.entry, d.to_owned());
            }
            None => {
                file.entries.remove(&key.entry);
            }
        })
    }

    /// Takes note of all definitions of `workspace`, by definition: a source in force now that was hidden before owes a
    /// new review.
    pub(crate) fn observe(
        &self,
        workspace: &str,
        seen: BTreeMap<String, Seen>,
        complete: bool,
    ) -> std::io::Result<()> {
        let prefix = format!("{workspace}\n");
        self.update(|file| {
            let mut records = BTreeMap::new();
            for (definition, now) in seen {
                let slot = format!("{prefix}{definition}");
                // Uncovering is flagged once: what is in force is no longer hidden, so a later look keeps the
                // owner's answer.
                if let Some(hidden) = file.shadowed.get_mut(&slot) {
                    for (source, key) in &now.in_force {
                        if hidden.remove(source) {
                            file.review.insert(key.review.clone());
                        }
                    }
                }
                let hidden: BTreeSet<String> = now
                    .shadowed
                    .into_iter()
                    .filter(|s| !now.in_force.contains_key(s))
                    .collect();
                if !hidden.is_empty() {
                    records.insert(slot, hidden);
                }
            }
            // With a file unread or in error, what it hid is kept for the next complete look.
            if complete {
                file.shadowed.retain(|slot, _| !slot.starts_with(&prefix));
            }
            for (slot, hidden) in records {
                if complete {
                    file.shadowed.insert(slot, hidden);
                } else {
                    file.shadowed.entry(slot).or_default().extend(hidden);
                }
            }
        })
    }

    fn update(&self, change: impl FnOnce(&mut File)) -> std::io::Result<()> {
        let mut file = self.file.lock().unwrap_or_else(PoisonError::into_inner);
        let mut next = file.clone();
        change(&mut next);
        if next != *file {
            save(&self.path, &next)?;
            *file = next;
        }
        Ok(())
    }
}
