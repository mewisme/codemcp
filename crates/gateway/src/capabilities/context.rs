//! What the definitions give a session besides tools: the profiles in force, the rules, skill filter and agents
//! (`capabilities.effective`) and the owner's prompts, offered as MCP prompts named `user__<name>`. All of it is inert
//! text; project definitions of a workspace the editor does not trust are left out. A profile only narrows.

use super::filter::matches;
use super::{Capabilities, Inner, MAX_PRINCIPALS, WindowSnapshot, printable};
use codemcp_capability_config::{
    Agent, Prompt, Resolution, Resolved, Scope, Selectable, ServerState, render_prompt,
};
use codemcp_protocol::{ContextFilter, ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// The prefix of the owner's prompts.
const PREFIX: &str = "user__";

/// A bound entry that stands for the `skills` and `rules` of an agent definition. No profile name holds a `:`.
pub(crate) const AGENT_BOUND: &str = "agent:";

/// In force instead of a chosen profile whose definition is no longer the one that was chosen. It keeps nothing, as no
/// profile has this name.
const CHANGED: &str = "changed:";

/// The code-running tool. It stays listed as the way to call other tools, but runs code only for a caller whose
/// profiles keep it.
const EXECUTE: &str = "execute";

/// Tools no profile takes away: finding tools, the `execute` facade, waiting for a decision and knowing the workspace.
const ALWAYS: [&str; 4] = ["search", "execute", "wait", "workspace_info"];

/// Whether the default profiles and `active` keep the tool `name`, or the upstream prompt or resource behind the
/// synthetic `name` of its definition.
fn keeps(resolution: &Resolution, active: Option<&str>, name: &str) -> bool {
    let active = profile(active);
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

/// An agent definition's binding filters skills and rules only; tools and prompts follow the default profiles.
fn profile(bound: Option<&str>) -> Option<&str> {
    bound.filter(|p| !p.starts_with(AGENT_BOUND))
}

/// Whether the default profiles, `chosen` and every one of `also` all keep the tool `name`.
fn kept(snap: &WindowSnapshot, chosen: Option<&str>, also: &[String], name: &str) -> bool {
    keeps(&snap.resolution, chosen, name)
        && also
            .iter()
            .all(|p| keeps(&snap.resolution, Some(p.as_str()), name))
}

/// Whether the profiles in force for `chosen` and every one of `also` keep `name`. While a settings file cannot be
/// read, it may name any default profile: only the fixed tools are kept.
pub(super) fn shown(
    snap: &WindowSnapshot,
    chosen: Option<&str>,
    also: &[String],
    name: &str,
) -> bool {
    !snap.enabled || fixed(name) || (!snap.settings_broken && kept(snap, chosen, also, name))
}

fn fixed(name: &str) -> bool {
    ALWAYS.contains(&name)
}

impl Inner {
    /// The profile the window chose for `principal`: its own, or else the workspace's.
    pub(super) fn selected(
        &self,
        workspace: &str,
        snap: &WindowSnapshot,
        principal: Option<&str>,
    ) -> Option<&str> {
        let selection = self.profiles.get(workspace)?;
        let name = principal
            .and_then(|p| selection.principals.get(p))
            .or(selection.workspace.as_ref())?;
        Some(if selection.holds(snap, name) {
            name
        } else {
            CHANGED
        })
    }

    /// [`Inner::selected`] for a run that is also bound to the profiles `also`, one of which may have changed.
    fn in_force(
        &self,
        workspace: &str,
        snap: &WindowSnapshot,
        principal: &str,
        also: &[String],
    ) -> Option<&str> {
        let moved = self
            .profiles
            .get(workspace)
            .is_some_and(|s| also.iter().any(|name| !s.holds(snap, name)));
        if moved {
            return Some(CHANGED);
        }
        self.selected(workspace, snap, Some(principal))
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

/// Why a caller cannot be judged.
enum Unjudged {
    /// The window has not sent its sources since the gateway started.
    NotSynced,
    /// The saved profile choices cannot be read.
    Unreadable,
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
    also: &'a [String],
) -> impl Iterator<Item = (&'a Resolved<Prompt>, &'a Prompt)> {
    let mut seen = std::collections::HashSet::new();
    snap.resolution.prompts.iter().filter_map(move |r| {
        let p = r.value.as_ref()?;
        (r.state == ServerState::Effective
            && !snap.broken
            && readable(r.source.scope, snap.trusted)
            && p.arguments.iter().all(|a| printable(&a.name))
            && snap.resolution.allows(active, Selectable::Prompt, &r.name)
            && also.iter().all(|p| {
                snap.resolution
                    .allows(profile(Some(p)), Selectable::Prompt, &r.name)
            })
            && seen.insert(&r.name))
        .then_some((r, p))
    })
}

/// The skill and rule selectors a bound entry adds: a profile's, or an agent definition's. `None` when it cannot be
/// used, which keeps nothing.
#[allow(clippy::type_complexity)]
fn context_lists<'a>(
    snap: &'a WindowSnapshot,
    bound: &str,
) -> Option<(Option<&'a [String]>, Option<&'a [String]>)> {
    if let Some(name) = bound.strip_prefix(AGENT_BOUND) {
        let agent = snap
            .resolution
            .agents
            .iter()
            .find(|a| a.name == name && a.state == ServerState::Effective)?
            .value
            .as_ref()?;
        return Some((agent.skills.as_deref(), agent.rules.as_deref()));
    }
    let found = snap
        .resolution
        .profiles
        .iter()
        .find(|p| p.name == bound && p.state == ServerState::Effective)?
        .value
        .as_ref()?;
    Some((found.skills.as_deref(), found.rules.as_deref()))
}

impl Capabilities {
    /// What the active window's sources say about a caller. Before they arrived, a caller that a default profile, a
    /// saved choice or a binding may narrow cannot be judged.
    fn judge(
        &self,
        principal: &str,
        also: &[String],
        decide: impl FnOnce(&WindowSnapshot, Option<&str>) -> bool,
    ) -> Result<bool, Unjudged> {
        let mut inner = self.lock();
        inner.seen(principal);
        let Some(active) = &inner.active else {
            return Ok(true);
        };
        let snap = inner.windows.get(&active.window);
        if inner.profiles.unreadable() && snap.is_none_or(|s| s.enabled) {
            return Err(Unjudged::Unreadable);
        }
        if let Some(snap) = snap {
            return Ok(decide(
                snap,
                inner.in_force(&active.workspace, snap, principal, also),
            ));
        }
        let open = also.is_empty()
            && !inner.profiles.global_default()
            && inner.profiles.get(&active.workspace).is_none_or(|s| {
                !s.defaulted && s.workspace.is_none() && !s.principals.contains_key(principal)
            });
        open.then_some(true).ok_or(Unjudged::NotSynced)
    }

    /// Whether the profiles in force keep the tool `name` for the caller `principal`, further narrowed by the profiles
    /// `also` a subagent run is bound to.
    pub(crate) fn permits(&self, principal: &str, name: &str, also: &[String]) -> bool {
        self.judge(principal, also, |snap, chosen| {
            shown(snap, chosen, also, name)
        })
        .unwrap_or(false)
            || fixed(name)
    }

    /// Refuses a call of `name` that the profiles in force take away from this caller. `execute` stays listed as the
    /// way to call other tools, but what arrives under its name runs code.
    pub(crate) fn admit(
        &self,
        principal: &str,
        name: &str,
        also: &[String],
    ) -> Result<(), ProtocolError> {
        if name != EXECUTE && fixed(name) {
            return Ok(());
        }
        let judged = self.judge(principal, also, |snap, chosen| {
            if name == EXECUTE {
                !snap.enabled || (!snap.settings_broken && kept(snap, chosen, also, name))
            } else {
                shown(snap, chosen, also, name)
            }
        });
        let (code, message) = match judged {
            Ok(true) => return Ok(()),
            Ok(false) => (
                ErrorCode::UnsupportedCapability,
                "this tool is not part of the active capability profile",
            ),
            Err(Unjudged::NotSynced) => (
                ErrorCode::TransportUnavailable,
                "capabilities not synced yet; try again in a moment",
            ),
            Err(Unjudged::Unreadable) => (
                ErrorCode::Internal,
                "capability-profiles.json in the gateway state cannot be read; remove it and restart the gateway",
            ),
        };
        Err(ProtocolError::new(code, message))
    }

    /// The skills and rules to take out of what the window answers this caller, when there is anything to add to the
    /// workspace's own choice.
    pub(crate) fn context_filter(&self, principal: &str, also: &[String]) -> Option<ContextFilter> {
        let inner = self.lock();
        let active = inner.active.as_ref()?;
        let snap = inner.windows.get(&active.window).filter(|s| s.enabled)?;
        let chosen = inner
            .in_force(&active.workspace, snap, principal, also)
            .filter(|p| Some(*p) != inner.selected(&active.workspace, snap, None));
        let mut filter = ContextFilter::default();
        for bound in chosen.into_iter().chain(also.iter().map(String::as_str)) {
            let (skills, rules) = match context_lists(snap, bound) {
                Some(lists) => lists,
                None => (Some(&[][..]), Some(&[][..])),
            };
            filter.skills.extend(skills.map(<[String]>::to_vec));
            if let Some(rules) = rules {
                let dropped = snap.resolution.rules.iter().map(|r| &r.name);
                filter
                    .excluded_rules
                    .extend(dropped.filter(|n| !matches(rules, n)).cloned());
            }
        }
        filter.excluded_rules.sort();
        filter.excluded_rules.dedup();
        (!filter.skills.is_empty() || !filter.excluded_rules.is_empty()).then_some(filter)
    }

    /// The profile in force for `principal` in the active workspace: what an agent it starts is bound to.
    pub(crate) fn profile_of(&self, principal: &str) -> Option<String> {
        let inner = self.lock();
        let active = inner.active.as_ref()?;
        let snap = inner.windows.get(&active.window).filter(|s| s.enabled)?;
        inner
            .selected(&active.workspace, snap, Some(principal))
            .map(str::to_owned)
    }

    /// The texts of the rules an agent definition names, as far as `principal` has them; the first missing name
    /// otherwise.
    pub(crate) fn rule_texts(
        &self,
        principal: &str,
        names: &[String],
    ) -> Result<Vec<(String, String)>, String> {
        let inner = self.lock();
        let found = |name: &str| {
            let active = inner.active.as_ref()?;
            let snap = inner.active_snapshot().filter(|s| !s.broken)?;
            let chosen = profile(inner.selected(&active.workspace, snap, Some(principal)));
            let bodies: Vec<&str> = snap
                .resolution
                .rules
                .iter()
                .filter(|r| {
                    r.name == name
                        && r.state == ServerState::Effective
                        && readable(r.source.scope, snap.trusted)
                        && snap.resolution.allows(chosen, Selectable::Rule, name)
                })
                .filter_map(|r| Some(r.value.as_ref()?.body.as_str()))
                .collect();
            (!bodies.is_empty()).then(|| bodies.join("\n\n"))
        };
        names
            .iter()
            .map(|n| Ok((n.clone(), found(n).ok_or_else(|| n.clone())?)))
            .collect()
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
        // Switched off, nothing is selected: the skills of the other tools stay as they are.
        let active = inner
            .selected(&snap.workspace, snap, None)
            .filter(|_| snap.enabled);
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
                let folder = r.root.and_then(|i| super::root_path(&snap.roots, i));
                Some(json!({"name": r.name, "scope": r.source.scope, "path": r.source.path, "text": rule.body, "folder": folder}))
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
    pub(crate) fn user_prompts(&self, principal: &str, also: &[String]) -> Vec<Value> {
        let inner = self.lock();
        let (Some(active), Some(snap)) = (&inner.active, inner.active_snapshot()) else {
            return Vec::new();
        };
        if inner.profiles.unreadable() {
            return Vec::new();
        }
        let profile = inner.in_force(&active.workspace, snap, principal, also);
        prompts(snap, profile, also)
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
        also: &[String],
    ) -> Option<Result<(String, String), String>> {
        let name = name.strip_prefix(PREFIX)?;
        let inner = self.lock();
        let active = inner.active.as_ref()?;
        let snap = inner
            .active_snapshot()
            .filter(|s| s.trusted && !inner.profiles.unreadable())?;
        let profile = inner.in_force(&active.workspace, snap, principal, also);
        let (_, p) = prompts(snap, profile, also).find(|(r, _)| r.name == name)?;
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
