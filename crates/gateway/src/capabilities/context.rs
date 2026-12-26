//! What the definitions give a session besides tools: the rules, skill filter and agents in force
//! (`capabilities.effective`) and the owner's prompts, offered as MCP prompts named `user__<name>`. All of it is inert
//! text; project definitions of a workspace the editor does not trust are left out.

use super::{Capabilities, WindowSnapshot, printable};
use codemcp_capability_config::{Prompt, Resolved, Scope, Selectable, ServerState, render_prompt};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// The prefix of the owner's prompts.
const PREFIX: &str = "user__";

fn readable(scope: Scope, trusted: bool) -> bool {
    trusted || !matches!(scope, Scope::Project | Scope::ProjectLocal)
}

/// What two selector lists both keep. A selector is a name or a `prefix*`.
fn both(a: &[String], b: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for x in a {
        for y in b {
            let kept = match (x.strip_suffix('*'), y.strip_suffix('*')) {
                (Some(p), Some(q)) if p.starts_with(q) => Some(x),
                (Some(p), Some(q)) if q.starts_with(p) => Some(y),
                (Some(p), None) if y.starts_with(p) => Some(y),
                (None, Some(q)) if x.starts_with(q) => Some(x),
                (None, None) if x == y => Some(x),
                _ => None,
            };
            if let Some(k) = kept
                && !out.contains(k)
            {
                out.push(k.clone());
            }
        }
    }
    out
}

/// The skills every profile in force keeps; `None` when none of them filters skills. A profile that cannot be used
/// keeps nothing.
fn skills(snap: &WindowSnapshot, active: Option<&str>) -> Option<Vec<String>> {
    if snap.broken {
        return Some(Vec::new());
    }
    let defaults = snap
        .resolution
        .settings
        .default_profiles
        .iter()
        .map(|d| d.value.as_ref().map(|p| p.skills.clone()));
    let chosen = active.into_iter().flat_map(|name| {
        let mut found = snap
            .resolution
            .profiles
            .iter()
            .filter(|p| p.name == name)
            .map(|p| {
                p.value
                    .as_ref()
                    .filter(|_| p.state == ServerState::Effective)
                    .map(|v| v.skills.clone())
            })
            .collect::<Vec<_>>();
        if found.is_empty() {
            found.push(None);
        }
        found
    });
    let mut kept: Option<Vec<String>> = None;
    for filter in defaults.chain(chosen) {
        let Some(filter) = filter.unwrap_or_else(|| Some(Vec::new())) else {
            continue;
        };
        kept = Some(match kept {
            None => filter,
            Some(k) => both(&k, &filter),
        });
    }
    kept
}

/// The owner's prompts a session is offered, the first definition of a name winning.
fn prompts<'a>(
    snap: &'a WindowSnapshot,
    active: Option<&'a str>,
) -> impl Iterator<Item = (&'a Resolved<Prompt>, &'a Prompt)> {
    let mut seen = std::collections::HashSet::new();
    snap.resolution.prompts.iter().filter_map(move |r| {
        let p = r.value.as_ref()?;
        (r.state == ServerState::Effective
            && !snap.broken
            && readable(r.source.scope, snap.trusted)
            && p.arguments.iter().all(|a| printable(&a.name))
            && snap.resolution.allows(active, Selectable::Prompt, &r.name)
            && seen.insert(&r.name))
        .then_some((r, p))
    })
}

impl Capabilities {
    /// `capabilities.effective`: for the window's own sources, whether or not it holds the workspace.
    pub(super) fn effective(&self, window: &str) -> Value {
        let inner = self.lock();
        let Some(snap) = inner.windows.get(window) else {
            return json!({"revision": self.revision(&inner), "rules": [], "skills": null, "agents": []});
        };
        let active = inner.profiles.get(window).map(String::as_str);
        let rules: Vec<Value> = snap
            .resolution
            .rules
            .iter()
            .filter(|r| {
                r.state == ServerState::Effective
                    && !snap.broken
                    && readable(r.source.scope, snap.trusted)
                    && snap.resolution.allows(active, Selectable::Rule, &r.name)
            })
            .filter_map(|r| {
                let rule = r.value.as_ref()?;
                Some(json!({"name": r.name, "scope": r.source.scope, "path": r.source.path, "text": rule.body}))
            })
            .collect();
        let agents: Vec<Value> = snap
            .resolution
            .agents
            .iter()
            .filter(|a| a.state == ServerState::Effective && readable(a.source.scope, snap.trusted))
            .filter_map(|a| {
                let agent = a.value.as_ref()?;
                let mut v = json!({"name": a.name, "description": agent.description,
                    "prompt": agent.prompt, "scopes": agent.scopes});
                if let Some(backend) = &agent.backend {
                    v["backend"] = json!(backend);
                }
                if let Some(profile) = &agent.profile {
                    v["profile"] = json!(profile);
                }
                Some(v)
            })
            .collect();
        json!({
            "revision": self.revision(&inner),
            "rules": rules,
            "skills": skills(snap, active),
            "agents": agents,
        })
    }

    /// The owner's prompts of the active workspace, as `prompts/list` shows them.
    pub(crate) fn user_prompts(&self) -> Vec<Value> {
        let inner = self.lock();
        let (Some(active), Some(snap)) = (&inner.active, inner.active_snapshot()) else {
            return Vec::new();
        };
        let profile = inner.profiles.get(&active.window).map(String::as_str);
        prompts(snap, profile)
            .filter(|_| snap.trusted)
            .map(|(r, p)| {
                let mut v = json!({"name": format!("{PREFIX}{}", r.name), "title": r.name,
                    "description": p.description});
                if !p.arguments.is_empty() {
                    v["arguments"] = p
                        .arguments
                        .iter()
                        .map(|a| json!({"name": a.name, "required": a.required}))
                        .collect();
                }
                v
            })
            .collect()
    }

    /// Renders one of them: its description and text. `None` when there is no such prompt.
    pub(crate) fn user_prompt(
        &self,
        name: &str,
        args: &BTreeMap<String, String>,
    ) -> Option<Result<(String, String), String>> {
        let name = name.strip_prefix(PREFIX)?;
        let inner = self.lock();
        let active = inner.active.as_ref()?;
        let snap = inner.active_snapshot().filter(|s| s.trusted)?;
        let profile = inner.profiles.get(&active.window).map(String::as_str);
        let (_, p) = prompts(snap, profile).find(|(r, _)| r.name == name)?;
        Some(
            render_prompt(p, args)
                .map(|text| (p.description.clone(), text))
                .map_err(|e| e.to_string()),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::both;

    #[test]
    fn selector_lists_intersect() {
        let list = |v: &[&str]| v.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            both(&list(&["a*", "doc"]), &list(&["ab*", "d*", "c"])),
            list(&["ab*", "doc"])
        );
        assert!(both(&list(&["x"]), &list(&["y*"])).is_empty());
    }
}
