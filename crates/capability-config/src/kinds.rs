//! The definition kinds and their strict parsers.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use url::Url;

use crate::json::{self, canonical_json, child, sha256_digest};
use crate::names::{is_definition_name, is_server_id};
use crate::secret::{secret_value, url_secret};
use crate::spec::{Entry, Issue, ServerSpec, parse_server, shown};
use crate::template::{Reference, Template, is_argument_name, placeholders, reference};
use crate::{DiagnosticCode as Code, MAX_TIMEOUT_MS, SCHEMA_VERSION};

/// Largest definition file, in bytes.
pub const MAX_DEFINITION_BYTES: usize = 64 * 1024;
/// Most files of one kind in one scope and root.
pub const MAX_DIRECTORY_FILES: usize = 64;
/// Most steps of a workflow.
pub const MAX_STEPS: usize = 32;
/// Most steps of a workflow that run at once.
pub const MAX_STEP_CONCURRENCY: u64 = 4;

const MAX_DESCRIPTION: usize = 1024;
const MAX_LIST: usize = 256;
const MAX_NAME: usize = 128;
const MAX_HOMEPAGE: usize = 2048;

/// Instructions added to a session's context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    /// What it is for.
    pub description: Option<String>,
    /// Position among the rules of its scope; lower comes first.
    pub order: i64,
    /// Files it concerns. Informational.
    pub globs: Vec<String>,
    /// The instructions.
    pub body: String,
}

/// One declared argument of a [`Prompt`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptArgument {
    /// Name used as `{{name}}`.
    pub name: String,
    /// Whether it must be given.
    pub required: bool,
}

/// A prompt template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    /// What it does.
    pub description: String,
    /// Declared arguments, in file order.
    pub arguments: Vec<PromptArgument>,
    /// Text with `{{arg}}` placeholders; see [`crate::render_prompt`].
    pub body: String,
}

/// What an agent definition may ask for. The effective set is never more than the caller's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentScope {
    /// Observe.
    Read,
    /// Modify files.
    Write,
    /// Run processes.
    Execute,
    /// Use the network.
    Network,
    /// Control agents and settings.
    Control,
}

/// A managed agent definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    /// What it is for.
    pub description: String,
    /// Its instructions.
    pub prompt: String,
    /// Upper bound of its permissions.
    pub scopes: BTreeSet<AgentScope>,
    /// Model backend.
    pub backend: Option<String>,
    /// Profile that filters what it sees.
    pub profile: Option<String>,
    /// Skills to give it (names or `prefix*`); `None` leaves them as they are.
    pub skills: Option<Vec<String>>,
    /// Rules to give it, by name; `None` leaves them as they are.
    pub rules: Option<Vec<String>>,
}

/// A custom tool: a fixed call of an existing tool. It has no authority of its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomTool {
    /// What it does.
    pub description: String,
    /// JSON Schema of its arguments.
    pub input_schema: Value,
    /// Canonical name of the tool it calls.
    pub tool: String,
    /// Arguments of that call.
    pub arguments: Template,
    /// Time limit.
    pub timeout_ms: Option<u64>,
}

/// What a failed workflow step does to the run.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OnError {
    /// Stop the workflow.
    #[default]
    Stop,
    /// Keep going.
    Continue,
}

/// One tool call of a workflow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    /// Unique within the workflow.
    pub id: String,
    /// Canonical name of the tool it calls.
    pub tool: String,
    /// Arguments of the call.
    pub arguments: Template,
    /// Steps that finish first.
    pub depends_on: BTreeSet<String>,
    /// Failure behaviour.
    pub on_error: OnError,
}

/// An acyclic graph of tool calls.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workflow {
    /// What it does.
    pub description: String,
    /// JSON Schema of its arguments.
    pub input_schema: Value,
    /// Steps in file order.
    pub steps: Vec<Step>,
    /// Steps that may run at once, 1 to [`MAX_STEP_CONCURRENCY`].
    pub max_concurrency: u64,
    /// Time limit of the whole run.
    pub timeout_ms: Option<u64>,
}

/// What a profile selector is matched against.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Selectable {
    /// Exposed tool name.
    Tool,
    /// Skill name.
    Skill,
    /// Prompt name.
    Prompt,
    /// Rule name.
    Rule,
}

/// A filter over what a session sees. It never grants anything.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    /// What it is for.
    pub description: String,
    /// Tools kept: exact names or `prefix*`.
    pub include: Vec<String>,
    /// Tools removed again.
    pub exclude: Vec<String>,
    /// Skills kept; `None` leaves skills unfiltered.
    pub skills: Option<Vec<String>>,
    /// Prompts kept; `None` leaves prompts unfiltered.
    pub prompts: Option<Vec<String>>,
    /// Rules kept; `None` leaves rules unfiltered.
    pub rules: Option<Vec<String>>,
}

fn selected(selectors: &[String], name: &str) -> bool {
    selectors.iter().any(|s| match s.strip_suffix('*') {
        Some(prefix) => name.starts_with(prefix),
        None => s == name,
    })
}

impl Profile {
    /// Whether this profile keeps `name`.
    pub fn allows(&self, kind: Selectable, name: &str) -> bool {
        let list = match kind {
            Selectable::Tool => {
                return selected(&self.include, name) && !selected(&self.exclude, name);
            }
            Selectable::Skill => &self.skills,
            Selectable::Prompt => &self.prompts,
            Selectable::Rule => &self.rules,
        };
        list.as_deref().is_none_or(|l| selected(l, name))
    }
}

/// A declarative file carried by a bundle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleFile {
    /// Definition path such as `rules/style.md`, relative to a definition directory.
    pub path: String,
    /// File text.
    pub content: String,
}

/// A set of definitions to import on request. Resolving it activates nothing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bundle {
    /// What it contains.
    pub description: String,
    /// Its version.
    pub version: String,
    /// Its license.
    pub license: String,
    /// Definition files, each valid on its own.
    pub files: Vec<BundleFile>,
    /// Server definitions by id.
    pub servers: BTreeMap<String, ServerSpec>,
    /// Names of what it expects to exist.
    pub requires: Vec<String>,
    /// Verified `sha256:` of the canonical JSON of the file without `digest`.
    pub digest: Option<String>,
}

/// Descriptive metadata about a plugin. Nothing runs it, so it is never effective.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plugin {
    /// What it is.
    pub description: String,
    /// Its version.
    pub version: String,
    /// Its license.
    pub license: String,
    /// Its web page, `http` or `https`.
    pub homepage: Option<String>,
}

/// Directory and extension of a definition kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Rule,
    Prompt,
    Agent,
    Tool,
    Workflow,
    Profile,
    Bundle,
    Plugin,
}

impl Kind {
    pub fn of(directory: &str) -> Option<Self> {
        Some(match directory {
            "rules" => Self::Rule,
            "prompts" => Self::Prompt,
            "agents" => Self::Agent,
            "tools" => Self::Tool,
            "workflows" => Self::Workflow,
            "profiles" => Self::Profile,
            "bundles" => Self::Bundle,
            "plugins" => Self::Plugin,
            _ => return None,
        })
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Rule | Self::Prompt => ".md",
            _ => ".json",
        }
    }
}

/// A parsed definition and its `enabled` flag, or why the file was rejected.
pub(crate) type Parsed<T> = Result<(T, bool), Vec<Issue>>;

fn rejected(code: Code, pointer: Option<String>, message: impl Into<String>) -> Vec<Issue> {
    vec![Issue {
        code,
        message: message.into(),
        pointer: pointer.unwrap_or_default(),
    }]
}

fn sized(text: &str) -> Result<(), Vec<Issue>> {
    if text.len() > MAX_DEFINITION_BYTES {
        let message = format!("definition is larger than {MAX_DEFINITION_BYTES} bytes");
        return Err(rejected(Code::FileTooLarge, None, message));
    }
    Ok(())
}

/// Multi-line text within bounds.
fn prose(entry: &mut Entry, value: Option<&Value>, at: &str, max: usize) -> String {
    let Some(value) = value else {
        let message = format!("`{at}` is required");
        entry.issue(Code::MissingField, &[at], message);
        return String::new();
    };
    match value.as_str() {
        Some(s) if !s.trim().is_empty() && s.chars().count() <= max && !s.contains('\0') => {
            s.to_owned()
        }
        Some(_) => {
            let message = format!("expected 1 to {max} characters");
            entry.issue(Code::InvalidValue, &[at], message);
            String::new()
        }
        None => {
            entry.issue(Code::InvalidType, &[at], "expected a string");
            String::new()
        }
    }
}

fn flag(entry: &mut Entry, value: Option<&Value>) -> bool {
    value.is_none_or(|v| {
        v.as_bool().unwrap_or_else(|| {
            entry.issue(Code::InvalidType, &["enabled"], "expected a boolean");
            true
        })
    })
}

fn integer(entry: &mut Entry, value: Option<&Value>, at: &str, max: u64) -> Option<u64> {
    let number = value?.as_u64().filter(|n| (1..=max).contains(n));
    if number.is_none() {
        let message = format!("expected an integer from 1 to {max}");
        entry.issue(Code::InvalidValue, &[at], message);
    }
    number
}

fn named(entry: &mut Entry, names: &[String], at: &str) {
    if !names.iter().all(|n| is_definition_name(n)) {
        entry.issue(Code::InvalidValue, &[at], "not a definition name");
    }
}

/// A JSON definition: an object with `schemaVersion`, `description`, `enabled` and `fields`.
fn json_definition<T>(
    text: &str,
    fields: &[&str],
    build: impl FnOnce(&mut Entry, &Map<String, Value>, String) -> T,
) -> Parsed<T> {
    sized(text)?;
    let value = json::parse(text).map_err(|e| rejected(e.code, e.pointer, e.message))?;
    let mut entry = Entry::new("");
    let Some(map) = entry.object(&value, &[]) else {
        return Err(entry.issues);
    };
    if map.get("schemaVersion").and_then(Value::as_u64) != Some(SCHEMA_VERSION.into()) {
        let message = format!("`schemaVersion` must be {SCHEMA_VERSION}");
        let at = Some("/schemaVersion".into());
        return Err(rejected(Code::UnsupportedSchemaVersion, at, message));
    }
    let mut known = vec!["$schema", "schemaVersion", "description", "enabled"];
    known.extend_from_slice(fields);
    entry.unknown_fields(map, &[], &known);
    let description = prose(
        &mut entry,
        map.get("description"),
        "description",
        MAX_DESCRIPTION,
    );
    let enabled = flag(&mut entry, map.get("enabled"));
    let built = build(&mut entry, map, description);
    if entry.issues.is_empty() {
        Ok((built, enabled))
    } else {
        Err(entry.issues)
    }
}

pub(crate) fn agent(text: &str) -> Parsed<Agent> {
    let fields = ["prompt", "scopes", "backend", "profile", "skills", "rules"];
    json_definition(text, &fields, |entry, map, description| {
        let prompt = prose(entry, map.get("prompt"), "prompt", MAX_DEFINITION_BYTES);
        let mut scopes = BTreeSet::new();
        if !map.contains_key("scopes") {
            entry.issue(Code::MissingField, &["scopes"], "`scopes` is required");
        }
        for scope in entry.list(map.get("scopes"), &["scopes"], 8, 16) {
            match serde_json::from_value(Value::String(scope)) {
                Ok(scope) => {
                    scopes.insert(scope);
                }
                Err(_) => entry.issue(Code::InvalidValue, &["scopes"], "unknown scope"),
            }
        }
        let optional = |entry: &mut Entry, field: &str| {
            map.get(field)
                .and_then(|v| entry.text(v, &[field], MAX_NAME))
        };
        let backend = optional(entry, "backend");
        let profile = optional(entry, "profile");
        if let Some(p) = &profile {
            named(entry, std::slice::from_ref(p), "profile");
        }
        let skills = map
            .get("skills")
            .map(|v| selectors(entry, Some(v), "skills"));
        let rules = map
            .get("rules")
            .map(|v| entry.list(Some(v), &["rules"], MAX_LIST, MAX_NAME));
        named(entry, rules.as_deref().unwrap_or_default(), "rules");
        Agent {
            description,
            prompt,
            scopes,
            backend,
            profile,
            skills,
            rules,
        }
    })
}

/// Rejects schema references that would leave the document.
fn local_refs(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().all(local_refs),
        Value::Object(map) => map.iter().all(|(k, v)| {
            if matches!(k.as_str(), "$ref" | "$dynamicRef" | "$recursiveRef") {
                v.as_str().is_some_and(|r| r.starts_with('#'))
            } else {
                local_refs(v)
            }
        }),
        _ => true,
    }
}

fn input_schema(entry: &mut Entry, value: Option<&Value>) -> Value {
    let Some(schema) = value else {
        let message = "`inputSchema` is required";
        entry.issue(Code::MissingField, &["inputSchema"], message);
        return Value::Null;
    };
    if schema.get("type").and_then(Value::as_str) != Some("object")
        || schema.get("properties").is_some_and(|p| !p.is_object())
    {
        let message = "expected an object schema";
        entry.issue(Code::InvalidValue, &["inputSchema"], message);
    } else if !local_refs(schema) {
        let message = "only references within the schema (`#...`) are allowed";
        entry.issue(Code::InvalidValue, &["inputSchema"], message);
    }
    schema.clone()
}

/// Checks a template and collects the steps it names.
fn check_template<'v>(
    node: &'v Value,
    schema: &Value,
    steps: &mut Vec<&'v str>,
) -> Result<(), &'static str> {
    match node {
        Value::Array(items) => items
            .iter()
            .try_for_each(|v| check_template(v, schema, steps)),
        Value::Object(map) => match reference(map) {
            None => map
                .values()
                .try_for_each(|v| check_template(v, schema, steps)),
            Some(Err(_)) => Err("a `$arg` or `$step` object takes no other members"),
            Some(Ok(Reference::Arg(name))) => {
                match schema.get("properties").and_then(|p| p.get(name)) {
                    Some(_) => Ok(()),
                    None => Err("`$arg` names no property of `inputSchema`"),
                }
            }
            Some(Ok(Reference::Step { step, .. })) => {
                steps.push(step);
                Ok(())
            }
        },
        Value::String(s) if secret_value(s) => Err("looks like a credential"),
        _ => Ok(()),
    }
}

/// The `arguments` template of a call and the steps it names.
fn arguments<'v>(
    entry: &mut Entry,
    value: Option<&'v Value>,
    at: &[&str],
    schema: &Value,
) -> (Template, Vec<&'v str>) {
    let mut steps = Vec::new();
    let Some(value) = value else {
        entry.issue(Code::MissingField, at, "`arguments` is required");
        return (Template(Value::Null), steps);
    };
    if !value.as_object().is_some_and(|m| reference(m).is_none()) {
        entry.issue(Code::InvalidType, at, "expected an object");
    } else if let Err(message) = check_template(value, schema, &mut steps) {
        entry.issue(Code::InvalidValue, at, message);
    }
    (Template(value.clone()), steps)
}

/// The canonical name of a called tool. Custom tools and workflows cannot be called, so no
/// definition can reach itself.
fn target(entry: &mut Entry, map: &Map<String, Value>, at: &[&str], in_workflow: bool) -> String {
    let name = entry.required(map, at, "tool", MAX_NAME);
    let path: Vec<&str> = at.iter().copied().chain(["tool"]).collect();
    let lower = name.to_ascii_lowercase();
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    {
        entry.issue(Code::InvalidValue, &path, "not a tool name");
    } else if lower.starts_with("custom__") || lower.starts_with("workflow__") {
        let message = "custom tools and workflows cannot be called from a definition";
        entry.issue(Code::InvalidValue, &path, message);
    } else if in_workflow
        && (lower.starts_with("subagent_") || lower == "execute" || lower.starts_with("execute_"))
    {
        let message = "subagent and execute tools cannot be workflow steps";
        entry.issue(Code::InvalidValue, &path, message);
    }
    name
}

pub(crate) fn custom_tool(text: &str) -> Parsed<CustomTool> {
    let fields = ["inputSchema", "tool", "arguments", "timeoutMs"];
    json_definition(text, &fields, |entry, map, description| {
        let input_schema = input_schema(entry, map.get("inputSchema"));
        let tool = target(entry, map, &[], false);
        let (arguments, steps) =
            arguments(entry, map.get("arguments"), &["arguments"], &input_schema);
        if !steps.is_empty() {
            let message = "`$step` only exists in workflows";
            entry.issue(Code::InvalidValue, &["arguments"], message);
        }
        let timeout_ms = integer(entry, map.get("timeoutMs"), "timeoutMs", MAX_TIMEOUT_MS);
        CustomTool {
            description,
            input_schema,
            tool,
            arguments,
            timeout_ms,
        }
    })
}

fn steps(entry: &mut Entry, value: Option<&Value>, schema: &Value) -> Vec<Step> {
    let items = value.and_then(Value::as_array);
    let Some(items) = items.filter(|i| (1..=MAX_STEPS).contains(&i.len())) else {
        let message = format!("expected 1 to {MAX_STEPS} steps");
        entry.issue(Code::TooManyEntries, &["steps"], message);
        return Vec::new();
    };
    let mut out: Vec<Step> = Vec::with_capacity(items.len());
    let mut named_steps: Vec<Vec<&str>> = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        let index = i.to_string();
        let at = ["steps", index.as_str()];
        let Some(map) = entry.object(item, &at) else {
            return Vec::new();
        };
        entry.unknown_fields(
            map,
            &at,
            &["id", "tool", "arguments", "dependsOn", "onError"],
        );
        let id = entry.required(map, &at, "id", 48);
        if !is_definition_name(&id.replace('_', "-")) || out.iter().any(|s| s.id == id) {
            let message = "step ids are unique, of a-z, 0-9, `-` and `_`";
            entry.issue(Code::InvalidId, &["steps", &index, "id"], message);
        }
        let tool = target(entry, map, &at, true);
        let (arguments, referenced) = arguments(
            entry,
            map.get("arguments"),
            &["steps", &index, "arguments"],
            schema,
        );
        let depends_on = entry
            .list(
                map.get("dependsOn"),
                &["steps", &index, "dependsOn"],
                MAX_STEPS,
                48,
            )
            .into_iter()
            .collect();
        let on_error = match map.get("onError").map(Value::as_str) {
            None | Some(Some("stop")) => OnError::Stop,
            Some(Some("continue")) => OnError::Continue,
            _ => {
                let message = "expected stop or continue";
                entry.issue(Code::InvalidValue, &["steps", &index, "onError"], message);
                OnError::Stop
            }
        };
        named_steps.push(referenced);
        out.push(Step {
            id,
            tool,
            arguments,
            depends_on,
            on_error,
        });
    }
    check_graph(entry, &out, &named_steps);
    out
}

/// Dependencies must exist and be acyclic, and results are only read from (transitive) ones.
fn check_graph(entry: &mut Entry, steps: &[Step], referenced: &[Vec<&str>]) {
    let index: BTreeMap<&str, usize> = steps
        .iter()
        .enumerate()
        .map(|(i, s)| (s.id.as_str(), i))
        .collect();
    let mut direct = vec![0u64; steps.len()];
    for (i, step) in steps.iter().enumerate() {
        for dependency in &step.depends_on {
            match index.get(dependency.as_str()) {
                Some(&d) => direct[i] |= 1 << d,
                None => {
                    let message = format!("no step `{}`", shown(dependency));
                    let at = ["steps", &i.to_string(), "dependsOn"];
                    entry.issue(Code::MissingReference, &at, message);
                }
            }
        }
    }
    // Repeatedly finish every step whose dependencies are finished; `all` is its closure.
    let mut all = vec![0u64; steps.len()];
    let mut done = 0u64;
    loop {
        let before = done;
        for i in 0..steps.len() {
            if done & (1 << i) == 0 && direct[i] & !done == 0 {
                all[i] = (0..steps.len())
                    .filter(|d| direct[i] & (1 << d) != 0)
                    .fold(direct[i], |set, d| set | all[d]);
                done |= 1 << i;
            }
        }
        if done == before {
            break;
        }
    }
    if done.count_ones() as usize != steps.len() {
        let message = "steps depend on each other in a cycle";
        entry.issue(Code::DependencyCycle, &["steps"], message);
        return;
    }
    for (i, names) in referenced.iter().enumerate() {
        if names
            .iter()
            .any(|n| index.get(n).is_none_or(|&d| all[i] & (1 << d) == 0))
        {
            let message = "`$step` may only name a step this one depends on";
            let at = ["steps", &i.to_string(), "arguments"];
            entry.issue(Code::MissingReference, &at, message);
        }
    }
}

pub(crate) fn workflow(text: &str) -> Parsed<Workflow> {
    let fields = ["inputSchema", "steps", "maxConcurrency", "timeoutMs"];
    json_definition(text, &fields, |entry, map, description| {
        let input_schema = input_schema(entry, map.get("inputSchema"));
        let steps = steps(entry, map.get("steps"), &input_schema);
        let max_concurrency = integer(
            entry,
            map.get("maxConcurrency"),
            "maxConcurrency",
            MAX_STEP_CONCURRENCY,
        )
        .unwrap_or(1);
        let timeout_ms = integer(entry, map.get("timeoutMs"), "timeoutMs", MAX_TIMEOUT_MS);
        Workflow {
            description,
            input_schema,
            steps,
            max_concurrency,
            timeout_ms,
        }
    })
}

fn selectors(entry: &mut Entry, value: Option<&Value>, at: &str) -> Vec<String> {
    let list = entry.list(value, &[at], MAX_LIST, MAX_NAME);
    let valid = |s: &String| {
        s.strip_suffix('*')
            .unwrap_or(s)
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
    };
    if !list.iter().all(valid) {
        let message = "a selector is a name or `prefix*`";
        entry.issue(Code::InvalidValue, &[at], message);
    }
    list
}

pub(crate) fn profile(text: &str) -> Parsed<Profile> {
    let fields = ["include", "exclude", "skills", "prompts", "rules"];
    json_definition(text, &fields, |entry, map, description| {
        if !map.contains_key("include") {
            entry.issue(Code::MissingField, &["include"], "`include` is required");
        }
        let mut optional = |field| map.get(field).map(|v| selectors(entry, Some(v), field));
        let skills = optional("skills");
        let prompts = optional("prompts");
        let rules = optional("rules");
        Profile {
            description,
            include: selectors(entry, map.get("include"), "include"),
            exclude: selectors(entry, map.get("exclude"), "exclude"),
            skills,
            prompts,
            rules,
        }
    })
}

/// Checks one file of a bundle with the parser of its kind.
fn check_bundled(path: &str, content: &str) -> Result<(), Vec<Issue>> {
    let parts = path.split_once('/').and_then(|(directory, file)| {
        let kind = Kind::of(directory).filter(|k| *k != Kind::Bundle)?;
        let name = file.strip_suffix(kind.extension())?;
        is_definition_name(name).then_some(kind)
    });
    match parts {
        Some(Kind::Rule) => rule(content).map(drop),
        Some(Kind::Prompt) => prompt(content).map(drop),
        Some(Kind::Agent) => agent(content).map(drop),
        Some(Kind::Tool) => custom_tool(content).map(drop),
        Some(Kind::Workflow) => workflow(content).map(drop),
        Some(Kind::Profile) => profile(content).map(drop),
        Some(Kind::Plugin) => plugin(content).map(drop),
        Some(Kind::Bundle) | None => Err(rejected(
            Code::InvalidValue,
            None,
            "not a definition path a bundle may carry",
        )),
    }
}

fn bundle_files(entry: &mut Entry, value: Option<&Value>) -> Vec<BundleFile> {
    let items = value.and_then(Value::as_array);
    let Some(items) = items.filter(|i| i.len() <= MAX_DIRECTORY_FILES) else {
        let message = format!("`files` is an array of at most {MAX_DIRECTORY_FILES} files");
        entry.issue(Code::InvalidValue, &["files"], message);
        return Vec::new();
    };
    let mut out: Vec<BundleFile> = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        let index = i.to_string();
        let at = ["files", index.as_str()];
        let Some(map) = entry.object(item, &at) else {
            continue;
        };
        entry.unknown_fields(map, &at, &["path", "content"]);
        let path = entry.required(map, &at, "path", MAX_NAME);
        let content = map.get("content").and_then(Value::as_str);
        let Some(content) = content else {
            let message = "`content` must be a string";
            entry.issue(Code::InvalidType, &["files", &index, "content"], message);
            continue;
        };
        if out.iter().any(|f| f.path == path) {
            let message = "the bundle holds this path twice";
            entry.issue(Code::DuplicateSource, &["files", &index, "path"], message);
        }
        if let Err(issues) = check_bundled(&path, content) {
            let base = format!("/files/{index}/content");
            entry.issues.extend(issues.into_iter().map(|issue| Issue {
                pointer: base.clone(),
                ..issue
            }));
        }
        out.push(BundleFile {
            path,
            content: content.to_owned(),
        });
    }
    out
}

fn bundle_servers(entry: &mut Entry, value: Option<&Value>) -> BTreeMap<String, ServerSpec> {
    let mut out = BTreeMap::new();
    let Some(map) = value.and_then(|v| entry.object(v, &["servers"])) else {
        return out;
    };
    for (id, server) in map {
        let pointer = child("/servers", id);
        if !is_server_id(id) {
            let message = "not a server id";
            entry.issue(Code::InvalidId, &["servers", id], message);
            continue;
        }
        match parse_server(server, &pointer) {
            Ok(parsed) => {
                out.insert(id.clone(), parsed.spec);
            }
            Err(issues) => entry.issues.extend(issues),
        }
    }
    out
}

pub(crate) fn bundle(text: &str) -> Parsed<Bundle> {
    let fields = [
        "version", "license", "files", "servers", "requires", "digest",
    ];
    json_definition(text, &fields, |entry, map, description| {
        let version = entry.required(map, &[], "version", 64);
        let license = entry.required(map, &[], "license", MAX_NAME);
        let files = bundle_files(entry, map.get("files"));
        let servers = bundle_servers(entry, map.get("servers"));
        let requires = entry.list(map.get("requires"), &["requires"], MAX_LIST, MAX_NAME);
        let digest = map.get("digest").map(|claimed| {
            let mut unsigned = map.clone();
            unsigned.remove("digest");
            let actual = sha256_digest(canonical_json(&Value::Object(unsigned)).as_bytes());
            if claimed.as_str() != Some(&actual) {
                let message = "the bundle does not match its digest";
                entry.issue(Code::DigestMismatch, &["digest"], message);
            }
            actual
        });
        Bundle {
            description,
            version,
            license,
            files,
            servers,
            requires,
            digest,
        }
    })
}

/// A web address without credentials.
fn web_url(value: &str) -> bool {
    Url::parse(value).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
    }) && url_secret(value).is_none()
}

/// The second value is `false` whatever the file says: there is no way to execute a plugin.
pub(crate) fn plugin(text: &str) -> Parsed<Plugin> {
    let fields = ["version", "license", "homepage"];
    json_definition(text, &fields, |entry, map, description| {
        let version = entry.required(map, &[], "version", 64);
        let license = entry.required(map, &[], "license", MAX_NAME);
        let homepage = map
            .get("homepage")
            .and_then(|v| entry.text(v, &["homepage"], MAX_HOMEPAGE));
        if homepage.as_deref().is_some_and(|url| !web_url(url)) {
            let message = "expected an http or https URL without credentials";
            entry.issue(Code::InvalidUrl, &["homepage"], message);
        }
        Plugin {
            description,
            version,
            license,
            homepage,
        }
    })
    .map(|(plugin, _)| (plugin, false))
}

/// A front matter value: the small subset of YAML these files need.
enum Field {
    Text(String),
    List(Vec<String>),
}

fn scalar(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.starts_with('"') {
        serde_json::from_str(raw).ok()
    } else if let Some(rest) = raw.strip_prefix('\'') {
        Some(rest.strip_suffix('\'')?.replace("''", "'"))
    } else if raw.starts_with(['|', '>', '{', '[', '&', '*', '!']) {
        None
    } else {
        Some(raw.to_owned())
    }
}

/// Splits `---` front matter from the body. A file without it is all body.
fn front_matter(text: &str) -> Result<(BTreeMap<String, Field>, String), Vec<Issue>> {
    sized(text)?;
    let text = text
        .strip_prefix('\u{feff}')
        .unwrap_or(text)
        .replace("\r\n", "\n");
    let mut fields = BTreeMap::new();
    let Some(rest) = text.strip_prefix("---\n") else {
        return Ok((fields, text));
    };
    let bad = |line: usize, message: &str| {
        let message = format!("front matter line {line}: {message}");
        rejected(Code::InvalidValue, None, message)
    };
    let mut lines = rest.split_inclusive('\n').enumerate();
    let mut consumed = 0;
    let mut open_list: Option<String> = None;
    for (i, line) in &mut lines {
        consumed += line.len();
        // The first line of the file is the opening `---`.
        let number = i + 2;
        let line = line.trim_end();
        if line == "---" {
            return Ok((fields, rest[consumed..].to_owned()));
        }
        if line.is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        if let Some(item) = line.trim_start().strip_prefix("- ") {
            let list = open_list.as_ref().and_then(|k| fields.get_mut(k));
            let (Some(Field::List(list)), Some(item)) = (list, scalar(item)) else {
                return Err(bad(number, "unexpected list item"));
            };
            list.push(item);
            continue;
        }
        let Some((key, raw)) = line.split_once(':') else {
            return Err(bad(number, "expected `key: value`"));
        };
        let (key, raw) = (key.trim_end(), raw.trim());
        if key.starts_with(char::is_whitespace) {
            return Err(bad(number, "nested values are not supported"));
        }
        open_list = None;
        let field = if raw.is_empty() {
            open_list = Some(key.to_owned());
            Field::List(Vec::new())
        } else if let Some(inner) = raw.strip_prefix('[').and_then(|r| r.strip_suffix(']')) {
            let items = inner.split(',').map(str::trim).filter(|s| !s.is_empty());
            let Some(items) = items.map(scalar).collect() else {
                return Err(bad(number, "unsupported list item"));
            };
            Field::List(items)
        } else {
            let Some(value) = scalar(raw) else {
                return Err(bad(number, "unsupported value"));
            };
            Field::Text(value)
        };
        if fields.insert(key.to_owned(), field).is_some() {
            return Err(rejected(
                Code::DuplicateKey,
                None,
                "duplicate front matter key",
            ));
        }
    }
    Err(rejected(
        Code::InvalidValue,
        None,
        "front matter is not closed",
    ))
}

/// Common checks of a Markdown definition: known keys, `description`, `enabled` and a body.
struct Markdown {
    fields: BTreeMap<String, Field>,
    body: String,
    description: Option<String>,
    enabled: bool,
}

fn markdown(text: &str, known: &[&str]) -> Result<Markdown, Vec<Issue>> {
    let (mut fields, body) = front_matter(text)?;
    if let Some(key) = fields
        .keys()
        .find(|k| !["description", "enabled"].contains(&k.as_str()) && !known.contains(&k.as_str()))
    {
        let message = format!("unknown field `{}`", shown(key));
        return Err(rejected(Code::UnknownField, None, message));
    }
    let description = match fields.remove("description") {
        None => None,
        Some(Field::Text(d)) if !d.is_empty() && d.chars().count() <= MAX_DESCRIPTION => Some(d),
        Some(_) => {
            let message = format!("`description` is 1 to {MAX_DESCRIPTION} characters");
            return Err(rejected(Code::InvalidValue, None, message));
        }
    };
    let enabled = match fields.remove("enabled") {
        None => true,
        Some(Field::Text(v)) if v == "true" || v == "false" => v == "true",
        Some(_) => {
            return Err(rejected(Code::InvalidType, None, "`enabled` is a boolean"));
        }
    };
    let body = body.trim_matches('\n').to_owned();
    if body.trim().is_empty() {
        return Err(rejected(Code::MissingField, None, "the body is empty"));
    }
    Ok(Markdown {
        fields,
        body,
        description,
        enabled,
    })
}

fn list_field(fields: &mut BTreeMap<String, Field>, key: &str) -> Result<Vec<String>, Vec<Issue>> {
    match fields.remove(key) {
        None => Ok(Vec::new()),
        Some(Field::List(l)) if l.len() <= MAX_LIST => Ok(l),
        Some(_) => {
            let message = format!("`{key}` is a list of at most {MAX_LIST}");
            Err(rejected(Code::InvalidType, None, message))
        }
    }
}

pub(crate) fn rule(text: &str) -> Parsed<Rule> {
    let mut file = markdown(text, &["order", "globs"])?;
    let order = match file.fields.remove("order") {
        None => 100,
        Some(Field::Text(v)) => v
            .parse()
            .map_err(|_| rejected(Code::InvalidType, None, "`order` is an integer"))?,
        Some(Field::List(_)) => {
            return Err(rejected(Code::InvalidType, None, "`order` is an integer"));
        }
    };
    let globs = list_field(&mut file.fields, "globs")?;
    let rule = Rule {
        description: file.description,
        order,
        globs,
        body: file.body,
    };
    Ok((rule, file.enabled))
}

pub(crate) fn prompt(text: &str) -> Parsed<Prompt> {
    let mut file = markdown(text, &["arguments"])?;
    let Some(description) = file.description else {
        return Err(rejected(
            Code::MissingField,
            None,
            "`description` is required",
        ));
    };
    let mut arguments: Vec<PromptArgument> = Vec::new();
    for raw in list_field(&mut file.fields, "arguments")? {
        let name = raw.strip_suffix('?').unwrap_or(&raw);
        if !is_argument_name(name) || arguments.iter().any(|a| a.name == name) {
            let message = "argument names are unique identifiers";
            return Err(rejected(Code::InvalidValue, None, message));
        }
        arguments.push(PromptArgument {
            name: name.to_owned(),
            required: !raw.ends_with('?'),
        });
    }
    if let Some(name) = placeholders(&file.body).find(|n| !arguments.iter().any(|a| a.name == *n)) {
        let message = format!("`{{{{{name}}}}}` is not a declared argument");
        return Err(rejected(Code::MissingReference, None, message));
    }
    let prompt = Prompt {
        description,
        arguments,
        body: file.body,
    };
    Ok((prompt, file.enabled))
}
