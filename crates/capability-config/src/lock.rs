//! `capabilities.lock.json`: pinned definition identities. It records, it does not grant trust.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::json;
use crate::names::is_server_id;
use crate::secret::secret_value;
use crate::{
    DiagnosticCode, MAX_FILE_BYTES, MAX_SERVERS, PROTOCOL, ResolvedServer, SCHEMA_VERSION, Scope,
};

const MAX_TOOLS: usize = 512;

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
    /// Entries by `mcpServer:<id>`.
    pub entries: BTreeMap<String, LockEntry>,
    /// Upstream protocol revision, [`PROTOCOL`].
    pub protocol: String,
    /// [`SCHEMA_VERSION`].
    pub schema_version: u32,
}

/// One pinned capability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockEntry {
    /// [`ResolvedServer::digest`] at lock time.
    pub definition_digest: String,
    /// Resolved package, for servers launched from a registry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<LockPackage>,
    /// Scope of the locked definition: global, project or projectLocal.
    pub source: Scope,
    /// Descriptor digests by original tool name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<BTreeMap<String, String>>,
}

/// An exact published package.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LockPackage {
    /// Subresource integrity, e.g. `sha512-<base64>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub integrity: Option<String>,
    /// Package name.
    pub name: String,
    /// Registry, e.g. `npm`.
    pub registry: String,
    /// Exact version.
    pub version: String,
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

    /// Compares a resolved server's definition with its entry.
    pub fn verify(&self, server: &ResolvedServer) -> LockStatus {
        match self.entries.get(&Self::server_key(&server.id)) {
            None => LockStatus::Unlocked,
            Some(e) if e.definition_digest == server.digest => LockStatus::Locked,
            Some(_) => LockStatus::Mismatch,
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
            if !key.strip_prefix("mcpServer:").is_some_and(is_server_id) {
                return Err(error(Code::InvalidId, at(""), "invalid entry key"));
            }
            if matches!(entry.source, Scope::Builtin | Scope::Session) {
                return Err(error(
                    Code::InvalidValue,
                    at("/source"),
                    "scope cannot be locked",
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
