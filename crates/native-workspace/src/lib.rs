//! Native workspace module. Phase 1 scope: build info and envelope validation through the shared
//! protocol crate. Workspace core (context, memory, skills, agents) is added by later phases.
// `#[napi]` expands to FFI glue that needs `unsafe`; none of our own code does (denied workspace-wide).
#![allow(missing_docs, unsafe_code)]

use codemcp_protocol::{PROTOCOL_VERSION, ProtocolError, parse_envelope};
use napi::bindgen_prelude::*;
use napi_derive::napi;

/// Build information reported to the extension for version-sync enforcement.
#[napi(object)]
pub struct NativeInfo {
    pub version: String,
    pub protocol_version: u32,
    pub target: String,
}

fn to_napi(e: ProtocolError) -> Error {
    // The reason is a small JSON document so the TypeScript side can rebuild a typed error.
    Error::new(
        Status::InvalidArg,
        serde_json::to_string(&e)
            .unwrap_or_else(|_| "{\"code\":\"Internal\",\"message\":\"error\"}".into()),
    )
}

/// Returns build information.
#[napi]
pub fn native_info() -> NativeInfo {
    NativeInfo {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        protocol_version: PROTOCOL_VERSION,
        target: format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
    }
}

/// Validates a bridge frame with the shared Rust parser and returns it re-encoded canonically.
#[napi]
pub fn validate_envelope(raw: String) -> Result<String> {
    let env = parse_envelope(raw.as_bytes()).map_err(to_napi)?;
    env.encode().map_err(to_napi)
}

fn ast_err(e: &codemcp_ast::AstError) -> Error {
    use codemcp_ast::AstError as A;
    let code = match e {
        A::BadPattern(_) | A::TooLarge(_) | A::UnknownVariable(_) | A::ParseFailed => {
            "InvalidRequest"
        }
        // A downloaded grammar that is missing or invalid: the language exists but cannot be used yet.
        A::GrammarNotInstalled(_) | A::GrammarInvalid(..) => "UnsupportedCapability",
    };
    Error::new(
        Status::InvalidArg,
        serde_json::json!({"code": code, "message": e.to_string()}).to_string(),
    )
}

fn edit_err(e: &codemcp_edit::EditError) -> Error {
    use codemcp_edit::EditError as E;
    let (code, message) = match e {
        E::Mismatch {
            mismatches,
            context,
        } => {
            let stale: Vec<String> = mismatches
                .iter()
                .map(|m| format!("{} is now {}", m.given, m.current))
                .collect();
            let mut m = format!(
                "the text changed since the anchors were issued ({}); current lines:\n{context}",
                stale.join(", ")
            );
            if let Some((cut, _)) = m.char_indices().nth(2000) {
                m.truncate(cut);
            }
            ("Conflict", m)
        }
        other => ("InvalidRequest", other.to_string()),
    };
    Error::new(
        Status::InvalidArg,
        serde_json::json!({"code": code, "message": message}).to_string(),
    )
}

/// `LINE#HASH|text` rendering of lines `first..=last` (1-based).
#[napi]
pub fn edit_anchored_view(text: String, first: u32, last: u32) -> String {
    codemcp_edit::anchored_view(
        &text,
        usize::try_from(first).unwrap_or(usize::MAX),
        usize::try_from(last).unwrap_or(usize::MAX),
    )
}

/// `sha256:` revision of the exact text.
#[napi]
pub fn edit_revision(text: String) -> String {
    codemcp_edit::revision(&text)
}

/// Unified diff of two texts for `path`.
#[napi]
pub fn edit_diff(path: String, old: String, new: String) -> String {
    codemcp_edit::unified_diff(&path, &old, &new)
}

/// Validates anchored `edits_json` against `text` and returns the replacements (JSON), or refuses the whole request.
#[napi]
pub fn edit_apply_anchored(text: String, edits_json: String) -> Result<String> {
    let edits: Vec<codemcp_edit::Edit> = serde_json::from_str(&edits_json).map_err(|_| {
        Error::new(
            Status::InvalidArg,
            r#"{"code":"InvalidRequest","message":"edits are not a valid list of anchored edits"}"#,
        )
    })?;
    let applied = codemcp_edit::apply(&text, &edits).map_err(|e| edit_err(&e))?;
    serde_json::to_string(&applied).map_err(|_| Error::new(Status::GenericFailure, "encode"))
}

fn ast_limits(max_results: u32, max_snippet_chars: u32) -> codemcp_ast::Limits {
    codemcp_ast::Limits {
        max_results: usize::try_from(max_results).unwrap_or(usize::MAX),
        max_snippet_chars: usize::try_from(max_snippet_chars).unwrap_or(usize::MAX),
        ..codemcp_ast::Limits::default()
    }
}

/// Canonical language name for a name or alias, or null when it is not in the registry.
#[napi]
pub fn ast_resolve_language(alias: String) -> Option<String> {
    codemcp_ast::SupportLang::from_alias(&alias).map(|l| l.canonical_name().to_owned())
}

/// Language short name for a file path, or null when no grammar is bundled for it.
#[napi]
pub fn ast_language_for_path(path: String) -> Option<String> {
    codemcp_ast::SupportLang::from_path(std::path::Path::new(&path))
        .map(|l| l.canonical_name().to_owned())
}

fn grammar_err(code: &str, message: &str) -> Error {
    Error::new(
        Status::InvalidArg,
        serde_json::json!({"code": code, "message": message}).to_string(),
    )
}

fn vcs_err(e: &codemcp_vcs::VcsError) -> Error {
    Error::new(
        Status::InvalidArg,
        serde_json::json!({"code": "InvalidRequest", "message": e.to_string()}).to_string(),
    )
}

fn iso_err(m: String) -> Error {
    Error::new(
        Status::InvalidArg,
        serde_json::json!({"code": "InvalidRequest", "message": m}).to_string(),
    )
}

/// Creates an isolated Git working copy of `root` for `id` under `scratch` (JSON: path, baseSha, baselineTree, notes).
#[napi]
pub fn isolation_create(root: String, scratch: String, id: String) -> Result<String> {
    let c = codemcp_agents::isolation::create(
        std::path::Path::new(&root),
        std::path::Path::new(&scratch),
        &id,
    )
    .map_err(iso_err)?;
    Ok(serde_json::json!({"path": c.path.to_string_lossy(), "baseSha": c.base_sha, "baselineTree": c.baseline_tree, "notes": c.notes}).to_string())
}

/// Restores an isolated copy to its baseline tree.
#[napi]
pub fn isolation_reset(path: String, scratch: String, baseline_tree: String) -> Result<()> {
    codemcp_agents::isolation::reset(
        std::path::Path::new(&path),
        std::path::Path::new(&scratch),
        &baseline_tree,
    )
    .map_err(iso_err)
}

/// Applies a unified diff to an isolated copy; returns the touched paths (JSON list).
#[napi]
pub fn isolation_apply(path: String, scratch: String, patch: String) -> Result<String> {
    let paths = codemcp_agents::isolation::apply_patch(
        std::path::Path::new(&path),
        std::path::Path::new(&scratch),
        patch.as_bytes(),
    )
    .map_err(iso_err)?;
    serde_json::to_string(&paths).map_err(|_| Error::new(Status::GenericFailure, "encode"))
}

/// Removes an isolated copy of `root`.
#[napi]
pub fn isolation_remove(root: String, path: String, scratch: String) -> Result<()> {
    codemcp_agents::isolation::remove(
        std::path::Path::new(&root),
        std::path::Path::new(&path),
        std::path::Path::new(&scratch),
    )
    .map_err(iso_err)
}

/// Reads `git diff` output into files and hunks with stable ids (JSON).
#[napi]
pub fn vcs_parse_diff(text: String) -> Result<String> {
    let files = codemcp_vcs::parse_diff(&text).map_err(|e| vcs_err(&e))?;
    serde_json::to_string(&files).map_err(|_| Error::new(Status::GenericFailure, "encode"))
}

/// A patch of one file of `diff_text` with only the hunks in `ids_json` (a JSON list of hunk ids).
#[napi]
pub fn vcs_select_patch(diff_text: String, path: String, ids_json: String) -> Result<String> {
    let ids: Vec<String> = serde_json::from_str(&ids_json).map_err(|_| {
        vcs_err(&codemcp_vcs::VcsError::Malformed(
            "hunk ids are not a JSON list of strings",
        ))
    })?;
    let files = codemcp_vcs::parse_diff(&diff_text).map_err(|e| vcs_err(&e))?;
    let file = files
        .iter()
        .find(|f| f.path == path)
        .ok_or_else(|| vcs_err(&codemcp_vcs::VcsError::NoHunks(path.clone())))?;
    codemcp_vcs::select_patch(file, &ids).map_err(|e| vcs_err(&e))
}

/// Checks a commit message against the changed paths (JSON list of violations; empty when acceptable).
#[napi]
pub fn vcs_validate_message(message: String, changed_json: String) -> Result<String> {
    let changed: Vec<String> = serde_json::from_str(&changed_json).map_err(|_| {
        vcs_err(&codemcp_vcs::VcsError::Malformed(
            "changed paths are not a JSON list of strings",
        ))
    })?;
    serde_json::to_string(&codemcp_vcs::validate_message(&message, &changed))
        .map_err(|_| Error::new(Status::GenericFailure, "encode"))
}

/// Orders commit groups by their dependencies (JSON: `{"order": [...]}` or `{"violation": {...}}`).
#[napi]
pub fn vcs_order_groups(deps_json: String) -> Result<String> {
    let deps: Vec<Vec<usize>> = serde_json::from_str(&deps_json).map_err(|_| {
        vcs_err(&codemcp_vcs::VcsError::Malformed(
            "dependencies are not a JSON list of lists",
        ))
    })?;
    Ok(match codemcp_vcs::order_groups(&deps) {
        Ok(order) => serde_json::json!({"order": order}),
        Err(v) => serde_json::json!({"violation": v}),
    }
    .to_string())
}

/// Why a path may never be committed by CodeMCP, or null.
#[napi]
pub fn vcs_forbidden_path(path: String) -> Option<String> {
    codemcp_vcs::forbidden_path(&path).map(str::to_owned)
}

/// Sets the directory WebAssembly grammars are read from and installed into.
#[napi]
pub fn ast_set_grammar_dir(dir: String) {
    codemcp_ast::set_grammar_dir(std::path::PathBuf::from(dir));
}

/// Every language with its grammar state (JSON): `linked`, `installed`, `notInstalled` or `invalid`, and the pinned
/// asset for downloaded grammars.
#[napi]
pub fn ast_grammar_status() -> Result<String> {
    let body = serde_json::json!({
        "release": codemcp_ast::language::wasm_grammars::RELEASE,
        "grammars": codemcp_ast::install::statuses(),
    });
    Ok(body.to_string())
}

/// Installs a downloaded grammar: `compressed` is the release asset (`<file>.zst`); it is decompressed with a size bound,
/// checked against the pinned size and SHA-256, and only then made visible.
#[napi]
pub fn ast_grammar_install(language: String, compressed: Buffer) -> Result<String> {
    let lang = codemcp_ast::SupportLang::from_alias(&language)
        .ok_or_else(|| grammar_err("InvalidRequest", "no such language"))?;
    codemcp_ast::install::install(lang, &compressed)
        .map_err(|e| grammar_err("InvalidRequest", &e.to_string()))?;
    Ok(serde_json::json!(codemcp_ast::install::status(lang)).to_string())
}

/// Structural search of `source` (JSON result).
#[napi]
pub fn ast_search(
    language: String,
    source: String,
    pattern: String,
    max_results: u32,
    max_snippet_chars: u32,
) -> Result<String> {
    let lang = codemcp_ast::SupportLang::from_alias(&language).ok_or_else(|| {
        Error::new(
            Status::InvalidArg,
            r#"{"code":"UnsupportedCapability","message":"no grammar for this language"}"#,
        )
    })?;
    let r = codemcp_ast::search(
        lang,
        &source,
        &pattern,
        &ast_limits(max_results, max_snippet_chars),
    )
    .map_err(|e| ast_err(&e))?;
    serde_json::to_string(&r).map_err(|_| Error::new(Status::GenericFailure, "encode"))
}

/// Structural rewrite of `source`: the edits and the rewritten text (JSON). Nothing is written.
#[napi]
pub fn ast_rewrite(
    language: String,
    source: String,
    pattern: String,
    replacement: String,
    max_results: u32,
) -> Result<String> {
    let lang = codemcp_ast::SupportLang::from_alias(&language).ok_or_else(|| {
        Error::new(
            Status::InvalidArg,
            r#"{"code":"UnsupportedCapability","message":"no grammar for this language"}"#,
        )
    })?;
    let r = codemcp_ast::rewrite(
        lang,
        &source,
        &pattern,
        &replacement,
        &ast_limits(max_results, 300),
    )
    .map_err(|e| ast_err(&e))?;
    serde_json::to_string(&r).map_err(|_| Error::new(Status::GenericFailure, "encode"))
}

/// Declaration outline of `source` (JSON result).
#[napi]
pub fn ast_outline(language: String, source: String, max_results: u32) -> Result<String> {
    let lang = codemcp_ast::SupportLang::from_alias(&language).ok_or_else(|| {
        Error::new(
            Status::InvalidArg,
            r#"{"code":"UnsupportedCapability","message":"no grammar for this language"}"#,
        )
    })?;
    let r = codemcp_ast::outline(lang, &source, &ast_limits(max_results, 300))
        .map_err(|e| ast_err(&e))?;
    serde_json::to_string(&r).map_err(|_| Error::new(Status::GenericFailure, "encode"))
}

/// Private per-workspace memory database. One handle per workspace; calls are JSON in, JSON out so the TypeScript side
/// stays a thin adapter and the rules (provenance, secrets, limits, search) live only in Rust.
#[napi]
pub struct MemoryStore {
    inner: std::sync::Mutex<Option<codemcp_memory::Store>>,
}

fn mem_err(e: &codemcp_memory::MemError) -> Error {
    Error::new(
        Status::InvalidArg,
        serde_json::json!({"code": e.code(), "message": e.to_string()}).to_string(),
    )
}

#[napi]
impl MemoryStore {
    /// Closes the database and releases its files (needed on Windows before the files can be removed or updated).
    #[napi]
    pub fn close(&self) {
        if let Ok(mut g) = self.inner.lock() {
            *g = None;
        }
    }

    /// Opens (creating and migrating) the database for `identity`.
    #[napi(constructor)]
    pub fn new(path: String, identity: String) -> Result<Self> {
        let store = codemcp_memory::Store::open(std::path::Path::new(&path), &identity)
            .map_err(|e| mem_err(&e))?;
        Ok(Self {
            inner: std::sync::Mutex::new(Some(store)),
        })
    }

    /// Runs one memory method.
    #[napi]
    pub fn call(&self, method: String, args_json: String, principal: String) -> Result<String> {
        let args: serde_json::Value = serde_json::from_str(&args_json).map_err(|_| {
            mem_err(&codemcp_memory::MemError::Invalid(
                "arguments are not valid JSON".into(),
            ))
        })?;
        let guard = self
            .inner
            .lock()
            .map_err(|_| mem_err(&codemcp_memory::MemError::Storage))?;
        let store = guard
            .as_ref()
            .ok_or_else(|| mem_err(&codemcp_memory::MemError::Storage))?;
        codemcp_memory::dispatch(store, &method, &args, &principal)
            .map(|v| v.to_string())
            .map_err(|e| mem_err(&e))
    }
}

/// A compiled regular expression that matches in time linear in the input (no backtracking): user-supplied patterns
/// from MCP clients can never freeze the extension host the way a JavaScript RegExp can.
#[napi]
pub struct RegexSearch {
    re: regex::Regex,
}

#[napi]
impl RegexSearch {
    /// Compiles `pattern`; invalid or excessively large patterns are refused.
    #[napi(constructor)]
    pub fn new(pattern: String, case_insensitive: bool) -> Result<Self> {
        let re = regex::RegexBuilder::new(&pattern)
            .case_insensitive(case_insensitive)
            .size_limit(1 << 20)
            .dfa_size_limit(4 << 20)
            .nest_limit(50)
            .build()
            .map_err(|_| Error::new(Status::InvalidArg, "invalid regular expression"))?;
        Ok(Self { re })
    }

    /// First match of every line of `text` as JSON `[{line, column, text}]` (at most `max`).
    #[napi]
    pub fn scan(&self, text: String, max: u32) -> String {
        let mut out = Vec::new();
        for (i, line) in text.split('\n').enumerate() {
            if out.len() >= max as usize {
                break;
            }
            let line = line.strip_suffix('\r').unwrap_or(line);
            if let Some(m) = self.re.find(line) {
                out.push(serde_json::json!({
                    "line": i + 1,
                    "column": line[..m.start()].chars().count() + 1,
                    "text": line.chars().take(300).collect::<String>(),
                }));
            }
        }
        serde_json::Value::Array(out).to_string()
    }
}

/// Agent engine of one workspace: owns a small runtime that runs agent programs in the background. Calls are JSON in,
/// JSON out and never block on an agent (long waits are polled by the caller).
#[napi]
pub struct AgentEngine {
    engine: std::sync::Mutex<Option<codemcp_agents::Engine>>,
    runtime: std::sync::Mutex<Option<tokio::runtime::Runtime>>,
}

fn agent_err(e: &codemcp_agents::AgentError) -> Error {
    Error::new(
        Status::InvalidArg,
        serde_json::json!({"code": e.code(), "message": e.to_string()}).to_string(),
    )
}

#[napi]
impl AgentEngine {
    /// Opens the engine. `codex_path` overrides the `codex` program (absolute path).
    #[napi(constructor)]
    pub fn new(
        path: String,
        identity: String,
        scratch: String,
        codex_path: Option<String>,
    ) -> Result<Self> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let backend = codemcp_agents::CodexBackend::new(codex_path.map(std::path::PathBuf::from));
        let cfg = codemcp_agents::Config::new(
            vec![std::sync::Arc::new(backend)],
            std::path::PathBuf::from(scratch),
        );
        let engine = codemcp_agents::Engine::open(
            std::path::Path::new(&path),
            &identity,
            cfg,
            runtime.handle().clone(),
        )
        .map_err(|e| agent_err(&e))?;
        Ok(Self {
            engine: std::sync::Mutex::new(Some(engine)),
            runtime: std::sync::Mutex::new(Some(runtime)),
        })
    }

    fn with<T>(&self, f: impl FnOnce(&codemcp_agents::Engine) -> T) -> Result<T> {
        let g = self
            .engine
            .lock()
            .map_err(|_| Error::from_reason("engine poisoned"))?;
        g.as_ref()
            .map(f)
            .ok_or_else(|| Error::from_reason("engine closed"))
    }

    /// Runs one engine method.
    #[napi]
    pub fn call(&self, method: String, args_json: String, principal: String) -> Result<String> {
        let args: serde_json::Value = serde_json::from_str(&args_json).map_err(|_| {
            agent_err(&codemcp_agents::AgentError::Invalid(
                "arguments are not valid JSON".into(),
            ))
        })?;
        self.with(|e| codemcp_agents::dispatch(e, &method, &args, &principal))?
            .map(|v| v.to_string())
            .map_err(|e| agent_err(&e))
    }

    /// Binds the engine to the active generation and workspace roots (file system paths); agents of any other
    /// generation are interrupted.
    #[napi]
    pub fn bind(&self, generation: i64, roots_json: String) -> Result<()> {
        let roots: Vec<String> = serde_json::from_str(&roots_json)
            .map_err(|_| Error::from_reason("roots must be a JSON list"))?;
        self.with(|e| {
            e.bind(
                generation,
                roots.into_iter().map(std::path::PathBuf::from).collect(),
            )
        })
    }

    /// The workspace was deactivated: stop everything.
    #[napi]
    pub fn fence_all(&self) -> Result<()> {
        self.with(codemcp_agents::Engine::fence_all)
    }

    /// Whether the agent program is installed and answers.
    #[napi]
    pub fn readiness(&self) -> Result<String> {
        let rt = self
            .runtime
            .lock()
            .map_err(|_| Error::from_reason("runtime poisoned"))?;
        let rt = rt
            .as_ref()
            .ok_or_else(|| Error::from_reason("engine closed"))?;
        let g = self
            .engine
            .lock()
            .map_err(|_| Error::from_reason("engine poisoned"))?;
        let e = g
            .as_ref()
            .ok_or_else(|| Error::from_reason("engine closed"))?;
        Ok(rt.block_on(e.readiness()).to_string())
    }

    /// Stops all agents and releases the database and the runtime.
    #[napi]
    pub fn close(&self) {
        if let Ok(mut g) = self.engine.lock()
            && let Some(e) = g.take()
        {
            e.shutdown();
        }
        if let Ok(mut r) = self.runtime.lock()
            && let Some(rt) = r.take()
        {
            rt.shutdown_timeout(std::time::Duration::from_secs(5));
        }
    }
}

/// Async proof that work runs off the extension host's JavaScript thread.
#[napi]
pub async fn echo_async(value: String) -> Result<String> {
    tokio::time::sleep(std::time::Duration::from_millis(1)).await;
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn info_matches_protocol_constants() {
        let i = native_info();
        assert_eq!(i.protocol_version, PROTOCOL_VERSION);
        assert!(!i.version.is_empty());
    }
}
