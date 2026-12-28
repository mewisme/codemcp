//! `capabilities.lock.json`: pinned definition identities. It records, it does not grant trust.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::json;
use crate::names::{is_definition_name, is_server_id};
use crate::secret::secret_value;
use crate::{
    DiagnosticCode, MAX_FILE_BYTES, MAX_SERVERS, PROTOCOL, ResolvedServer, SCHEMA_VERSION, Scope,
    ServerSpec, Transport,
};

const MAX_TOOLS: usize = 512;
const MAX_BUNDLE_FILES: usize = 512;

/// A lockfile that cannot be read or written.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("lockfile: {message}")]
pub struct LockError {
    /// Kind of problem.
    pub code: DiagnosticCode,
    /// JSON pointer, when known.
    pub pointer: Option<String>,
    /// Text without any file values.
    pub message: String,
}

// Fields are declared in alphabetical order so that the serialized keys are sorted.

/// Contents of a lockfile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lockfile {
    /// Entries by `mcpServer:<id>` or `bundle:<name>`.
    pub entries: BTreeMap<String, LockEntry>,
    /// Upstream protocol revision, [`PROTOCOL`].
    pub protocol: String,
    /// [`SCHEMA_VERSION`].
    pub schema_version: u32,
}

/// One pinned server, or the files an installed bundle wrote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockEntry {
    /// [`ResolvedServer::digest`] at lock time; empty, and left out, for a bundle.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub definition_digest: String,
    /// Bundles only: `sha256:<hex>` of each installed file's bytes, by path relative to the
    /// configuration directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<BTreeMap<String, String>>,
    /// Resolved package, for servers launched from a registry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<LockPackage>,
    /// Scope of what is locked: global, project or projectLocal.
    pub source: Scope,
    /// Descriptor digests by original tool name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<BTreeMap<String, String>>,
}

/// An exact published package.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockPackage {
    /// Subresource integrity, e.g. `sha512-<base64>`. Informational: nothing is downloaded to
    /// check it against.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub integrity: Option<String>,
    /// Package name.
    pub name: String,
    /// Registry, e.g. `npm`.
    pub registry: String,
    /// Exact version.
    pub version: String,
}

/// The package options of a registry runner, and the subcommands that run a package.
fn package_syntax(runner: &str) -> (&'static [&'static str], &'static [&'static str]) {
    match runner {
        "npm" => (&["-p", "--package"], &["exec", "x"]),
        "pnpm" | "yarn" => (&["-p", "--package"], &["dlx"]),
        "uvx" => (&["--from"], &[]),
        "pipx" => (&["--spec"], &["run"]),
        _ => (&["-p", "--package"], &[]),
    }
}

/// The argument a registry runner reads as the package to run: the value of its package option, or
/// else its first operand. Anything after that belongs to the program.
fn package_argument<'a>(runner: &str, args: &'a [String]) -> Option<&'a str> {
    let (options, subcommands) = package_syntax(runner);
    let mut args = args.iter().map(String::as_str).peekable();
    let mut in_subcommand = subcommands.is_empty();
    while let Some(arg) = args.next() {
        if options.contains(&arg) {
            return args.peek().copied();
        }
        if let Some((option, value)) = arg.split_once('=')
            && options.contains(&option)
        {
            return Some(value);
        }
        if arg.starts_with('-') {
            continue;
        }
        if in_subcommand {
            return Some(arg);
        }
        if !subcommands.contains(&arg) {
            return None;
        }
        in_subcommand = true;
    }
    None
}

impl LockPackage {
    /// The exactly versioned package a registry runner's command line names, when it names one.
    pub fn launched_by(spec: &ServerSpec) -> Option<Self> {
        let Transport::Stdio { command, args, .. } = &spec.transport else {
            return None;
        };
        let runner = std::path::Path::new(command)
            .file_stem()?
            .to_str()?
            .to_ascii_lowercase();
        // npm reads `name@1` as a range; only a full version is exact there.
        let (registry, parts) = match runner.as_str() {
            "npx" | "npm" | "pnpm" | "yarn" | "bunx" => ("npm", 3),
            "uvx" | "pipx" => ("pypi", 2),
            _ => return None,
        };
        let (name, version) = package_argument(&runner, args)?.rsplit_once('@')?;
        (!name.is_empty()
            && version.starts_with(|c: char| c.is_ascii_digit())
            && version.split('.').count() >= parts)
            .then(|| Self {
                integrity: None,
                name: name.to_owned(),
                registry: registry.to_owned(),
                version: version.to_owned(),
            })
    }

    /// Whether `spec` launches exactly this package: a stdio server whose runner names it in any
    /// spelling the runner has, or that has the argument `name@version`.
    pub fn pinned_by(&self, spec: &ServerSpec) -> bool {
        if Self::launched_by(spec).is_some_and(|p| {
            (&p.name, &p.version, &p.registry) == (&self.name, &self.version, &self.registry)
        }) {
            return true;
        }
        let Transport::Stdio { args, .. } = &spec.transport else {
            return false;
        };
        args.iter().any(|arg| {
            arg.strip_prefix(self.name.as_str())
                .and_then(|rest| rest.strip_prefix('@'))
                == Some(self.version.as_str())
        })
    }
}

/// How something compares with the lockfile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockStatus {
    /// The lockfile says nothing about it.
    Unlocked,
    /// It is what was locked.
    Locked,
    /// It changed; activation must wait for re-resolution.
    Mismatch,
}

impl Default for Lockfile {
    fn default() -> Self {
        Self {
            entries: BTreeMap::new(),
            protocol: PROTOCOL.into(),
            schema_version: SCHEMA_VERSION,
        }
    }
}

fn error(code: DiagnosticCode, pointer: Option<String>, message: &str) -> LockError {
    LockError {
        code,
        pointer,
        message: message.into(),
    }
}

impl Lockfile {
    /// Key of a server in [`Lockfile::entries`].
    pub fn server_key(id: &str) -> String {
        format!("mcpServer:{id}")
    }

    /// Strictly parses and validates a lockfile.
    pub fn parse(text: &str) -> Result<Self, LockError> {
        let value = json::parse(text).map_err(|e| LockError {
            code: e.code,
            pointer: e.pointer,
            message: e.message,
        })?;
        let lock: Self = serde_json::from_value(value).map_err(|_| {
            error(
                DiagnosticCode::InvalidType,
                None,
                "a field is missing, unknown or of the wrong type",
            )
        })?;
        lock.validate()?;
        Ok(lock)
    }

    /// Deterministic text: sorted keys, two-space indent, trailing newline.
    pub fn serialize(&self) -> Result<String, LockError> {
        self.validate()?;
        let mut text = serde_json::to_string_pretty(self)
            .map_err(|_| error(DiagnosticCode::InvalidValue, None, "cannot serialize"))?;
        text.push('\n');
        if text.len() > MAX_FILE_BYTES {
            return Err(error(DiagnosticCode::FileTooLarge, None, "too large"));
        }
        Ok(text)
    }

    /// Compares a resolved server with its entry: the definition digest and, when a package is
    /// locked, that the definition launches exactly it ([`LockPackage::pinned_by`]).
    pub fn verify(&self, server: &ResolvedServer) -> LockStatus {
        let Some(entry) = self.entries.get(&Self::server_key(&server.id)) else {
            return LockStatus::Unlocked;
        };
        let pinned = entry
            .package
            .as_ref()
            .is_none_or(|p| server.spec.as_ref().is_some_and(|s| p.pinned_by(s)));
        if pinned && entry.definition_digest == server.digest {
            LockStatus::Locked
        } else {
            LockStatus::Mismatch
        }
    }

    /// Compares a tool descriptor digest of server `id` with its pin.
    pub fn verify_tool(&self, id: &str, tool: &str, digest: &str) -> LockStatus {
        let pinned = self
            .entries
            .get(&Self::server_key(id))
            .and_then(|e| e.tools.as_ref()?.get(tool));
        match pinned {
            None => LockStatus::Unlocked,
            Some(d) if d == digest => LockStatus::Locked,
            Some(_) => LockStatus::Mismatch,
        }
    }

    fn validate(&self) -> Result<(), LockError> {
        use DiagnosticCode as Code;
        if self.schema_version != SCHEMA_VERSION {
            return Err(error(
                Code::UnsupportedSchemaVersion,
                Some("/schemaVersion".into()),
                "unsupported schema version",
            ));
        }
        if self.protocol != PROTOCOL {
            return Err(error(
                Code::InvalidValue,
                Some("/protocol".into()),
                "unsupported protocol",
            ));
        }
        if self.entries.len() > MAX_SERVERS {
            return Err(error(
                Code::TooManyEntries,
                Some("/entries".into()),
                "too many",
            ));
        }
        for (key, entry) in &self.entries {
            let at = |field: &str| Some(format!("{}{field}", json::child("/entries", key)));
            let bundle = match key.split_once(':') {
                Some(("mcpServer", id)) if is_server_id(id) => false,
                Some(("bundle", name)) if is_definition_name(name) => true,
                _ => return Err(error(Code::InvalidId, at(""), "invalid entry key")),
            };
            if matches!(entry.source, Scope::Builtin | Scope::Session) {
                return Err(error(
                    Code::InvalidValue,
                    at("/source"),
                    "scope cannot be locked",
                ));
            }
            if bundle {
                if !entry.definition_digest.is_empty()
                    || entry.package.is_some()
                    || entry.tools.is_some()
                {
                    return Err(error(
                        Code::UnknownField,
                        at(""),
                        "a bundle entry holds only `source` and `files`",
                    ));
                }
                let valid = |(path, digest): (&String, &String)| {
                    relative(path) && !secret_value(path) && sha256(digest)
                };
                if !entry
                    .files
                    .as_ref()
                    .is_some_and(|f| f.len() <= MAX_BUNDLE_FILES && f.iter().all(valid))
                {
                    return Err(error(Code::InvalidValue, at("/files"), "invalid file pins"));
                }
                continue;
            }
            if entry.files.is_some() {
                return Err(error(
                    Code::UnknownField,
                    at("/files"),
                    "only a bundle entry lists files",
                ));
            }
            if !sha256(&entry.definition_digest) {
                return Err(error(
                    Code::InvalidValue,
                    at("/definitionDigest"),
                    "not a digest",
                ));
            }
            if let Some(p) = &entry.package {
                let fields = [&p.registry, &p.name, &p.version];
                if !fields.into_iter().all(|s| portable(s))
                    || !p.integrity.as_deref().is_none_or(integrity)
                {
                    return Err(error(
                        Code::InvalidValue,
                        at("/package"),
                        "not a portable package identity",
                    ));
                }
            }
            if let Some(tools) = &entry.tools {
                let valid = |(name, digest): (&String, &String)| {
                    !name.is_empty() && name.len() <= 128 && !secret_value(name) && sha256(digest)
                };
                if tools.len() > MAX_TOOLS || !tools.iter().all(valid) {
                    return Err(error(Code::InvalidValue, at("/tools"), "invalid tool pins"));
                }
            }
        }
        Ok(())
    }
}

/// A `/`-separated path that stays inside the directory it is relative to.
fn relative(path: &str) -> bool {
    path.len() <= 256
        && !path.contains(['\\', ':', '\0'])
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

fn sha256(digest: &str) -> bool {
    digest
        .strip_prefix("sha256:")
        .is_some_and(|h| h.len() == 64 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

fn integrity(value: &str) -> bool {
    let Some((algorithm, data)) = value.split_once('-') else {
        return false;
    };
    matches!(algorithm, "sha256" | "sha384" | "sha512")
        && !data.is_empty()
        && data.len() <= 128
        && data
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
}

/// A registry name or version: no local path, URL or credential.
fn portable(s: &str) -> bool {
    let scoped = s.strip_prefix('@').unwrap_or(s);
    !scoped.is_empty()
        && s.len() <= 214
        && !s.starts_with(['/', '.'])
        && !s.contains("..")
        && s.matches('/').count() <= usize::from(s.starts_with('@'))
        && scoped
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'+' | b'/'))
        && !secret_value(s)
}
