//! Parsing and resolution of filesystem capability definitions. No file or network I/O.
//!
//! The caller reads the files and hands their contents to [`resolve`]; the result is a pure,
//! deterministic function of that input. See `docs/reference/capability-config.md`.

mod definitions;
mod json;
mod kinds;
mod lock;
mod names;
mod resolve;
mod secret;
mod spec;
mod template;

use serde::{Deserialize, Serialize};

pub use definitions::{DefaultProfile, Resolved, Settings};
pub use json::{canonical_json, sha256_digest};
pub use kinds::{
    Agent, AgentScope, Bundle, BundleFile, CustomTool, MAX_DEFINITION_BYTES, MAX_DIRECTORY_FILES,
    MAX_STEP_CONCURRENCY, MAX_STEPS, OnError, Plugin, Profile, Prompt, PromptArgument, Rule,
    Selectable, Step, Workflow,
};
pub use lock::{LockEntry, LockError, LockPackage, LockStatus, Lockfile};
pub use names::{exposed_tool_name, is_definition_name, is_server_id};
pub use resolve::{resolve, resolve_in};
pub use spec::{Auth, RunOn, ServerSpec, ToolCategory, ToolFilter, Transport};
pub use template::{MAX_RENDERED_BYTES, Template, TemplateError, render_arguments, render_prompt};

/// Version of `mcp.json`, `capabilities.json` and `capabilities.lock.json`.
pub const SCHEMA_VERSION: u32 = 1;
/// Upstream protocol revision a lockfile is pinned to.
pub const PROTOCOL: &str = "2026-07-28";
/// Largest definition or lock file, in bytes.
pub const MAX_FILE_BYTES: usize = 256 * 1024;
/// Deepest accepted nesting of JSON arrays and objects.
pub const MAX_JSON_DEPTH: usize = 32;
/// Most servers in one file, and in one resolution.
pub const MAX_SERVERS: usize = 256;
/// Most arguments of a stdio server.
pub const MAX_ARGS: usize = 64;
/// Longest single argument, command or URL, in bytes.
pub const MAX_ARG_BYTES: usize = 4096;
/// Most environment entries of a stdio server.
pub const MAX_ENV: usize = 64;
/// Longest per-call timeout a definition can ask for, in milliseconds.
pub const MAX_TIMEOUT_MS: u64 = 600_000;

/// Where a definition comes from. The order is the precedence: later variants win.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Scope {
    /// Compiled into CodeMCP.
    Builtin,
    /// `~/.cm` or `CODEMCP_CONFIG_DIR`.
    Global,
    /// Shared `.agents` directory of a workspace root.
    Project,
    /// Private `.cm` directory of a workspace root.
    ProjectLocal,
    /// Ephemeral overlay of the current session.
    Session,
}

/// One file of a source snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceFile {
    /// Scope the file belongs to.
    pub scope: Scope,
    /// Workspace root index, for project scopes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<u32>,
    /// `/`-separated path relative to the scope base, e.g. `.agents/mcp.json` or `mcp.json`.
    pub path: String,
    /// File text.
    pub content: String,
    /// `sha256:<hex>` as computed by the reader. Resolution hashes `content` itself.
    pub digest: String,
}

/// A definition file that exists and could not be sent, or a directory whose files are not all known.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Unread {
    /// Scope it belongs to.
    pub scope: Scope,
    /// Workspace root index, for project scopes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<u32>,
    /// As [`SourceFile::path`]: a definition file (`.cm/profiles/x.json`), a definition directory
    /// (`.cm/profiles`), or the configuration directory itself (`.cm`; empty for the global one).
    pub path: String,
}

/// Where a definition was found.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provenance {
    /// Scope of the file.
    pub scope: Scope,
    /// Workspace root of the file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<u32>,
    /// Path of the file, as in [`SourceFile::path`].
    pub path: String,
    /// JSON pointer to the definition.
    pub pointer: String,
    /// `sha256:<hex>` of the file content.
    pub digest: String,
}

/// How serious a [`Diagnostic`] is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Severity {
    /// A definition or file was rejected.
    Error,
    /// Accepted, but probably not what was meant.
    Warning,
    /// Explains the result.
    Info,
}

/// Machine-readable kind of a [`Diagnostic`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DiagnosticCode {
    /// The file exceeds [`MAX_FILE_BYTES`].
    FileTooLarge,
    /// JSON nesting exceeds [`MAX_JSON_DEPTH`].
    TooDeep,
    /// An object repeats a key.
    DuplicateKey,
    /// Not valid JSON.
    InvalidJson,
    /// Missing or unknown `schemaVersion`.
    UnsupportedSchemaVersion,
    /// A field that the schema does not define.
    UnknownField,
    /// A required field is absent.
    MissingField,
    /// A value of the wrong JSON type.
    InvalidType,
    /// A value outside its grammar or bounds.
    InvalidValue,
    /// A server id outside `^[a-z0-9][a-z0-9-]{0,31}$`.
    InvalidId,
    /// A server id that differs from a valid one only in letter case.
    CaseDuplicateId,
    /// Too many servers, arguments or other entries.
    TooManyEntries,
    /// A secret written in clear text.
    PlaintextSecret,
    /// A URL that is malformed or not allowed.
    InvalidUrl,
    /// `runOn` names a host that cannot run servers.
    UnsupportedRunOn,
    /// A `disabledServers` entry switched a server off.
    DisabledByTombstone,
    /// A `disabledServers` entry names no known server.
    UnknownTombstone,
    /// The snapshot holds the same file twice.
    DuplicateSource,
    /// A definition file in a place that is not read, or with a wrong root.
    MisplacedFile,
    /// A definition names something that does not exist.
    MissingReference,
    /// Workflow steps depend on each other.
    DependencyCycle,
    /// A bundle does not match its digest.
    DigestMismatch,
    /// A higher-scope file cannot be read, so the servers below it are blocked.
    UnreadableOverride,
}

/// A problem or note about the sources.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    /// How serious it is.
    pub severity: Severity,
    /// What kind it is.
    pub code: DiagnosticCode,
    /// Human-readable text. Never contains configured values.
    pub message: String,
    /// File it is about.
    pub path: String,
    /// JSON pointer within the file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pointer: Option<String>,
}

/// Outcome of resolving one server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ServerState {
    /// Usable, subject to trust and governance.
    Effective,
    /// Switched off by `enabled: false` or a tombstone.
    Disabled,
    /// Rejected; see the diagnostics.
    Invalid,
}

/// A server after scope precedence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedServer {
    /// Configured id.
    pub id: String,
    /// Unique server segment of exposed tool names.
    pub alias: String,
    /// Workspace root the definition belongs to; `None` for root-independent scopes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<u32>,
    /// Outcome.
    pub state: ServerState,
    /// Normalized definition; `None` when it could not be parsed.
    pub spec: Option<ServerSpec>,
    /// `sha256:<hex>` of the canonical JSON of `spec`; empty without a spec.
    pub digest: String,
    /// Winning definition.
    pub source: Provenance,
    /// Definitions it replaced, lowest precedence first.
    pub shadowed: Vec<Provenance>,
}

/// Result of [`resolve`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolution {
    /// Digest of the root count, every source file and every unread one.
    pub revision: String,
    /// Sorted by id, then root (root-independent first).
    pub servers: Vec<ResolvedServer>,
    /// In concatenation order: scope, `order`, name.
    pub rules: Vec<Resolved<Rule>>,
    /// Sorted by name, then root, like the lists below.
    pub prompts: Vec<Resolved<Prompt>>,
    /// Agent definitions.
    pub agents: Vec<Resolved<Agent>>,
    /// Custom tools, exposed as `custom__<name>`.
    pub tools: Vec<Resolved<CustomTool>>,
    /// Workflows, exposed as `workflow__<name>`.
    pub workflows: Vec<Resolved<Workflow>>,
    /// Profiles.
    pub profiles: Vec<Resolved<Profile>>,
    /// Bundles available for import.
    pub bundles: Vec<Resolved<Bundle>>,
    /// Plugin metadata. Never [`ServerState::Effective`]: nothing executes a plugin.
    pub plugins: Vec<Resolved<Plugin>>,
    /// Merged settings.
    pub settings: Settings,
    /// Sorted by path, pointer and code. Only the first ones are kept when there are very many.
    pub diagnostics: Vec<Diagnostic>,
    /// A `capabilities.json` was rejected, whether or not `diagnostics` still says so.
    pub settings_broken: bool,
}
