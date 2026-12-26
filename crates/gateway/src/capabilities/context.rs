//! What the definitions give a session besides tools: the profiles in force, the rules, skill filter and agents
//! (`capabilities.effective`) and the owner's prompts, offered as MCP prompts named `user__<name>`. All of it is inert
//! text; project definitions of a workspace the editor does not trust are left out. A profile only narrows.

use super::{Capabilities, Inner, MAX_PRINCIPALS, WindowSnapshot, printable};
use codemcp_capability_config::{
    Agent, Prompt, Resolution, Resolved, Scope, Selectable, ServerState, render_prompt,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// The prefix of the owner's prompts.
const PREFIX: &str = "user__";

/// Tools no profile takes away: finding tools, running code, waiting for a decision and knowing the workspace.
const ALWAYS: [&str; 4] = ["search", "execute", "approval_wait", "workspace_info"];

/// Whether the default profiles and `active` keep the tool `name`, or the upstream prompt or resource behind the
/// synthetic `name` of its definition.
fn keeps(resolution: &Resolution, active: Option<&str>, name: &str) -> bool {
    if let Some(prompt) = name.strip_prefix("mcp__prompt/") {
        return resolution.allows(active, Selectable::Prompt, prompt);
    }
    if let Some(rest) = name.strip_prefix("mcp__resource/codemcp://mcp/") {
        // Profiles keep or drop a server's resources as a whole, under `mcp__<alias>_resources`.
        let alias = rest.split('/').next().unwrap_or_default();
        let group = codemcp_capability_config::exposed_tool_name(alias, "resources", &|_| false);
        return resolution.allows(active, Selectable::Tool, &group);
    }
    resolution.allows(active, Selectable::Tool, name)
}

/// Whether the profiles in force for `chosen` and every one of `also` keep `name`.
pub(super) fn shown(
    snap: &WindowSnapshot,
    chosen: Option<&str>,
    also: &[String],
    name: &str,
) -> bool {
    !snap.enabled
        || ALWAYS.contains(&name)
        || crate::managed_authority::is_child_tool(name)
        || (keeps(&snap.resolution, chosen, name)
            && also
                .iter()
                .all(|p| keeps(&snap.resolution, Some(p.as_str()), name)))
}

impl Inner {
    /// The profile the window chose for `principal`: its own, or else the workspace's.
    pub(super) fn selected(&self, window: &str, principal: Option<&str>) -> Option<&str> {
        let selection = self.profiles.get(window)?;
        principal
            .and_then(|p| selection.principals.get(p))
            .or(selection.workspace.as_ref())
            .map(String::as_str)
    }

    fn seen(&mut self, principal: &str) {
        if principal.is_empty() || self.principals.iter().any(|p| p == principal) {
            return;
        }
        if self.principals.len() >= MAX_PRINCIPALS {
            self.principals.remove(0);
        }
        self.principals.push(principal.to_owned());
    }
}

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
    /// Whether the profiles in force keep the tool `name` for the caller `principal`, further narrowed by the profiles
    /// `also` a managed agent is bound to.
    pub(crate) fn permits(&self, principal: &str, name: &str, also: &[String]) -> bool {
        let mut inner = self.lock();
        inner.seen(principal);
        let Some(window) = inner.active.as_ref().map(|a| a.window.as_str()) else {
            return true;
        };
        inner
            .windows
            .get(window)
            .is_none_or(|snap| shown(snap, inner.selected(window, Some(principal)), also, name))
    }

    /// The profile in force for `principal` in the active workspace: what an agent it starts is bound to.
    pub(crate) fn profile_of(&self, principal: &str) -> Option<String> {
        let inner = self.lock();
        let window = &inner.active.as_ref()?.window;
        inner.windows.get(window).filter(|s| s.enabled)?;
        inner.selected(window, Some(principal)).map(str::to_owned)
    }

    /// The agent definition `name` of the active workspace.
    pub(crate) fn agent_definition(&self, name: &str) -> Option<Agent> {
        let inner = self.lock();
        let snap = inner.active_snapshot().filter(|s| !s.broken)?;
        let found = snap.resolution.agents.iter().find(|a| {
            a.name == name
                && a.state == ServerState::Effective
                && readable(a.source.scope, snap.trusted)
        })?;
        found.value.clone()
    }

    /// `capabilities.effective`: for the window's own sources, whether or not it holds the workspace.
    pub(super) fn effective(&self, window: &str) -> Value {
        let inner = self.lock();
        let Some(snap) = inner.windows.get(window) else {
            return json!({"revision": self.revision(&inner), "rules": [], "skills": null, "agents": []});
        };
        let active = inner.selected(window, None);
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
    pub(crate) fn user_prompts(&self, principal: &str) -> Vec<Value> {
        let inner = self.lock();
        let (Some(active), Some(snap)) = (&inner.active, inner.active_snapshot()) else {
            return Vec::new();
        };
        let profile = inner.selected(&active.window, Some(principal));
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
        principal: &str,
        name: &str,
        args: &BTreeMap<String, String>,
    ) -> Option<Result<(String, String), String>> {
        let name = name.strip_prefix(PREFIX)?;
        let inner = self.lock();
        let active = inner.active.as_ref()?;
        let snap = inner.active_snapshot().filter(|s| s.trusted)?;
        let profile = inner.selected(&active.window, Some(principal));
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
