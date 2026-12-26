//! The profiles chosen per workspace, kept in the gateway's private state: a restart or a reloaded window never widens
//! what a caller sees.

use super::trust::save;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;

/// What narrows one workspace.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Selection {
    /// The profile chosen for the workspace.
    pub(super) workspace: Option<String>,
    /// Profiles of single inbound callers.
    pub(super) principals: BTreeMap<String, String>,
    /// The workspace's settings named a default profile when they were last read.
    pub(super) defaulted: bool,
}

/// The entry that records a default profile outside any workspace, which applies to all of them. No workspace identity
/// is empty.
const GLOBAL: &str = "";

/// By workspace identity.
#[derive(Default)]
pub(super) struct Selections {
    path: PathBuf,
    map: BTreeMap<String, Selection>,
    /// The file exists and cannot be read: what it narrowed is unknown, and it is never written over.
    unreadable: bool,
}

impl Selections {
    pub(super) fn open(path: PathBuf) -> Self {
        let read = match std::fs::read(&path) {
            Ok(b) => serde_json::from_slice(&b).ok(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(BTreeMap::new()),
            Err(_) => None,
        };
        Self {
            path,
            unreadable: read.is_none(),
            map: read.unwrap_or_default(),
        }
    }

    pub(super) fn unreadable(&self) -> bool {
        self.unreadable
    }

    pub(super) fn get(&self, workspace: &str) -> Option<&Selection> {
        self.map.get(workspace)
    }

    /// The global settings named a default profile when they were last read.
    pub(super) fn global_default(&self) -> bool {
        self.get(GLOBAL).is_some_and(|s| s.defaulted)
    }

    pub(super) fn set_global_default(&mut self, defaulted: bool) -> std::io::Result<()> {
        self.update(GLOBAL, |s| s.defaulted = defaulted)
    }

    /// Changes one workspace's selection; it takes effect only when it was saved.
    pub(super) fn update(
        &mut self,
        workspace: &str,
        change: impl FnOnce(&mut Selection),
    ) -> std::io::Result<()> {
        if self.unreadable {
            return Err(std::io::Error::other(
                "the saved profile choices cannot be read",
            ));
        }
        let old = self.map.get(workspace).cloned().unwrap_or_default();
        let mut new = old.clone();
        change(&mut new);
        if new == old {
            return Ok(());
        }
        let mut map = self.map.clone();
        if new == Selection::default() {
            map.remove(workspace);
        } else {
            map.insert(workspace.to_owned(), new);
        }
        save(&self.path, &map)?;
        self.map = map;
        Ok(())
    }
}
