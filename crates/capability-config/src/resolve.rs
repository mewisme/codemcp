//! Scope precedence.
//!
//! Files are grouped into layers, one per `(scope, root)`. Each workspace root sees the
//! root-independent layers plus its own, applied in precedence order. A root-independent winner
//! is one entry shared by all roots and takes the most restrictive state any root gives it.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

use crate::definitions::{self, Candidate};
use crate::json::{self, child};
use crate::names::{is_definition_name, is_server_id};
use crate::spec::{self, RunOn, ServerSpec, shown};
use crate::{
    Diagnostic, DiagnosticCode as Code, MAX_SERVERS, Provenance, Resolution, ResolvedServer,
    SCHEMA_VERSION, Scope, ServerState, Severity, SourceFile, Unread,
};

const MAX_DIAGNOSTICS: usize = 1000;
const MAX_TOMBSTONES: usize = 2 * MAX_SERVERS;

/// Precedence, then root: a root-specific session layer applies before the shared one.
pub(crate) type LayerKey = (Scope, bool, Option<u32>);

pub(crate) fn layer_key(scope: Scope, root: Option<u32>) -> LayerKey {
    (scope, root.is_none(), root)
}

struct Definition {
    /// `None` when the entry was rejected.
    spec: Option<(ServerSpec, bool)>,
    source: Provenance,
}

#[derive(Default)]
struct Layer {
    servers: BTreeMap<String, Definition>,
    tombstones: BTreeMap<String, Provenance>,
    /// A file of this layer could not be read, so what it overrides is unknown.
    broken: Option<String>,
}

#[derive(Default)]
pub(crate) struct Sink(Vec<Diagnostic>);

impl Sink {
    pub fn push(
        &mut self,
        severity: Severity,
        code: Code,
        root: Option<u32>,
        path: &str,
        pointer: Option<String>,
        message: impl Into<String>,
    ) {
        let mut message = message.into();
        if let Some(root) = root {
            message = format!("root {root}: {message}");
        }
        self.0.push(Diagnostic {
            severity,
            code,
            message,
            path: path.to_owned(),
            pointer,
        });
    }
}

/// File name if `file` is one this crate reads.
fn definition_name(file: &SourceFile) -> Option<(&str, bool)> {
    let (dir, name) = file.path.rsplit_once('/').unwrap_or(("", &file.path));
    if name != "mcp.json" && name != "capabilities.json" {
        return None;
    }
    Some((name, dir == scope_directory(file.scope)))
}

/// Directory of definition files relative to the scope base.
pub(crate) fn scope_directory(scope: Scope) -> &'static str {
    match scope {
        Scope::Builtin | Scope::Global | Scope::Session => "",
        Scope::Project => ".agents",
        Scope::ProjectLocal => ".cm",
    }
}

/// The root views that can differ: every root with files, and one for all the others.
pub(crate) fn viewers<'a>(
    keys: impl Iterator<Item = &'a LayerKey>,
    roots: u32,
) -> Vec<Option<u32>> {
    let with_files: BTreeSet<u32> = keys.filter_map(|k| k.2).collect();
    let plain = (0..roots).find(|r| !with_files.contains(r));
    let mut viewers: Vec<Option<u32>> = with_files.into_iter().map(Some).collect();
    if plain.is_some() || roots == 0 {
        viewers.push(plain);
    }
    viewers
}

pub(crate) fn root_fits(scope: Scope, root: Option<u32>, roots: u32) -> bool {
    match scope {
        Scope::Builtin | Scope::Global => root.is_none(),
        Scope::Project | Scope::ProjectLocal => root.is_some_and(|r| r < roots),
        Scope::Session => root.is_none_or(|r| r < roots),
    }
}

/// Resolves a source snapshot for a window with `roots` workspace folders.
///
/// The result depends only on the set of files, not on their order.
pub fn resolve(files: &[SourceFile], roots: u32) -> Resolution {
    let folders: Vec<String> = (0..roots).map(|i| i.to_string()).collect();
    resolve_in(files, &[], &folders)
}

/// [`resolve`] for a window whose folders are named: `folders[i]` identifies folder `i` whatever its
/// position, and is what a duplicated server alias is suffixed with.
///
/// Definitions in `unread` still replace those of lower scopes, as rejected ones do. Unread
/// `mcp.json` and `capabilities.json` files are the caller's to act on.
pub fn resolve_in(files: &[SourceFile], unread: &[Unread], folders: &[String]) -> Resolution {
    let roots = u32::try_from(folders.len()).unwrap_or(u32::MAX);
    let mut ordered: Vec<&SourceFile> = files.iter().collect();
    ordered.sort_by(|a, b| {
        (a.scope, a.root, &a.path, &a.content).cmp(&(b.scope, b.root, &b.path, &b.content))
    });
    let digests: Vec<String> = ordered
        .iter()
        .map(|f| json::sha256_digest(f.content.as_bytes()))
        .collect();
    let revision = revision(&ordered, &digests, unread, roots);

    let mut sink = Sink::default();
    let mut layers: BTreeMap<LayerKey, Layer> = BTreeMap::new();
    let mut candidates = Vec::new();
    let mut defaults = Vec::new();
    let mut i = 0;
    while i < ordered.len() {
        let file = ordered[i];
        let same = ordered[i..]
            .iter()
            .take_while(|f| (f.scope, f.root, &f.path) == (file.scope, file.root, &file.path))
            .count();
        let digest = &digests[i];
        i += same;
        let Some((name, placed)) = definition_name(file) else {
            candidates.push(Candidate {
                file,
                digest,
                duplicated: same > 1,
            });
            continue;
        };
        if !placed || !root_fits(file.scope, file.root, roots) {
            let message = "not read: wrong directory or workspace root for its scope";
            sink.push(
                Severity::Warning,
                Code::MisplacedFile,
                file.root,
                &file.path,
                None,
                message,
            );
            continue;
        }
        let layer = layers.entry(layer_key(file.scope, file.root)).or_default();
        if same > 1 {
            let message = "the snapshot holds this file more than once";
            sink.push(
                Severity::Error,
                Code::DuplicateSource,
                file.root,
                &file.path,
                None,
                message,
            );
            layer.broken = Some(file.path.clone());
            continue;
        }
        if !read_file(
            file,
            name == "mcp.json",
            digest,
            layer,
            &mut defaults,
            &mut sink,
        ) {
            layer.broken = Some(file.path.clone());
        }
    }

    let servers = merge(&layers, folders, &mut sink);
    let definitions = definitions::resolve(&candidates, unread, roots, defaults, &mut sink);

    let mut diagnostics = sink.0;
    diagnostics.sort_by(|a, b| {
        (&a.path, &a.pointer, a.code, &a.message).cmp(&(&b.path, &b.pointer, b.code, &b.message))
    });
    diagnostics.dedup();
    let settings_broken = diagnostics
        .iter()
        .any(|d| d.severity == Severity::Error && d.path.ends_with("capabilities.json"));
    diagnostics.truncate(MAX_DIAGNOSTICS);
    Resolution {
        revision,
        servers,
        rules: definitions.rules,
        prompts: definitions.prompts,
        agents: definitions.agents,
        tools: definitions.tools,
        workflows: definitions.workflows,
        profiles: definitions.profiles,
        bundles: definitions.bundles,
        plugins: definitions.plugins,
        settings: definitions.settings,
        diagnostics,
        settings_broken,
    }
}

fn revision(files: &[&SourceFile], digests: &[String], unread: &[Unread], roots: u32) -> String {
    let list: Vec<Value> = files
        .iter()
        .zip(digests)
        .map(|(f, d)| serde_json::json!([f.scope, f.root, f.path, d]))
        .collect();
    let unread: BTreeSet<&Unread> = unread.iter().collect();
    let value = serde_json::json!([roots, list, unread]);
    json::sha256_digest(json::canonical_json(&value).as_bytes())
}

/// Adds one file to its layer. `false` means the file as a whole was rejected.
fn read_file(
    file: &SourceFile,
    is_mcp: bool,
    digest: &str,
    layer: &mut Layer,
    defaults: &mut Vec<(String, Provenance)>,
    sink: &mut Sink,
) -> bool {
    let (root, path) = (file.root, file.path.as_str());
    let mut fail = |code, pointer: Option<String>, message: String| {
        sink.push(Severity::Error, code, root, path, pointer, message);
        false
    };
    let value = match json::parse(&file.content) {
        Ok(value) => value,
        Err(e) => return fail(e.code, e.pointer, e.message),
    };
    let Value::Object(top) = value else {
        return fail(
            Code::InvalidType,
            Some(String::new()),
            "expected an object".into(),
        );
    };
    if top.get("schemaVersion").and_then(Value::as_u64) != Some(SCHEMA_VERSION.into()) {
        return fail(
            Code::UnsupportedSchemaVersion,
            Some("/schemaVersion".into()),
            format!("`schemaVersion` must be {SCHEMA_VERSION}"),
        );
    }
    let body = if is_mcp { "servers" } else { "settings" };
    if let Some(key) = top
        .keys()
        .find(|k| !["$schema", "schemaVersion", "disabledServers", body].contains(&k.as_str()))
    {
        return fail(
            Code::UnknownField,
            Some(child("", key)),
            format!("unknown field `{}`", shown(key)),
        );
    }
    let empty = Map::new();
    let body_value = match top.get(body) {
        None => &empty,
        Some(Value::Object(map)) => map,
        Some(_) => {
            return fail(
                Code::InvalidType,
                Some(child("", body)),
                format!("`{body}` must be an object"),
            );
        }
    };
    if !is_mcp && let Some(key) = body_value.keys().find(|k| *k != "defaultProfile") {
        return fail(
            Code::UnknownField,
            Some(child("/settings", key)),
            format!("unknown setting `{}`", shown(key)),
        );
    }
    let default_profile = match body_value.get("defaultProfile") {
        _ if is_mcp => None,
        None => None,
        Some(Value::String(name)) if is_definition_name(name) => Some(name),
        Some(_) => {
            return fail(
                Code::InvalidValue,
                Some("/settings/defaultProfile".into()),
                "`defaultProfile` must be a profile name".into(),
            );
        }
    };
    let tombstones: &[Value] = match top.get("disabledServers") {
        None => &[],
        Some(Value::Array(a)) if a.len() <= MAX_TOMBSTONES && a.iter().all(Value::is_string) => a,
        Some(_) => {
            return fail(
                Code::InvalidType,
                Some("/disabledServers".into()),
                format!("`disabledServers` must be an array of at most {MAX_TOMBSTONES} ids"),
            );
        }
    };
    if body_value.len() > MAX_SERVERS {
        return fail(
            Code::TooManyEntries,
            Some("/servers".into()),
            format!("more than {MAX_SERVERS} servers"),
        );
    }

    let source = |pointer: String| Provenance {
        scope: file.scope,
        root,
        path: path.to_owned(),
        pointer,
        digest: digest.to_owned(),
    };
    if let Some(name) = default_profile {
        defaults.push((name.clone(), source("/settings/defaultProfile".into())));
    }
    for (i, raw) in tombstones.iter().filter_map(Value::as_str).enumerate() {
        let pointer = format!("/disabledServers/{i}");
        let Some((id, exact)) = canonical_id(raw) else {
            let message = "not a server id".to_owned();
            sink.push(
                Severity::Error,
                Code::InvalidId,
                root,
                path,
                Some(pointer),
                message,
            );
            continue;
        };
        if !exact {
            let message = format!("server ids are lower case; disabling `{id}`");
            sink.push(
                Severity::Error,
                Code::CaseDuplicateId,
                root,
                path,
                Some(pointer.clone()),
                message,
            );
        }
        layer
            .tombstones
            .entry(id)
            .or_insert_with(|| source(pointer));
    }
    if !is_mcp {
        return true;
    }
    for (raw, value) in body_value {
        let pointer = child("/servers", raw);
        let Some((id, exact)) = canonical_id(raw) else {
            let message = "a server id is 1 to 32 of a-z, 0-9 and `-`, not starting with `-`";
            sink.push(
                Severity::Error,
                Code::InvalidId,
                root,
                path,
                Some(pointer),
                message,
            );
            continue;
        };
        // A wrongly cased id still claims its server, so that nothing below it is used instead.
        let case_conflict = !exact || layer.servers.contains_key(&id);
        let spec = match spec::parse_server(value, &pointer) {
            Ok(parsed) if !case_conflict => {
                if parsed.spec.run_on == RunOn::Ui {
                    let message = "`runOn: ui` is not supported; servers run on the workspace host";
                    sink.push(
                        Severity::Error,
                        Code::UnsupportedRunOn,
                        root,
                        path,
                        Some(child(&pointer, "runOn")),
                        message,
                    );
                }
                Some((parsed.spec, parsed.explicit_enable))
            }
            Ok(_) => None,
            Err(issues) => {
                for issue in issues {
                    sink.push(
                        Severity::Error,
                        issue.code,
                        root,
                        path,
                        Some(issue.pointer),
                        issue.message,
                    );
                }
                None
            }
        };
        if case_conflict {
            let message = format!("server ids are lower case and unique; `{id}` is rejected");
            sink.push(
                Severity::Error,
                Code::CaseDuplicateId,
                root,
                path,
                Some(pointer.clone()),
                message,
            );
        }
        layer.servers.insert(
            id,
            Definition {
                spec,
                source: source(pointer),
            },
        );
    }
    true
}

/// The lower-case id and whether `raw` already was it.
fn canonical_id(raw: &str) -> Option<(String, bool)> {
    let id = raw.to_ascii_lowercase();
    is_server_id(&id).then(|| {
        let exact = id == raw;
        (id, exact)
    })
}

/// One server as seen from one workspace root.
struct View<'a> {
    definition: &'a Definition,
    /// Layer of the winning definition.
    layer: LayerKey,
    blocked: bool,
    shadowed: Vec<&'a Provenance>,
}

impl View<'_> {
    fn state(&self, tombstoned: bool) -> ServerState {
        match &self.definition.spec {
            _ if self.blocked => ServerState::Invalid,
            None => ServerState::Invalid,
            Some((spec, _)) if tombstoned || !spec.enabled => ServerState::Disabled,
            Some((spec, _)) if spec.run_on == RunOn::Ui => ServerState::Invalid,
            Some(_) => ServerState::Effective,
        }
    }
}

/// Entry under construction, keyed by `(id, root)`.
struct Entry<'a> {
    definition: &'a Definition,
    state: ServerState,
    shadowed: BTreeSet<&'a Provenance>,
}

fn merge(
    layers: &BTreeMap<LayerKey, Layer>,
    folders: &[String],
    sink: &mut Sink,
) -> Vec<ResolvedServer> {
    let roots = u32::try_from(folders.len()).unwrap_or(u32::MAX);
    let mut entries: BTreeMap<(&str, Option<u32>), Entry> = BTreeMap::new();
    let mut known: BTreeSet<&str> = BTreeSet::new();
    for layer in layers.values() {
        known.extend(layer.servers.keys().map(String::as_str));
    }
    for viewer in viewers(layers.keys(), roots) {
        let visible = || {
            layers
                .iter()
                .filter(|(k, _)| k.2.is_none() || k.2 == viewer)
        };
        let mut seen: BTreeMap<&str, View> = BTreeMap::new();
        for (key, layer) in visible() {
            for (id, definition) in &layer.servers {
                match seen.get_mut(id.as_str()) {
                    Some(view) => {
                        view.shadowed.push(&view.definition.source);
                        view.definition = definition;
                        view.layer = *key;
                        view.blocked = false;
                    }
                    None => {
                        seen.insert(
                            id,
                            View {
                                definition,
                                layer: *key,
                                blocked: false,
                                shadowed: Vec::new(),
                            },
                        );
                    }
                }
            }
            if let Some(path) = &layer.broken
                && !seen.is_empty()
            {
                for view in seen.values_mut() {
                    view.blocked = true;
                }
                let message = "unreadable file: the servers it could override are blocked";
                sink.push(
                    Severity::Error,
                    Code::UnreadableOverride,
                    key.2,
                    path,
                    None,
                    message,
                );
            }
        }
        // A tombstone holds against definitions at or below its layer, and against any definition
        // that does not say `enabled: true`.
        let mut tombstoned: BTreeSet<&str> = BTreeSet::new();
        for (key, layer) in visible() {
            for (id, at) in &layer.tombstones {
                let Some(view) = seen.get(id.as_str()) else {
                    if !known.contains(id.as_str()) {
                        sink.push(
                            Severity::Info,
                            Code::UnknownTombstone,
                            at.root,
                            &at.path,
                            Some(at.pointer.clone()),
                            format!("no server `{id}` to disable"),
                        );
                    }
                    continue;
                };
                let explicit = matches!(view.definition.spec, Some((_, true)));
                if *key >= view.layer || !explicit {
                    tombstoned.insert(id);
                    sink.push(
                        Severity::Info,
                        Code::DisabledByTombstone,
                        at.root,
                        &at.path,
                        Some(at.pointer.clone()),
                        format!("`{id}` is disabled here"),
                    );
                }
            }
        }
        for (id, view) in seen {
            let state = view.state(tombstoned.contains(id));
            let entry = entries
                .entry((id, view.definition.source.root))
                .or_insert_with(|| Entry {
                    definition: view.definition,
                    state,
                    shadowed: BTreeSet::new(),
                });
            entry.state = entry.state.max(state);
            entry.shadowed.extend(view.shadowed);
        }
    }

    if entries.len() > MAX_SERVERS {
        let message = format!("more than {MAX_SERVERS} servers; the rest are dropped");
        sink.push(
            Severity::Error,
            Code::TooManyEntries,
            None,
            "",
            None,
            message,
        );
    }
    let entries: Vec<_> = entries.into_iter().take(MAX_SERVERS).collect();
    let aliases = aliases(entries.iter().map(|(key, _)| *key), folders);
    entries
        .into_iter()
        .zip(aliases)
        .map(|(((id, root), entry), alias)| {
            let spec = entry.definition.spec.as_ref().map(|(s, _)| s.clone());
            let digest = spec.as_ref().map_or_else(String::new, ServerSpec::digest);
            ResolvedServer {
                id: id.to_owned(),
                alias,
                root,
                state: entry.state,
                spec,
                digest,
                source: entry.definition.source.clone(),
                shadowed: entry.shadowed.into_iter().cloned().collect(),
            }
        })
        .collect()
}

/// Unique aliases for keys sorted by `(id, root)`. An id that several entries carry is suffixed
/// `-r<folder>` for every folder's entry (the shared one keeps the plain id), so an alias never
/// moves to another folder when the folders are reordered.
fn aliases<'a>(
    keys: impl Iterator<Item = (&'a str, Option<u32>)> + Clone,
    folders: &[String],
) -> Vec<String> {
    let mut taken: BTreeSet<String> = keys.clone().map(|(id, _)| id.to_owned()).collect();
    let mut count: BTreeMap<&str, usize> = BTreeMap::new();
    for (id, _) in keys.clone() {
        *count.entry(id).or_default() += 1;
    }
    keys.map(|(id, root)| {
        let Some(root) = root.filter(|_| count[id] > 1) else {
            return id.to_owned();
        };
        let folder = folders
            .get(root as usize)
            .map_or_else(|| root.to_string(), Clone::clone);
        let mut suffix = format!("-r{folder}");
        let mut attempt = 1;
        loop {
            let stem = &id[..id.len().min(32usize.saturating_sub(suffix.len()))];
            let alias = format!("{stem}{suffix}");
            if taken.insert(alias.clone()) {
                return alias;
            }
            attempt += 1;
            suffix = format!("-r{folder}-{attempt}");
        }
    })
    .collect()
}
