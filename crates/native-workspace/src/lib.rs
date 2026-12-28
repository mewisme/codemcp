//! Native workspace module: the NAPI surface used by the workspace side of the extension (envelope validation through the
//! shared protocol crate, edit, AST, Git, isolated copies, memory and work plans).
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
        A::BadPattern(_)
        | A::TooLarge(_)
        | A::UnknownVariable(_)
        | A::WrongVariableForm { .. }
        | A::ParseFailed => "InvalidRequest",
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

fn iso_err(e: &codemcp_isolation::Error) -> Error {
    use codemcp_isolation::Error as E;
    let code = match e {
        E::Refused(_) => "InvalidRequest",
        E::Cancelled => "Cancelled",
        E::TimedOut => "DeadlineExceeded",
    };
    Error::new(
        Status::InvalidArg,
        serde_json::json!({"code": code, "message": e.to_string()}).to_string(),
    )
}

/// One step on an isolated Git working copy. Git runs on a worker thread, never on the calling one, and is stopped when the
/// time is up or `cancel` is called.
#[napi]
pub struct IsolationJob {
    limits: codemcp_isolation::Limits,
}

impl IsolationJob {
    async fn run<T: Send + 'static>(
        &self,
        step: impl FnOnce(
            &codemcp_isolation::Limits,
        ) -> std::result::Result<T, codemcp_isolation::Error>
        + Send
        + 'static,
    ) -> Result<T> {
        let limits = self.limits.clone();
        tokio::task::spawn_blocking(move || step(&limits))
            .await
            .map_err(|_| Error::new(Status::GenericFailure, "isolation"))?
            .map_err(|e| iso_err(&e))
    }
}

#[napi]
impl IsolationJob {
    /// The time starts now.
    #[napi(constructor)]
    pub fn new(timeout_ms: u32) -> Self {
        Self {
            limits: codemcp_isolation::Limits::new(std::time::Duration::from_millis(
                timeout_ms.into(),
            )),
        }
    }

    /// Stops the running step, and every later one.
    #[napi]
    pub fn cancel(&self) {
        self.limits.cancel();
    }

    /// Creates a copy of `root` for `id` under `scratch` (JSON: path, baseSha, baselineTree, notes).
    #[napi]
    pub async fn create(&self, root: String, scratch: String, id: String) -> Result<String> {
        self.run(move |l| {
            codemcp_isolation::create(root.as_ref(), scratch.as_ref(), &id, l).map(|c| {
                serde_json::json!({"path": c.path.to_string_lossy(), "baseSha": c.base_sha, "baselineTree": c.baseline_tree, "notes": c.notes}).to_string()
            })
        })
        .await
    }

    /// Restores a copy to its baseline tree.
    #[napi]
    pub async fn reset(&self, path: String, scratch: String, baseline_tree: String) -> Result<()> {
        self.run(move |l| {
            codemcp_isolation::reset(path.as_ref(), scratch.as_ref(), &baseline_tree, l)
        })
        .await
    }

    /// Applies a unified diff to a copy; returns the touched paths (JSON list).
    #[napi]
    pub async fn apply(&self, path: String, scratch: String, patch: String) -> Result<String> {
        self.run(move |l| {
            codemcp_isolation::apply_patch(path.as_ref(), scratch.as_ref(), patch.as_bytes(), l)
                .map(|paths| serde_json::json!(paths).to_string())
        })
        .await
    }

    /// Removes a copy of `root`.
    #[napi]
    pub async fn remove(&self, root: String, path: String, scratch: String) -> Result<()> {
        self.run(move |l| {
            codemcp_isolation::remove(root.as_ref(), path.as_ref(), scratch.as_ref(), l)
        })
        .await
    }
}

/// Reads `git diff` output into files and hunks with ids (JSON); `start` and `end` of a file are its byte range in `diff`.
#[napi]
pub fn vcs_parse_diff(diff: Buffer) -> Result<String> {
    let files = codemcp_vcs::parse_diff(&diff).map_err(|e| vcs_err(&e))?;
    serde_json::to_string(&files).map_err(|_| Error::new(Status::GenericFailure, "encode"))
}

/// The content of one file of `diff` with only the hunks in `ids_json` (a JSON list of hunk ids) applied to `base`.
#[napi]
pub fn vcs_apply_hunks(
    diff: Buffer,
    path: String,
    ids_json: String,
    base: Buffer,
) -> Result<Buffer> {
    let ids: Vec<String> = serde_json::from_str(&ids_json).map_err(|_| {
        vcs_err(&codemcp_vcs::VcsError::Malformed(
            "hunk ids are not a JSON list of strings",
        ))
    })?;
    let files = codemcp_vcs::parse_diff(&diff).map_err(|e| vcs_err(&e))?;
    let file = files
        .iter()
        .find(|f| f.path == path)
        .ok_or_else(|| vcs_err(&codemcp_vcs::VcsError::NoHunks(path.clone())))?;
    codemcp_vcs::apply_hunks(file, &ids, &base)
        .map(Buffer::from)
        .map_err(|e| vcs_err(&e))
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

/// Bounded cache of parsed documents for one workspace activation (see `codemcp_ast::cache`). Results are identical to the
/// uncached functions; only repeated parses of the same text are saved. Dropped with the activation.
#[napi]
pub struct AstCache {
    inner: codemcp_ast::ParseCache,
    seq: std::sync::atomic::AtomicU64,
}

fn ast_lang(language: &str) -> Result<codemcp_ast::SupportLang> {
    codemcp_ast::SupportLang::from_alias(language).ok_or_else(|| {
        Error::new(
            Status::InvalidArg,
            r#"{"code":"UnsupportedCapability","message":"no grammar for this language"}"#,
        )
    })
}

#[napi]
impl AstCache {
    /// A cache holding at most `max_entries` parses and about `max_bytes` of estimated memory.
    #[napi(constructor)]
    pub fn new(max_entries: u32, max_bytes: u32) -> Self {
        Self {
            inner: codemcp_ast::ParseCache::new(codemcp_ast::CacheLimits {
                max_entries: usize::try_from(max_entries).unwrap_or(64).max(1),
                max_bytes: usize::try_from(max_bytes).unwrap_or(64 << 20).max(1 << 20),
            }),
            seq: std::sync::atomic::AtomicU64::new(0),
        }
    }

    /// Orders requests for one path: a request that arrives later is newer.
    fn version(&self) -> u64 {
        self.seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
    }

    /// Structural search of `source` (JSON result); `path` only chooses a base for an incremental reparse.
    #[napi]
    pub fn search(
        &self,
        language: String,
        source: String,
        pattern: String,
        max_results: u32,
        max_snippet_chars: u32,
        path: Option<String>,
    ) -> Result<String> {
        let lang = ast_lang(&language)?;
        let hint = path.as_deref().map(|p| codemcp_ast::PathHint {
            path: p,
            version: self.version(),
        });
        let r = self
            .inner
            .search(
                lang,
                &source,
                &pattern,
                &ast_limits(max_results, max_snippet_chars),
                hint,
            )
            .map_err(|e| ast_err(&e))?;
        serde_json::to_string(&r).map_err(|_| Error::new(Status::GenericFailure, "encode"))
    }

    /// Declaration outline of `source` (JSON result).
    #[napi]
    pub fn outline(
        &self,
        language: String,
        source: String,
        max_results: u32,
        path: Option<String>,
    ) -> Result<String> {
        let lang = ast_lang(&language)?;
        let hint = path.as_deref().map(|p| codemcp_ast::PathHint {
            path: p,
            version: self.version(),
        });
        let r = self
            .inner
            .outline(lang, &source, &ast_limits(max_results, 300), hint)
            .map_err(|e| ast_err(&e))?;
        serde_json::to_string(&r).map_err(|_| Error::new(Status::GenericFailure, "encode"))
    }

    /// Structural rewrite of `source`: the edits and the rewritten text (JSON). Nothing is written.
    #[napi]
    pub fn rewrite(
        &self,
        language: String,
        source: String,
        pattern: String,
        replacement: String,
        max_results: u32,
        path: Option<String>,
    ) -> Result<String> {
        let lang = ast_lang(&language)?;
        let hint = path.as_deref().map(|p| codemcp_ast::PathHint {
            path: p,
            version: self.version(),
        });
        let r = self
            .inner
            .rewrite(
                lang,
                &source,
                &pattern,
                &replacement,
                &ast_limits(max_results, 300),
                hint,
            )
            .map_err(|e| ast_err(&e))?;
        serde_json::to_string(&r).map_err(|_| Error::new(Status::GenericFailure, "encode"))
    }

    /// Counters (hits, misses, parses, evictions, entries, estimated bytes) as JSON; never source text.
    #[napi]
    pub fn stats(&self) -> String {
        serde_json::to_string(&self.inner.stats()).unwrap_or_default()
    }

    /// Drops every cached parse.
    #[napi]
    pub fn reset(&self) {
        self.inner.reset();
    }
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

/// Private per-workspace work-plan database. Same shape as [`MemoryStore`]: JSON in, JSON out; every rule lives in Rust.
#[napi]
pub struct PlanStore {
    inner: std::sync::Mutex<Option<codemcp_plans::Store>>,
}

fn plan_err(e: &codemcp_plans::PlanError) -> Error {
    Error::new(
        Status::InvalidArg,
        serde_json::json!({"code": e.code(), "message": e.to_string()}).to_string(),
    )
}

#[napi]
impl PlanStore {
    /// Closes the database and releases its files.
    #[napi]
    pub fn close(&self) {
        if let Ok(mut g) = self.inner.lock() {
            *g = None;
        }
    }

    /// Opens (creating and migrating) the database for `identity`.
    #[napi(constructor)]
    pub fn new(path: String, identity: String) -> Result<Self> {
        let store = codemcp_plans::Store::open(std::path::Path::new(&path), &identity)
            .map_err(|e| plan_err(&e))?;
        Ok(Self {
            inner: std::sync::Mutex::new(Some(store)),
        })
    }

    /// Runs one plan method.
    #[napi]
    pub fn call(&self, method: String, args_json: String, principal: String) -> Result<String> {
        let args: serde_json::Value = serde_json::from_str(&args_json).map_err(|_| {
            plan_err(&codemcp_plans::PlanError::Invalid(
                "arguments are not valid JSON".into(),
            ))
        })?;
        let guard = self
            .inner
            .lock()
            .map_err(|_| plan_err(&codemcp_plans::PlanError::Storage))?;
        let store = guard
            .as_ref()
            .ok_or_else(|| plan_err(&codemcp_plans::PlanError::Storage))?;
        codemcp_plans::dispatch(store, &method, &args, &principal)
            .map(|v| v.to_string())
            .map_err(|e| plan_err(&e))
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

/// What the output minimizer made of one command's captured output.
#[napi(object)]
pub struct MinimizedOutput {
    /// The output to show; equal to the input when nothing was condensed.
    pub text: String,
    /// Whether a filter rewrote the output.
    pub changed: bool,
    /// Label of the filter, or the reason the output was passed through.
    pub filter: String,
}

/// The one resolved minimizer configuration (all built-in filters on, no settings file).
static MINIMIZER_CONFIG: std::sync::LazyLock<codemcp_shell_engine::minimizer::MinimizerConfig> =
    std::sync::LazyLock::new(|| {
        codemcp_shell_engine::minimizer::MinimizerConfig::from_options(
            &codemcp_shell_engine::minimizer::MinimizerOptions {
                enabled: Some(true),
                ..Default::default()
            },
        )
    });

/// Condenses the finished output of `command` with the engine's whole-buffer minimizer. It reads text only: it never
/// runs anything, so it serves every shell. Pipes, chains and commands without a filter come back unchanged.
#[napi]
pub fn minimize_output(command: String, text: String, exit_code: i32) -> MinimizedOutput {
    let r = codemcp_shell_engine::minimizer::apply(&command, &text, exit_code, &MINIMIZER_CONFIG);
    if r.changed {
        MinimizedOutput {
            text: r.text,
            changed: true,
            filter: r.filter.to_owned(),
        }
    } else {
        MinimizedOutput {
            text,
            changed: false,
            filter: r.filter.to_owned(),
        }
    }
}

/// Verdict of one path check.
#[napi(object)]
pub struct PathVerdict {
    /// Whether the operation is permitted.
    pub allow: bool,
    /// Coarse refusal class (`invalidPath`, `denied`, `notAllowed`); never the policy text.
    pub reason: Option<String>,
}

fn policy_err(code: &str, message: &str) -> Error {
    Error::new(
        Status::InvalidArg,
        serde_json::json!({"code": code, "message": message}).to_string(),
    )
}

fn parse_op(op: &str) -> Result<codemcp_path_policy::Op> {
    match op {
        "read" => Ok(codemcp_path_policy::Op::Read),
        "write" => Ok(codemcp_path_policy::Op::Write),
        "list" => Ok(codemcp_path_policy::Op::List),
        _ => Err(policy_err("InvalidRequest", "unknown path operation")),
    }
}

/// A compiled path policy (the layers of an execution envelope). Paths are workspace-relative POSIX paths (`.` is the
/// workspace root); the caller resolves symlinks first.
#[napi]
pub struct PathPolicy {
    inner: codemcp_path_policy::Compiled,
}

#[napi]
impl PathPolicy {
    /// Compiles `layers_json` (a JSON array of policy layers, the envelope's `pathPolicy.layers`).
    #[napi(constructor)]
    pub fn new(layers_json: String, case_insensitive: bool, windows_paths: bool) -> Result<Self> {
        let layers: Vec<codemcp_path_policy::PolicySpec> = serde_json::from_str(&layers_json)
            .map_err(|_| policy_err("InvalidRequest", "path policy layers are not valid"))?;
        let options = codemcp_path_policy::Options {
            case_insensitive,
            windows_paths,
        };
        let inner = codemcp_path_policy::Compiled::layered(layers, &options)
            .map_err(|_| policy_err("InvalidRequest", "path policy cannot be compiled"))?;
        Ok(Self { inner })
    }

    /// Checks `op` (`read`, `write` or `list`) on the workspace-relative path `rel`.
    #[napi]
    pub fn check(&self, op: String, rel: String) -> Result<PathVerdict> {
        use codemcp_path_policy::{Reason, Verdict};
        Ok(match self.inner.check(parse_op(&op)?, &rel) {
            Verdict::Allow => PathVerdict {
                allow: true,
                reason: None,
            },
            Verdict::Deny(r) => PathVerdict {
                allow: false,
                reason: Some(
                    match r {
                        Reason::InvalidPath(_) => "invalidPath",
                        Reason::Denied(_) => "denied",
                        Reason::NotAllowed { .. } => "notAllowed",
                    }
                    .to_owned(),
                ),
            },
        })
    }

    /// True when something below the directory `rel_dir` could be allowed for `op`.
    #[napi]
    pub fn may_descend(&self, op: String, rel_dir: String) -> Result<bool> {
        Ok(self.inner.may_descend(parse_op(&op)?, &rel_dir))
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

    fn policy(case_insensitive: bool) -> PathPolicy {
        let layers = r#"[{"read":["src/**/*.ts"],"write":["src/**/*.ts"],"deny":[".env"]}]"#;
        PathPolicy::new(layers.into(), case_insensitive, false).expect("compiles")
    }

    #[test]
    fn path_policy_reasons_never_carry_the_pattern() {
        let p = policy(false);
        assert!(
            p.check("write".into(), "src/a.ts".into())
                .expect("op")
                .allow
        );
        let denied = p.check("read".into(), ".env".into()).expect("op");
        assert!(!denied.allow);
        assert_eq!(denied.reason.as_deref(), Some("denied"));
        let outside = p.check("write".into(), "docs/a.md".into()).expect("op");
        assert_eq!(outside.reason.as_deref(), Some("notAllowed"));
        let bad = p.check("read".into(), "../x".into()).expect("op");
        assert_eq!(bad.reason.as_deref(), Some("invalidPath"));
    }

    #[test]
    fn path_policy_prunes_directories_and_folds_case_on_request() {
        let p = policy(true);
        assert!(p.may_descend("list".into(), "src/deep".into()).expect("op"));
        assert!(!p.may_descend("list".into(), "docs".into()).expect("op"));
        assert!(p.check("read".into(), "SRC/A.TS".into()).expect("op").allow);
        assert!(
            !policy(false)
                .check("read".into(), "SRC/A.TS".into())
                .expect("op")
                .allow
        );
    }

    #[test]
    fn path_policy_refuses_unknown_operations_and_bad_layers() {
        assert!(
            policy(false)
                .check("delete".into(), "src/a.ts".into())
                .is_err()
        );
        assert!(PathPolicy::new("{}".into(), false, false).is_err());
        assert!(PathPolicy::new(r#"[{"read":["a/../b"]}]"#.into(), false, false).is_err());
    }

    #[test]
    fn minimizer_condenses_one_command_and_keeps_pipes_whole() {
        let progress: String = (0..80)
            .map(|i| format!("   Compiling crate-{i} v0.1.{i} (/work/crate-{i})\n"))
            .collect::<String>()
            + "    Finished `dev` profile [unoptimized] target(s) in 3.21s\n";
        let r = minimize_output("cargo build".into(), progress.clone(), 0);
        assert!(r.changed);
        assert!(r.text.len() < progress.len() / 4);
        let piped = minimize_output("cargo build | tee log".into(), progress.clone(), 0);
        assert!(!piped.changed);
        assert_eq!(piped.text, progress);
    }
}
