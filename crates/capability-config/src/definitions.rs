//! Precedence of the definition directories and checks between definitions.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::json::{canonical_json, sha256_digest};
use crate::kinds::{self, Kind, MAX_DIRECTORY_FILES, Parsed};
use crate::names::is_definition_name;
use crate::resolve::{LayerKey, Sink, layer_key, scope_directory, viewers};
use crate::{
    Agent, Bundle, CustomTool, DiagnosticCode as Code, Plugin, Profile, Prompt, Provenance, Rule,
    Scope, Selectable, ServerState, Severity, SourceFile, Unread, Workflow,
};

/// A definition after scope precedence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolved<T> {
    /// File stem.
    pub name: String,
    /// Workspace root the definition belongs to; `None` for root-independent scopes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<u32>,
    /// Outcome.
    pub state: ServerState,
    /// `sha256:<hex>` of the canonical JSON of `value`; empty without a value.
    pub digest: String,
    /// Winning file.
    pub source: Provenance,
    /// Files it replaced, lowest precedence first.
    pub shadowed: Vec<Provenance>,
    /// Parsed definition; `None` when the file was rejected.
    pub value: Option<T>,
}

/// A `defaultProfile` of one `capabilities.json`. All of them apply together.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultProfile {
    /// Profile name.
    pub name: String,
    /// The file that names it.
    pub source: Provenance,
    /// The profile as that file's scope sees it, so that a higher scope cannot replace it with a
    /// wider one. `None` when there is no usable profile of that name, which allows nothing.
    pub value: Option<Profile>,
}

/// Merged `settings` of the `capabilities.json` files.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Lowest precedence first.
    pub default_profiles: Vec<DefaultProfile>,
}

/// Everything resolved from the definition directories.
pub(crate) struct Definitions {
    pub rules: Vec<Resolved<Rule>>,
    pub prompts: Vec<Resolved<Prompt>>,
    pub agents: Vec<Resolved<Agent>>,
    pub tools: Vec<Resolved<CustomTool>>,
    pub workflows: Vec<Resolved<Workflow>>,
    pub profiles: Vec<Resolved<Profile>>,
    pub bundles: Vec<Resolved<Bundle>>,
    pub plugins: Vec<Resolved<Plugin>>,
    pub settings: Settings,
}

/// One definition file, before parsing.
pub(crate) struct Candidate<'a> {
    pub file: &'a SourceFile,
    pub digest: &'a str,
    pub duplicated: bool,
}

/// Where a path says a definition is.
struct Location<'a> {
    kind: Kind,
    stem: &'a str,
    placed: bool,
}

fn location(scope: Scope, path: &str) -> Option<Location<'_>> {
    let (directory, name) = path.rsplit_once('/')?;
    let (base, kind_directory) = directory.rsplit_once('/').unwrap_or(("", directory));
    let kind = Kind::of(kind_directory)?;
    Some(Location {
        kind,
        stem: name.strip_suffix(kind.extension())?,
        placed: base == scope_directory(scope),
    })
}

/// Whether an unread path is the directory of `kind`, or the configuration directory above it.
fn covers(unread: &Unread, kind: Kind) -> bool {
    let base = scope_directory(unread.scope);
    let (parent, name) = unread.path.rsplit_once('/').unwrap_or(("", &unread.path));
    unread.path == base || (parent == base && Kind::of(name) == Some(kind))
}

struct Definition<T> {
    value: Option<(T, bool)>,
    source: Provenance,
}

/// The definitions of one kind in one directory.
struct Layer<T> {
    definitions: BTreeMap<String, Definition<T>>,
    /// The directory may hold more than `definitions`, so what it overrides is unknown.
    partial: Option<String>,
}

impl<T> Default for Layer<T> {
    fn default() -> Self {
        Self {
            definitions: BTreeMap::new(),
            partial: None,
        }
    }
}

type Layers<T> = BTreeMap<LayerKey, Layer<T>>;

/// Parses the files of one kind into layers. An unread file claims its name like a rejected one.
fn read<T>(
    candidates: &[Candidate],
    unread: &[Unread],
    kind: Kind,
    roots: u32,
    parse: fn(&str) -> Parsed<T>,
    sink: &mut Sink,
) -> Layers<T> {
    let mut layers: Layers<T> = BTreeMap::new();
    let mut counts: BTreeMap<LayerKey, usize> = BTreeMap::new();
    for candidate in candidates {
        let file = candidate.file;
        let Some(at) = location(file.scope, &file.path).filter(|l| l.kind == kind) else {
            continue;
        };
        let (root, path) = (file.root, file.path.as_str());
        let mut report = |severity, code, pointer: Option<String>, message: String| {
            sink.push(severity, code, root, path, pointer, message);
        };
        if !at.placed || !crate::resolve::root_fits(file.scope, root, roots) {
            let message = "not read: wrong directory or workspace root for its scope".into();
            report(Severity::Warning, Code::MisplacedFile, None, message);
            continue;
        }
        let name = at.stem.to_ascii_lowercase();
        if !is_definition_name(&name) {
            let message = "a name is 1 to 48 of a-z, 0-9 and `-`, not starting with `-`".into();
            report(Severity::Error, Code::InvalidId, None, message);
            continue;
        }
        let key = layer_key(file.scope, root);
        let layer = &mut layers.entry(key).or_default().definitions;
        let count = counts.entry(key).or_default();
        *count += 1;
        let case_conflict = name != at.stem || layer.contains_key(&name);
        // Whatever is rejected here still claims its name, so nothing below is used instead.
        let value = if candidate.duplicated {
            let message = "the snapshot holds this file more than once".into();
            report(Severity::Error, Code::DuplicateSource, None, message);
            None
        } else if *count > MAX_DIRECTORY_FILES {
            let message = format!("more than {MAX_DIRECTORY_FILES} files in this directory");
            report(Severity::Error, Code::TooManyEntries, None, message);
            None
        } else if case_conflict {
            let message = format!("names are lower case and unique; `{name}` is rejected");
            report(Severity::Error, Code::CaseDuplicateId, None, message);
            None
        } else {
            match parse(&file.content) {
                Ok(value) => Some(value),
                Err(issues) => {
                    for issue in issues {
                        let pointer = Some(issue.pointer).filter(|p| !p.is_empty());
                        report(Severity::Error, issue.code, pointer, issue.message);
                    }
                    None
                }
            }
        };
        layer.insert(
            name,
            Definition {
                value,
                source: Provenance {
                    scope: file.scope,
                    root,
                    path: path.to_owned(),
                    pointer: String::new(),
                    digest: candidate.digest.to_owned(),
                },
            },
        );
    }
    for file in unread
        .iter()
        .filter(|u| crate::resolve::root_fits(u.scope, u.root, roots))
    {
        let key = layer_key(file.scope, file.root);
        if covers(file, kind) {
            layers.entry(key).or_default().partial = Some(file.path.clone());
            continue;
        }
        let Some(at) = location(file.scope, &file.path).filter(|l| l.kind == kind && l.placed)
        else {
            continue;
        };
        let name = at.stem.to_ascii_lowercase();
        if is_definition_name(&name) {
            let source = Provenance {
                scope: file.scope,
                root: file.root,
                path: file.path.clone(),
                pointer: String::new(),
                digest: String::new(),
            };
            let rejected = Definition {
                value: None,
                source,
            };
            layers
                .entry(key)
                .or_default()
                .definitions
                .insert(name, rejected);
        }
    }
    layers
}

/// A definition as seen from one workspace root.
struct View<'a, T> {
    definition: &'a Definition<T>,
    /// A higher directory that is not fully known may replace it.
    blocked: bool,
    shadowed: Vec<&'a Provenance>,
}

/// A winning definition, whether some root blocks it, and the files it replaced.
type Winner<'a, T> = (&'a Definition<T>, bool, BTreeSet<&'a Provenance>);

/// Higher layers replace lower ones by name. Sorted by `(name, root)`.
fn merge<T: Clone + Serialize>(
    layers: &Layers<T>,
    roots: u32,
    sink: &mut Sink,
) -> Vec<Resolved<T>> {
    let mut entries: BTreeMap<(&str, Option<u32>), Winner<T>> = BTreeMap::new();
    for viewer in viewers(layers.keys(), roots) {
        let mut seen: BTreeMap<&str, View<T>> = BTreeMap::new();
        for (key, layer) in layers
            .iter()
            .filter(|(k, _)| k.2.is_none() || k.2 == viewer)
        {
            if let Some(path) = &layer.partial
                && !seen.is_empty()
            {
                seen.values_mut().for_each(|view| view.blocked = true);
                let message = "not fully read: the definitions it could override are blocked";
                let code = Code::UnreadableOverride;
                sink.push(Severity::Error, code, key.2, path, None, message);
            }
            for (name, definition) in &layer.definitions {
                let view = seen.entry(name).or_insert(View {
                    definition,
                    blocked: false,
                    shadowed: Vec::new(),
                });
                if !std::ptr::eq(view.definition, definition) {
                    view.shadowed.push(&view.definition.source);
                    view.definition = definition;
                    view.blocked = false;
                }
            }
        }
        for (name, view) in seen {
            let entry = entries
                .entry((name, view.definition.source.root))
                .or_insert((view.definition, false, BTreeSet::new()));
            entry.1 |= view.blocked;
            entry.2.extend(view.shadowed);
        }
    }
    entries
        .into_iter()
        .map(|((name, root), (definition, blocked, shadowed))| {
            let value = definition.value.as_ref().map(|(v, _)| v.clone());
            let digest = value.as_ref().map_or_else(String::new, |v| {
                // Definitions hold only strings, numbers and string-keyed maps.
                let json = serde_json::to_value(v).unwrap_or_default();
                sha256_digest(canonical_json(&json).as_bytes())
            });
            Resolved {
                name: name.to_owned(),
                root,
                state: match definition.value {
                    _ if blocked => ServerState::Invalid,
                    None => ServerState::Invalid,
                    Some((_, false)) => ServerState::Disabled,
                    Some(_) => ServerState::Effective,
                },
                digest,
                source: definition.source.clone(),
                shadowed: shadowed.into_iter().cloned().collect(),
                value,
            }
        })
        .collect()
}

/// The profile named by a settings file, looked up only in layers that file may rely on.
fn default_profile(layers: &Layers<Profile>, name: &str, source: &Provenance) -> Option<Profile> {
    let limit = layer_key(source.scope, source.root);
    let mut found = None;
    for (_, layer) in layers
        .iter()
        .filter(|(k, _)| **k <= limit && (k.2.is_none() || k.2 == source.root))
    {
        let below = found.filter(|_| layer.partial.is_none());
        found = layer.definitions.get(name).or(below);
    }
    found?
        .value
        .as_ref()
        .filter(|(_, enabled)| *enabled)
        .map(|(p, _)| p.clone())
}

/// Resolves every definition directory. `defaults` are the `defaultProfile` settings.
pub(crate) fn resolve(
    candidates: &[Candidate],
    unread: &[Unread],
    roots: u32,
    mut defaults: Vec<(String, Provenance)>,
    sink: &mut Sink,
) -> Definitions {
    macro_rules! kind {
        ($kind:ident, $parse:path) => {{
            let layers = read(candidates, unread, Kind::$kind, roots, $parse, sink);
            merge(&layers, roots, sink)
        }};
    }
    let profile_layers = read(
        candidates,
        unread,
        Kind::Profile,
        roots,
        kinds::profile,
        sink,
    );
    defaults.sort_by(|a, b| a.1.cmp(&b.1));
    let settings = Settings {
        default_profiles: defaults
            .into_iter()
            .map(|(name, source)| DefaultProfile {
                value: default_profile(&profile_layers, &name, &source),
                name,
                source,
            })
            .collect(),
    };
    let mut rules: Vec<Resolved<Rule>> = kind!(Rule, kinds::rule);
    // The order they are concatenated in.
    let key = |r: &Resolved<Rule>| {
        let scope: Scope = r.source.scope;
        (scope, r.value.as_ref().map_or(100, |v| v.order))
    };
    rules.sort_by(|a, b| (key(a), &a.name, a.root).cmp(&(key(b), &b.name, b.root)));
    let out = Definitions {
        rules,
        prompts: kind!(Prompt, kinds::prompt),
        agents: kind!(Agent, kinds::agent),
        tools: kind!(Tool, kinds::custom_tool),
        workflows: kind!(Workflow, kinds::workflow),
        profiles: merge(&profile_layers, roots, sink),
        bundles: kind!(Bundle, kinds::bundle),
        plugins: kind!(Plugin, kinds::plugin),
        settings,
    };
    cross_references(&out, sink);
    out
}

fn usable<T>(list: &[Resolved<T>]) -> BTreeSet<&str> {
    list.iter()
        .filter(|r| r.state == ServerState::Effective)
        .map(|r| r.name.as_str())
        .collect()
}

fn missing(sink: &mut Sink, source: &Provenance, message: String) {
    sink.push(
        Severity::Warning,
        Code::MissingReference,
        source.root,
        &source.path,
        None,
        message,
    );
}

/// Warns about names that nothing here provides. Native and upstream tools, skills and backends
/// are not known to this crate.
fn cross_references(definitions: &Definitions, sink: &mut Sink) {
    let rules = usable(&definitions.rules);
    let prompts = usable(&definitions.prompts);
    let profiles = usable(&definitions.profiles);
    let tools = usable(&definitions.tools);
    let workflows = usable(&definitions.workflows);
    for agent in &definitions.agents {
        let Some(value) = &agent.value else { continue };
        for name in value.rules.iter().flatten() {
            if !rules.contains(name.as_str()) {
                missing(sink, &agent.source, format!("no rule `{name}`"));
            }
        }
        if let Some(name) = &value.profile
            && !profiles.contains(name.as_str())
        {
            missing(sink, &agent.source, format!("no profile `{name}`"));
        }
    }
    for profile in &definitions.profiles {
        let Some(value) = &profile.value else {
            continue;
        };
        let exact = |list: &'_ Option<Vec<String>>| {
            list.iter()
                .flatten()
                .filter(|s| !s.ends_with('*'))
                .cloned()
                .collect::<Vec<_>>()
        };
        for name in exact(&value.prompts) {
            if !prompts.contains(name.as_str()) {
                missing(sink, &profile.source, format!("no prompt `{name}`"));
            }
        }
        for name in exact(&value.rules) {
            if !rules.contains(name.as_str()) {
                missing(sink, &profile.source, format!("no rule `{name}`"));
            }
        }
        for selector in value.include.iter().chain(&value.exclude) {
            let found = match (
                selector.strip_prefix("custom__"),
                selector.strip_prefix("workflow__"),
            ) {
                (Some(n), _) => n.ends_with('*') || tools.contains(n),
                (_, Some(n)) => n.ends_with('*') || workflows.contains(n),
                _ => true,
            };
            if !found {
                missing(sink, &profile.source, format!("no tool `{selector}`"));
            }
        }
    }
    for default in &definitions.settings.default_profiles {
        if default.value.is_none() {
            let message = format!("no profile `{}`; nothing is allowed", default.name);
            missing(sink, &default.source, message);
        }
    }
}

impl crate::Resolution {
    /// Whether the default profiles and the chosen `active` one all keep `name`.
    ///
    /// This is an intersection: each profile can only remove. A profile that is named but not
    /// usable allows nothing. Permissions still apply to whatever is kept.
    pub fn allows(&self, active: Option<&str>, kind: Selectable, name: &str) -> bool {
        let defaults = self
            .settings
            .default_profiles
            .iter()
            .all(|d| d.value.as_ref().is_some_and(|p| p.allows(kind, name)));
        defaults
            && active.is_none_or(|active| {
                let mut found = self.profiles.iter().filter(|p| p.name == active).peekable();
                found.peek().is_some()
                    && found.all(|p| {
                        p.state == ServerState::Effective
                            && p.value.as_ref().is_some_and(|v| v.allows(kind, name))
                    })
            })
    }
}
