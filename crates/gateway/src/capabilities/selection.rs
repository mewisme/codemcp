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

/// By workspace identity.
#[derive(Default)]
pub(super) struct Selections {
    path: PathBuf,
    map: BTreeMap<String, Selection>,
}

impl Selections {
    pub(super) fn open(path: PathBuf) -> Self {
        let map = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Self { path, map }
    }

    pub(super) fn get(&self, workspace: &str) -> Option<&Selection> {
        self.map.get(workspace)
    }

    /// Changes one workspace's selection; it takes effect only when it was saved.
    pub(super) fn update(
        &mut self,
        workspace: &str,
        change: impl FnOnce(&mut Selection),
    ) -> std::io::Result<()> {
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
