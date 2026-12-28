//! Canonical tool and resource registry. Tools are defined once here; arguments are validated against the schema
//! before any backend sees them.

use codemcp_protocol::Category;
use jsonschema::error::{ValidationError, ValidationErrorKind};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::ops::Deref;
use std::sync::Arc;

/// Name prefixes of tools defined at runtime. Native tools may not use them, dynamic tools must.
const DYNAMIC_PREFIXES: [&str; 3] = ["mcp__", "custom__", "workflow__"];

/// Whether `name` belongs to a dynamic (runtime-defined) tool. Because the two namespaces are disjoint, behaviour keyed
/// on a native tool's name can never apply to a dynamic one.
pub fn is_dynamic_name(name: &str) -> bool {
    DYNAMIC_PREFIXES.iter().any(|p| name.starts_with(p))
}

/// A tool definition.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolDef {
    /// Unique tool name.
    pub name: Cow<'static, str>,
    /// Short display title.
    pub title: Cow<'static, str>,
    /// What the tool does and its limits.
    pub description: Cow<'static, str>,
    /// JSON Schema (draft 2020-12) of the arguments; must be an object schema.
    pub input_schema: Value,
    /// Privilege category (drives policy, approvals and handoff behaviour).
    pub category: Category,
}

impl ToolDef {
    /// Whether this tool was defined at runtime; see [`is_dynamic_name`].
    pub fn is_dynamic(&self) -> bool {
        is_dynamic_name(&self.name)
    }
}

/// A readable resource.
#[derive(Debug, Clone)]
pub struct ResourceDef {
    /// Absolute URI.
    pub uri: &'static str,
    /// Name.
    pub name: &'static str,
    /// Description.
    pub description: &'static str,
    /// MIME type of the content.
    pub mime_type: &'static str,
}

/// Completion candidates for one template argument: given the text typed so far, returns at most a bounded number of
/// values. It must be cheap and side-effect free and may only return values every caller with the `read` scope may see.
pub type Completer = fn(argument: &str, typed: &str) -> Vec<String>;

/// A parameterized resource: `codemcp://kind/literal/{param}/{+rest}`. `{param}` matches one path segment and
/// `{+rest}` (last only) one or more. A template declares a shape; it says nothing about which objects exist.
#[derive(Debug, Clone)]
pub struct ResourceTemplateDef {
    /// The URI template.
    pub uri_template: &'static str,
    /// Name.
    pub name: &'static str,
    /// Description.
    pub description: &'static str,
    /// MIME type of the content.
    pub mime_type: &'static str,
    /// Candidates for its arguments, when it can offer any without asking anything.
    pub completer: Option<Completer>,
}

/// How a URI matched the registry.
#[derive(Debug, Clone, Copy)]
pub enum ResourceMatch<'a> {
    /// A registered fixed resource.
    Fixed(&'a ResourceDef),
    /// An instance of a registered template.
    Template(&'a ResourceTemplateDef),
}

/// Longest accepted resource URI, in bytes.
pub const MAX_RESOURCE_URI_BYTES: usize = 256;
const SCHEME: &str = "codemcp://";

fn plain_segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// Splits a reference into kind and segments under the strict grammar: ASCII names only, no percent-encoding, query,
/// fragment, backslash, `@`, control character or empty segment. The root `codemcp://` has an empty kind. The same
/// grammar guards `resource_read` in the workspace host (`workspace/resource-uri.ts`).
pub fn parse_resource_uri(uri: &str) -> Option<(&str, Vec<&str>)> {
    if uri.is_empty() || uri.len() > MAX_RESOURCE_URI_BYTES {
        return None;
    }
    if uri == SCHEME {
        return Some(("", Vec::new()));
    }
    let rest = uri.strip_prefix(SCHEME)?;
    let (kind, path) = match rest.split_once('/') {
        Some((k, p)) => (k, Some(p)),
        None => (rest, None),
    };
    if kind.is_empty() || !kind.bytes().all(|b| b.is_ascii_lowercase()) {
        return None;
    }
    let segments: Vec<&str> = path.map_or_else(Vec::new, |p| p.split('/').collect());
    segments
        .iter()
        .all(|s| plain_segment(s))
        .then_some((kind, segments))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Part {
    Lit(String),
    Param { name: String, rest: bool },
}

fn compile_template(t: &str) -> Result<(String, Vec<Part>), String> {
    let rest = t
        .strip_prefix(SCHEME)
        .ok_or_else(|| format!("template {t} is not a codemcp:// URI"))?;
    let mut it = rest.split('/');
    let kind = it.next().unwrap_or("");
    if kind.is_empty() || !kind.bytes().all(|b| b.is_ascii_lowercase()) {
        return Err(format!("template {t} has no plain kind"));
    }
    let raw: Vec<&str> = it.collect();
    let mut parts = Vec::with_capacity(raw.len());
    for (i, p) in raw.iter().enumerate() {
        if let Some(inner) = p.strip_prefix('{').and_then(|x| x.strip_suffix('}')) {
            let (rest_param, name) = inner
                .strip_prefix('+')
                .map_or((false, inner), |n| (true, n));
            let ok = name.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
                && name.chars().all(|c| c.is_ascii_alphanumeric());
            if !ok || (rest_param && i + 1 != raw.len()) {
                return Err(format!("template {t}: bad parameter {p}"));
            }
            parts.push(Part::Param {
                name: name.to_owned(),
                rest: rest_param,
            });
        } else if plain_segment(p) {
            parts.push(Part::Lit((*p).to_owned()));
        } else {
            return Err(format!("template {t}: bad literal {p}"));
        }
    }
    Ok((kind.to_owned(), parts))
}

fn matches_template(kind: &str, parts: &[Part], uri_kind: &str, segments: &[&str]) -> bool {
    if kind != uri_kind {
        return false;
    }
    for (i, p) in parts.iter().enumerate() {
        match p {
            Part::Lit(l) => {
                if segments.get(i) != Some(&l.as_str()) {
                    return false;
                }
            }
            Part::Param { rest: true, .. } => return segments.len() > i,
            Part::Param { .. } => {
                if segments.get(i).is_none() {
                    return false;
                }
            }
        }
    }
    segments.len() == parts.len()
}

fn templates_overlap(a: &(String, Vec<Part>), b: &(String, Vec<Part>)) -> bool {
    if a.0 != b.0 {
        return false;
    }
    for i in 0..a.1.len().max(b.1.len()) {
        let (Some(x), Some(y)) = (a.1.get(i), b.1.get(i)) else {
            return false;
        };
        if matches!(x, Part::Param { rest: true, .. })
            || matches!(y, Part::Param { rest: true, .. })
        {
            return true;
        }
        if let (Part::Lit(l), Part::Lit(m)) = (x, y)
            && l != m
        {
            return false;
        }
    }
    true
}

/// One argument a prompt accepts. Values are always strings.
#[derive(Debug, Clone)]
pub struct PromptArgDef {
    /// Argument name (`[a-z][a-z0-9_]*`).
    pub name: &'static str,
    /// What the argument is for.
    pub description: &'static str,
    /// Whether the client must supply it.
    pub required: bool,
}

/// A prompt template the person can pick in their client. Rendering is text only and has no effect.
#[derive(Debug, Clone)]
pub struct PromptDef {
    /// Unique name (`[a-z][a-z0-9_]*`, at most 64 characters).
    pub name: &'static str,
    /// Short display title.
    pub title: &'static str,
    /// What the prompt asks the model to do.
    pub description: &'static str,
    /// Declared arguments; anything else is refused.
    pub arguments: Vec<PromptArgDef>,
}

/// Longest accepted value of one prompt argument, in bytes.
pub const MAX_PROMPT_ARG_BYTES: usize = 4096;
/// Longest accepted sum of all prompt argument values, in bytes.
pub const MAX_PROMPT_ARGS_TOTAL_BYTES: usize = 16 * 1024;

fn plain_name(s: &str) -> bool {
    let mut chars = s.chars();
    s.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

impl PromptDef {
    /// Checks the definition itself (names, duplicates).
    fn validate(&self) -> Result<(), String> {
        if !plain_name(self.name) {
            return Err(format!("prompt name {:?} is not a plain name", self.name));
        }
        let mut seen = std::collections::BTreeSet::new();
        for a in &self.arguments {
            if !plain_name(a.name) || !seen.insert(a.name) {
                return Err(format!(
                    "prompt {}: bad or duplicate argument {:?}",
                    self.name, a.name
                ));
            }
        }
        Ok(())
    }

    /// Checks a request's arguments: every key declared, every value a bounded string, every required one present.
    pub fn check_arguments(&self, args: &serde_json::Map<String, Value>) -> Result<(), String> {
        let mut total = 0usize;
        for (k, v) in args {
            if !self.arguments.iter().any(|a| a.name == k) {
                return Err(format!("unknown argument {k:?}"));
            }
            let Some(s) = v.as_str() else {
                return Err(format!("argument {k} must be a string"));
            };
            if s.len() > MAX_PROMPT_ARG_BYTES {
                return Err(format!(
                    "argument {k} is longer than {MAX_PROMPT_ARG_BYTES} bytes"
                ));
            }
            total += s.len();
        }
        if total > MAX_PROMPT_ARGS_TOTAL_BYTES {
            return Err(format!(
                "arguments are longer than {MAX_PROMPT_ARGS_TOTAL_BYTES} bytes together"
            ));
        }
        if let Some(a) = self
            .arguments
            .iter()
            .find(|a| a.required && !args.contains_key(a.name))
        {
            return Err(format!("missing required argument {}", a.name));
        }
        Ok(())
    }
}

/// A definition together with its compiled schema, as one snapshot holds it.
pub struct RegisteredTool {
    def: ToolDef,
    validator: jsonschema::Validator,
}

impl RegisteredTool {
    pub(crate) fn new(def: ToolDef, validator: jsonschema::Validator) -> Self {
        Self { def, validator }
    }
}

impl Deref for RegisteredTool {
    type Target = ToolDef;

    fn deref(&self) -> &ToolDef {
        &self.def
    }
}

/// One immutable snapshot of the catalogue: the native tools, resources and prompts, plus the dynamic tools published
/// through a [`RegistryHandle`](crate::RegistryHandle).
#[derive(Clone)]
pub struct Registry {
    /// Native tools in registration order, then dynamic tools sorted by name.
    tools: Vec<Arc<RegisteredTool>>,
    native: usize,
    revision: u64,
    resources: Arc<Vec<ResourceDef>>,
    templates: Arc<Vec<(ResourceTemplateDef, String, Vec<Part>)>>,
    prompts: Arc<Vec<PromptDef>>,
}

impl Registry {
    /// Builds a registry, rejecting duplicate names and invalid schemas up front.
    pub fn new(tools: Vec<ToolDef>, resources: Vec<ResourceDef>) -> Result<Self, String> {
        let mut seen = std::collections::BTreeSet::new();
        let mut out = Vec::with_capacity(tools.len());
        for def in tools {
            if def.is_dynamic() {
                return Err(format!("native tool {} uses a dynamic prefix", def.name));
            }
            if !seen.insert(def.name.clone()) {
                return Err(format!("duplicate tool {}", def.name));
            }
            if def.input_schema.get("type") != Some(&json!("object")) {
                return Err(format!("tool {} schema must be an object schema", def.name));
            }
            let validator = jsonschema::validator_for(&def.input_schema)
                .map_err(|e| format!("tool {}: {e}", def.name))?;
            out.push(Arc::new(RegisteredTool { def, validator }));
        }
        Ok(Self {
            native: out.len(),
            tools: out,
            revision: 0,
            resources: Arc::new(resources),
            templates: Arc::default(),
            prompts: Arc::default(),
        })
    }

    /// Registers resource templates and checks every resource definition: fixed URIs must be well formed and unique,
    /// templates well formed and unable to match the same URI as another template. (A fixed URI may be an instance of
    /// a template: fixed matches win.)
    pub fn with_resource_templates(
        mut self,
        templates: Vec<ResourceTemplateDef>,
    ) -> Result<Self, String> {
        let mut fixed = std::collections::BTreeSet::new();
        for r in self.resources.iter() {
            if parse_resource_uri(r.uri).is_none() || !fixed.insert(r.uri) {
                return Err(format!("resource {} is malformed or duplicated", r.uri));
            }
        }
        let mut out: Vec<(ResourceTemplateDef, String, Vec<Part>)> = Vec::new();
        for t in templates {
            let (kind, parts) = compile_template(t.uri_template)?;
            for (_, k, p) in &out {
                if templates_overlap(&(kind.clone(), parts.clone()), &(k.clone(), p.clone())) {
                    return Err(format!("ambiguous resource template {}", t.uri_template));
                }
            }
            out.push((t, kind, parts));
        }
        self.templates = Arc::new(out);
        Ok(self)
    }

    /// Resource templates in registration order.
    pub fn resource_templates(&self) -> impl Iterator<Item = &ResourceTemplateDef> {
        self.templates.iter().map(|(t, _, _)| t)
    }

    /// Finds the registration a URI belongs to: an exact fixed resource first, then an anchored template match.
    /// Anything outside the strict grammar matches nothing.
    pub fn match_resource(&self, uri: &str) -> Option<ResourceMatch<'_>> {
        let (kind, segments) = parse_resource_uri(uri)?;
        if let Some(r) = self.resources.iter().find(|r| r.uri == uri) {
            return Some(ResourceMatch::Fixed(r));
        }
        self.templates
            .iter()
            .find(|(_, k, p)| matches_template(k, p, kind, &segments))
            .map(|(t, _, _)| ResourceMatch::Template(t))
    }

    /// Whether any template offers completion.
    pub fn has_completions(&self) -> bool {
        self.templates.iter().any(|(t, _, _)| t.completer.is_some())
    }

    /// Looks a template up by its exact declaration.
    pub fn resource_template(&self, uri_template: &str) -> Option<&ResourceTemplateDef> {
        self.templates
            .iter()
            .map(|(t, _, _)| t)
            .find(|t| t.uri_template == uri_template)
    }

    /// Adds the prompt templates, rejecting duplicates and malformed definitions.
    pub fn with_prompts(mut self, prompts: Vec<PromptDef>) -> Result<Self, String> {
        let mut seen = std::collections::BTreeSet::new();
        for p in &prompts {
            p.validate()?;
            if !seen.insert(p.name) {
                return Err(format!("duplicate prompt {}", p.name));
            }
        }
        self.prompts = Arc::new(prompts);
        Ok(self)
    }

    /// Prompt definitions in registration order.
    pub fn prompts(&self) -> impl Iterator<Item = &PromptDef> {
        self.prompts.iter()
    }

    /// Looks a prompt up.
    pub fn prompt(&self, name: &str) -> Option<&PromptDef> {
        self.prompts.iter().find(|p| p.name == name)
    }

    /// Whether any prompts are registered.
    pub fn has_prompts(&self) -> bool {
        !self.prompts.is_empty()
    }

    /// Tool definitions: native ones in registration order, then dynamic ones by name.
    pub fn tools(&self) -> impl Iterator<Item = &ToolDef> {
        self.tools.iter().map(|c| &c.def)
    }

    /// The tools built into the program.
    pub fn native_tools(&self) -> impl Iterator<Item = &ToolDef> {
        self.tools[..self.native].iter().map(|c| &c.def)
    }

    /// Looks a tool up.
    pub fn tool(&self, name: &str) -> Option<&ToolDef> {
        self.entry(name).map(|c| &c.def)
    }

    pub(crate) fn entry(&self, name: &str) -> Option<&Arc<RegisteredTool>> {
        if is_dynamic_name(name) {
            let dynamic = self.dynamic_entries();
            dynamic
                .binary_search_by(|e| (*e.def.name).cmp(name))
                .ok()
                .map(|i| &dynamic[i])
        } else {
            self.tools[..self.native]
                .iter()
                .find(|c| c.def.name == name)
        }
    }

    pub(crate) fn dynamic_entries(&self) -> &[Arc<RegisteredTool>] {
        &self.tools[self.native..]
    }

    /// An owned handle of `tool`, only when this snapshot holds exactly that definition (the same object, not an equal
    /// name). `None` after it was removed or changed: the fence for work that outlives the snapshot it started from.
    pub fn share(&self, tool: &ToolDef) -> Option<Arc<RegisteredTool>> {
        self.entry(&tool.name)
            .filter(|e| std::ptr::eq(&e.def, tool))
            .cloned()
    }

    /// Counts the publications that led to this snapshot.
    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// This snapshot with another set of dynamic tools, which must be sorted by name.
    pub(crate) fn with_dynamic(
        &self,
        dynamic: impl Iterator<Item = Arc<RegisteredTool>>,
        revision: u64,
    ) -> Self {
        let mut tools = self.tools[..self.native].to_vec();
        tools.extend(dynamic);
        Self {
            tools,
            native: self.native,
            revision,
            resources: Arc::clone(&self.resources),
            templates: Arc::clone(&self.templates),
            prompts: Arc::clone(&self.prompts),
        }
    }

    /// Validates arguments; returns a short message listing the first problems. Each names the place of the argument and
    /// never repeats its value.
    pub fn validate(&self, name: &str, args: &Value) -> Result<(), String> {
        let c = self.entry(name).ok_or_else(|| "unknown tool".to_owned())?;
        let errors: Vec<String> = c
            .validator
            .iter_errors(args)
            .take(3)
            .map(|e| explain(&e))
            .collect();
        if errors.is_empty() {
            return Ok(());
        }
        let mut message = errors.join("; ");
        if message.len() > MAX_REFUSAL_BYTES {
            message.truncate(message.floor_char_boundary(MAX_REFUSAL_BYTES));
            message.push('…');
        }
        Err(message)
    }

    /// Resource definitions.
    pub fn resources(&self) -> &[ResourceDef] {
        &self.resources
    }

    /// Whether any resources are registered.
    pub fn has_resources(&self) -> bool {
        !self.resources.is_empty() || !self.templates.is_empty()
    }

    /// Whether any tools are registered.
    pub fn has_tools(&self) -> bool {
        !self.tools.is_empty()
    }
}

/// Longest message about refused arguments; the names of unknown properties are the caller's own text.
const MAX_REFUSAL_BYTES: usize = 600;

/// The alternative of a `oneOf` that was meant: the only one whose tag and type fit.
fn meant<'a, 'e>(
    e: &ValidationError<'_>,
    context: &'a [Vec<ValidationError<'e>>],
) -> Option<&'a ValidationError<'e>> {
    let mut fitting = context.iter().filter(|branch| {
        branch.iter().all(|b| match b.kind() {
            ValidationErrorKind::Constant { .. } | ValidationErrorKind::Enum { .. } => false,
            ValidationErrorKind::Type { .. } => b.instance_path() != e.instance_path(),
            _ => true,
        })
    });
    match (fitting.next(), fitting.next()) {
        (Some(branch), None) => branch.first(),
        _ => None,
    }
}

/// What is wrong with one argument.
fn explain(e: &ValidationError<'_>) -> String {
    let at = e.instance_path();
    match e.kind() {
        ValidationErrorKind::MaxLength { limit } => {
            format!("{at} is longer than {limit} characters")
        }
        ValidationErrorKind::MaxItems { limit } => format!("{at} has more than {limit} items"),
        ValidationErrorKind::OneOfNotValid { context } if let Some(b) = meant(e, context) => {
            explain(b)
        }
        _ if at.is_empty() => e.masked().to_string(),
        _ => format!("{at}: {}", e.masked()),
    }
}
