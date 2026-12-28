//! The profiles chosen per workspace, kept in the gateway's private state: a restart or a reloaded window never widens
//! what a caller sees.

use super::WindowSnapshot;
use super::trust::save;
use codemcp_capability_config::{Profile, Resolved, Scope, ServerState};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

/// One definition a chosen profile's name stood for.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Pin {
    scope: Scope,
    /// The folder of a project definition.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    folder: Option<String>,
    /// The content of a project definition, which the repository can change. Missing for a global one, which only the
    /// owner writes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    digest: Option<String>,
}

fn project(scope: Scope) -> bool {
    matches!(scope, Scope::Project | Scope::ProjectLocal)
}

fn folder<'a>(snap: &'a WindowSnapshot, profile: &Resolved<Profile>) -> Option<&'a str> {
    let index = usize::try_from(profile.root?).ok()?;
    snap.folders.get(index).map(String::as_str)
}

impl Pin {
    fn matches(&self, snap: &WindowSnapshot, profile: &Resolved<Profile>) -> bool {
        self.scope == profile.source.scope
            && self.folder.as_deref() == folder(snap, profile)
            && (!project(self.scope) || self.digest.as_deref() == Some(&*profile.digest))
    }
}

fn named<'a>(
    snap: &'a WindowSnapshot,
    name: &str,
) -> impl Iterator<Item = &'a Resolved<Profile>> + use<'a> {
    let name = name.to_owned();
    snap.resolution
        .profiles
        .iter()
        .filter(move |p| p.name == name)
}

/// The definitions the profile `name` stands for now.
fn pins(snap: &WindowSnapshot, name: &str) -> Vec<Pin> {
    named(snap, name)
        .map(|p| Pin {
            scope: p.source.scope,
            folder: folder(snap, p).map(str::to_owned),
            digest: project(p.source.scope).then(|| p.digest.clone()),
        })
        .collect()
}

/// What narrows one workspace.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Selection {
    /// The profile chosen for the workspace.
    pub(super) workspace: Option<String>,
    /// Profiles of single inbound callers.
    pub(super) principals: BTreeMap<String, String>,
    /// What the chosen names stood for when the owner chose them, by name.
    pins: BTreeMap<String, Vec<Pin>>,
    /// The workspace's settings named a default profile when they were last read.
    pub(super) defaulted: bool,
}

impl Selection {
    /// The names in use.
    pub(super) fn chosen(&self) -> BTreeSet<&str> {
        let all = self.workspace.iter().chain(self.principals.values());
        all.map(String::as_str).collect()
    }

    /// The profile `name` for the workspace, or for one caller; none takes the choice back. What the name stands for
    /// now is what was chosen.
    pub(super) fn choose(
        &mut self,
        snap: &WindowSnapshot,
        principal: Option<&str>,
        name: Option<&str>,
    ) {
        match (principal, name) {
            (None, name) => self.workspace = name.map(str::to_owned),
            (Some(p), None) => {
                self.principals.remove(p);
            }
            (Some(p), Some(name)) => {
                self.principals.insert(p.to_owned(), name.to_owned());
            }
        }
        if let Some(name) = name {
            self.pins.insert(name.to_owned(), pins(snap, name));
        }
        let used: BTreeSet<String> = self.chosen().into_iter().map(str::to_owned).collect();
        self.pins.retain(|name, _| used.contains(name));
    }

    /// Whether every definition `name` stood for when it was chosen is still in force. More definitions of the name only
    /// narrow, as all of them apply together.
    pub(super) fn holds(&self, snap: &WindowSnapshot, name: &str) -> bool {
        self.pins.get(name).is_none_or(|pins| {
            pins.iter()
                .all(|pin| named(snap, name).any(|p| pin.matches(snap, p)))
        })
    }

    /// Pins the choices saved before pins were, as they are now.
    pub(super) fn adopt(&mut self, snap: &WindowSnapshot) {
        let missing: Vec<String> = self
            .chosen()
            .into_iter()
            .filter(|name| {
                let mut found = named(snap, name).peekable();
                !self.pins.contains_key(*name)
                    && found.peek().is_some()
                    && found.all(|p| p.state == ServerState::Effective)
            })
            .map(str::to_owned)
            .collect();
        for name in missing {
            let pins = pins(snap, &name);
            self.pins.insert(name, pins);
        }
    }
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
