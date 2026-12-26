//! Strict validation of one server entry of `mcp.json`.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use url::{Host, Url};

use crate::json::{canonical_json, child, sha256_digest};
use crate::secret::{secret_name, secret_value};
use crate::{DiagnosticCode as Code, MAX_ARG_BYTES, MAX_ARGS, MAX_ENV, MAX_TIMEOUT_MS};

const MAX_TOOL_ENTRIES: usize = 512;
const MAX_TOOL_NAME: usize = 128;

/// How a server is reached.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "transport", rename_all = "camelCase")]
pub enum Transport {
    /// A child process speaking over its standard streams.
    Stdio {
        /// Program to start.
        command: String,
        /// Its arguments.
        args: Vec<String>,
        /// Extra, non-secret environment.
        env: BTreeMap<String, String>,
        /// Working directory relative to the scope base.
        cwd: Option<String>,
    },
    /// An HTTP endpoint.
    StreamableHttp {
        /// `https`, or `http` on a loopback host.
        url: String,
    },
}

/// Host that runs a server.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunOn {
    /// The workspace host.
    #[default]
    Workspace,
    /// The UI host. Recognized but not supported; such a server is invalid.
    Ui,
}

/// Credential use. Only opaque references, never values.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Auth {
    /// No credential.
    #[default]
    None,
    /// `Authorization: Bearer` (HTTP).
    Bearer {
        /// Stored credential.
        credential_ref: String,
    },
    /// A named header (HTTP).
    Header {
        /// Header name.
        name: String,
        /// Stored credential.
        credential_ref: String,
    },
    /// An environment variable of the child (stdio).
    Env {
        /// Variable name.
        variable: String,
        /// Stored credential.
        credential_ref: String,
    },
    /// OAuth (HTTP).
    Oauth {
        /// Stored credential.
        credential_ref: String,
        /// Pre-registered client id.
        client_id: Option<String>,
        /// Requested scopes, sorted.
        scopes: Vec<String>,
    },
}

/// Which upstream tools are taken. Exclusion wins.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolFilter {
    /// Original names to keep; empty keeps all.
    pub include: BTreeSet<String>,
    /// Original names to drop.
    pub exclude: BTreeSet<String>,
}

/// Declared effect of an upstream tool.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolCategory {
    /// Observes only.
    Read,
    /// Modifies data.
    Write,
    /// Runs processes.
    Execute,
    /// Uses the network.
    Network,
}

/// A normalized server definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerSpec {
    /// How it is reached.
    #[serde(flatten)]
    pub transport: Transport,
    /// Which host runs it.
    pub run_on: RunOn,
    /// `false` switches it off.
    pub enabled: bool,
    /// Credential use.
    pub auth: Auth,
    /// Per-call timeout.
    pub timeout_ms: Option<u64>,
    /// Tool selection.
    pub tools: ToolFilter,
    /// Category overrides by original tool name.
    pub tool_categories: BTreeMap<String, ToolCategory>,
}

impl ServerSpec {
    /// `sha256:<hex>` of the canonical JSON: the identity that trust and lockfiles pin.
    pub fn digest(&self) -> String {
        // Serializing strings, sets and string-keyed maps cannot fail.
        let value = serde_json::to_value(self).unwrap_or_default();
        sha256_digest(canonical_json(&value).as_bytes())
    }
}

/// A rejection inside one entry.
pub(crate) struct Issue {
    pub code: Code,
    pub message: String,
    pub pointer: String,
}

pub(crate) struct Parsed {
    pub spec: ServerSpec,
    /// `enabled: true` was written out, which is what lifts a tombstone.
    pub explicit_enable: bool,
}

/// A field name safe to put in a message.
pub(crate) fn shown(name: &str) -> String {
    name.chars()
        .take(64)
        .map(|c| if c.is_control() { '?' } else { c })
        .collect()
}

/// Collects the issues of one object.
pub(crate) struct Entry<'a> {
    pointer: &'a str,
    pub issues: Vec<Issue>,
}

impl<'a> Entry<'a> {
    pub fn new(pointer: &'a str) -> Self {
        Self {
            pointer,
            issues: Vec::new(),
        }
    }

    pub fn issue(&mut self, code: Code, at: &[&str], message: impl Into<String>) {
        let pointer = at.iter().fold(self.pointer.to_owned(), |p, t| child(&p, t));
        self.issues.push(Issue {
            code,
            message: message.into(),
            pointer,
        });
    }

    pub fn unknown_fields(&mut self, map: &Map<String, Value>, at: &[&str], known: &[&str]) {
        for key in map.keys().filter(|k| !known.contains(&k.as_str())) {
            let path: Vec<&str> = at.iter().copied().chain([key.as_str()]).collect();
            let lower = key.to_ascii_lowercase();
            if secret_name(key) || lower == "headers" {
                let message = "secrets and headers cannot be written inline; use `auth`";
                self.issue(Code::PlaintextSecret, &path, message);
            } else {
                let message = format!("unknown field `{}`", shown(key));
                self.issue(Code::UnknownField, &path, message);
            }
        }
    }

    /// A non-empty, bounded, single-line string without credentials.
    pub fn text(&mut self, value: &Value, at: &[&str], max: usize) -> Option<String> {
        let Some(s) = value.as_str() else {
            self.issue(Code::InvalidType, at, "expected a string");
            return None;
        };
        if s.is_empty() || s.len() > max || s.chars().any(char::is_control) {
            let message = format!("expected 1 to {max} bytes without control characters");
            self.issue(Code::InvalidValue, at, message);
            return None;
        }
        if secret_value(s) {
            self.issue(Code::PlaintextSecret, at, "looks like a credential");
            return None;
        }
        Some(s.to_owned())
    }

    pub fn list(
        &mut self,
        value: Option<&Value>,
        at: &[&str],
        max_len: usize,
        max_bytes: usize,
    ) -> Vec<String> {
        let Some(value) = value else {
            return Vec::new();
        };
        let Some(items) = value.as_array() else {
            self.issue(Code::InvalidType, at, "expected an array of strings");
            return Vec::new();
        };
        if items.len() > max_len {
            let message = format!("more than {max_len} entries");
            self.issue(Code::TooManyEntries, at, message);
            return Vec::new();
        }
        let mut out = Vec::with_capacity(items.len());
        for (i, item) in items.iter().enumerate() {
            let index = i.to_string();
            let path: Vec<&str> = at.iter().copied().chain([index.as_str()]).collect();
            out.extend(self.text(item, &path, max_bytes));
        }
        out
    }

    pub fn object<'v>(&mut self, value: &'v Value, at: &[&str]) -> Option<&'v Map<String, Value>> {
        let map = value.as_object();
        if map.is_none() {
            self.issue(Code::InvalidType, at, "expected an object");
        }
        map
    }

    pub fn required(
        &mut self,
        map: &Map<String, Value>,
        at: &[&str],
        field: &str,
        max: usize,
    ) -> String {
        let path: Vec<&str> = at.iter().copied().chain([field]).collect();
        match map.get(field) {
            Some(v) => self.text(v, &path, max).unwrap_or_default(),
            None => {
                let message = format!("`{field}` is required");
                self.issue(Code::MissingField, &path, message);
                String::new()
            }
        }
    }

    fn args(&mut self, value: Option<&Value>) -> Vec<String> {
        let Some(value) = value else {
            return Vec::new();
        };
        let Some(items) = value.as_array() else {
            self.issue(Code::InvalidType, &["args"], "expected an array of strings");
            return Vec::new();
        };
        if items.len() > MAX_ARGS {
            let message = format!("more than {MAX_ARGS} arguments");
            self.issue(Code::TooManyEntries, &["args"], message);
            return Vec::new();
        }
        let mut out = Vec::with_capacity(items.len());
        for (i, item) in items.iter().enumerate() {
            let index = i.to_string();
            let at = ["args", index.as_str()];
            match item.as_str() {
                Some(s) if s.len() > MAX_ARG_BYTES || s.contains('\0') => {
                    self.issue(Code::InvalidValue, &at, "argument is too long or holds NUL");
                }
                Some(s) if secret_value(s) => {
                    self.issue(Code::PlaintextSecret, &at, "looks like a credential");
                }
                Some(s) => out.push(s.to_owned()),
                None => self.issue(Code::InvalidType, &at, "expected a string"),
            }
        }
        out
    }

    fn env(&mut self, value: Option<&Value>) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        let Some(map) = value.and_then(|v| self.object(v, &["env"])) else {
            return out;
        };
        if map.len() > MAX_ENV {
            let message = format!("more than {MAX_ENV} variables");
            self.issue(Code::TooManyEntries, &["env"], message);
            return out;
        }
        // Names are case-insensitive on Windows.
        let mut seen = BTreeSet::new();
        for (name, value) in map {
            let at = ["env", name.as_str()];
            if !env_name(name) {
                self.issue(Code::InvalidValue, &at, "invalid variable name");
            } else if !seen.insert(name.to_ascii_uppercase()) {
                self.issue(Code::DuplicateKey, &at, "variable differs only in case");
            } else if secret_name(name) {
                let message = "secret variables cannot hold literal values; use `auth`";
                self.issue(Code::PlaintextSecret, &at, message);
            } else {
                match value.as_str() {
                    Some(s) if s.len() > MAX_ARG_BYTES || s.contains('\0') => {
                        self.issue(Code::InvalidValue, &at, "value is too long or holds NUL");
                    }
                    Some(s) if secret_value(s) => {
                        self.issue(Code::PlaintextSecret, &at, "looks like a credential");
                    }
                    Some(s) => {
                        out.insert(name.clone(), s.to_owned());
                    }
                    None => self.issue(Code::InvalidType, &at, "expected a string"),
                }
            }
        }
        out
    }

    fn cwd(&mut self, value: Option<&Value>) -> Option<String> {
        let cwd = self.text(value?, &["cwd"], MAX_ARG_BYTES)?;
        let absolute = cwd.starts_with(['/', '\\', '~']) || cwd.contains(':');
        if absolute || cwd.split(['/', '\\']).any(|part| part == "..") {
            let message = "must be a relative path inside the scope base";
            self.issue(Code::InvalidValue, &["cwd"], message);
            return None;
        }
        Some(cwd)
    }

    fn url(&mut self, map: &Map<String, Value>) -> String {
        let raw = self.required(map, &[], "url", MAX_ARG_BYTES);
        if raw.is_empty() {
            return raw;
        }
        let problem = match Url::parse(&raw) {
            // The parser silently drops some whitespace, so refuse it up front.
            _ if raw.chars().any(char::is_whitespace) => Some("URL holds whitespace"),
            Err(_) => Some("not an absolute URL"),
            Ok(url) => {
                if !url.username().is_empty() || url.password().is_some() {
                    self.issue(
                        Code::PlaintextSecret,
                        &["url"],
                        "URL holds user information",
                    );
                    return String::new();
                }
                if url.query_pairs().any(|(name, value)| {
                    secret_name(&name)
                        || matches!(
                            name.to_ascii_lowercase().as_str(),
                            "sig" | "signature" | "pwd"
                        )
                        || secret_value(&value)
                }) {
                    let message = "URL query holds a secret";
                    self.issue(Code::PlaintextSecret, &["url"], message);
                    return String::new();
                }
                let loopback = match url.host() {
                    Some(Host::Domain(d)) => d == "localhost",
                    Some(Host::Ipv4(a)) => a.is_loopback(),
                    Some(Host::Ipv6(a)) => a.is_loopback(),
                    None => false,
                };
                if url.host().is_none() {
                    Some("URL has no host")
                } else if url.fragment().is_some() {
                    Some("URL has a fragment")
                } else if url.scheme() == "https" || (url.scheme() == "http" && loopback) {
                    None
                } else {
                    Some("only https, or http to a loopback host, is allowed")
                }
            }
        };
        if let Some(message) = problem {
            self.issue(Code::InvalidUrl, &["url"], message);
        }
        raw
    }

    fn auth(&mut self, value: Option<&Value>, http: bool, env: &BTreeMap<String, String>) -> Auth {
        let Some(map) = value.and_then(|v| self.object(v, &["auth"])) else {
            return Auth::None;
        };
        let at = ["auth"];
        let kind = self.required(map, &at, "type", 16);
        let (fields, fits): (&[&str], bool) = match kind.as_str() {
            "none" => (&["type"], true),
            "bearer" => (&["type", "credentialRef"], http),
            "header" => (&["type", "name", "credentialRef"], http),
            "env" => (&["type", "variable", "credentialRef"], !http),
            "oauth" => (&["type", "credentialRef", "clientId", "scopes"], http),
            "" => return Auth::None,
            _ => {
                self.issue(Code::InvalidValue, &["auth", "type"], "unknown auth type");
                return Auth::None;
            }
        };
        self.unknown_fields(map, &at, fields);
        if !fits {
            let message = "auth type does not fit the transport";
            self.issue(Code::InvalidValue, &["auth", "type"], message);
        }
        if kind == "none" {
            return Auth::None;
        }
        let credential_ref = self.required(map, &at, "credentialRef", 64);
        if !credential_ref
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            let message = "a credential reference uses only letters, digits, `.`, `_` and `-`";
            self.issue(Code::InvalidValue, &["auth", "credentialRef"], message);
        }
        match kind.as_str() {
            "bearer" => Auth::Bearer { credential_ref },
            "header" => {
                let name = self.required(map, &at, "name", 64);
                if !header_name(&name) {
                    let message = "not an allowed header name";
                    self.issue(Code::InvalidValue, &["auth", "name"], message);
                }
                Auth::Header {
                    name,
                    credential_ref,
                }
            }
            "env" => {
                let variable = self.required(map, &at, "variable", 128);
                if !env_name(&variable) || env.keys().any(|k| k.eq_ignore_ascii_case(&variable)) {
                    let message = "invalid variable name, or also set in `env`";
                    self.issue(Code::InvalidValue, &["auth", "variable"], message);
                }
                Auth::Env {
                    variable,
                    credential_ref,
                }
            }
            _ => {
                let client_id = map
                    .get("clientId")
                    .and_then(|v| self.text(v, &["auth", "clientId"], 256));
                let mut scopes = self.list(map.get("scopes"), &["auth", "scopes"], 32, 128);
                if scopes.iter().any(|s| s.contains(' ')) {
                    let message = "a scope cannot contain spaces";
                    self.issue(Code::InvalidValue, &["auth", "scopes"], message);
                }
                scopes.sort_unstable();
                scopes.dedup();
                Auth::Oauth {
                    credential_ref,
                    client_id,
                    scopes,
                }
            }
        }
    }

    fn filter(&mut self, value: Option<&Value>) -> ToolFilter {
        let Some(map) = value.and_then(|v| self.object(v, &["tools"])) else {
            return ToolFilter::default();
        };
        self.unknown_fields(map, &["tools"], &["include", "exclude"]);
        let mut names = |field| {
            self.list(
                map.get(field),
                &["tools", field],
                MAX_TOOL_ENTRIES,
                MAX_TOOL_NAME,
            )
            .into_iter()
            .collect()
        };
        ToolFilter {
            include: names("include"),
            exclude: names("exclude"),
        }
    }

    fn categories(&mut self, value: Option<&Value>) -> BTreeMap<String, ToolCategory> {
        let mut out = BTreeMap::new();
        let at = ["toolCategories"];
        let Some(map) = value.and_then(|v| self.object(v, &at)) else {
            return out;
        };
        if map.len() > MAX_TOOL_ENTRIES {
            let message = format!("more than {MAX_TOOL_ENTRIES} entries");
            self.issue(Code::TooManyEntries, &at, message);
            return out;
        }
        for (tool, value) in map {
            let category = match value.as_str() {
                Some("read") => ToolCategory::Read,
                Some("write") => ToolCategory::Write,
                Some("execute") => ToolCategory::Execute,
                Some("network") => ToolCategory::Network,
                _ => {
                    let message = "expected read, write, execute or network";
                    self.issue(Code::InvalidValue, &["toolCategories", tool], message);
                    continue;
                }
            };
            if tool.is_empty() || tool.len() > MAX_TOOL_NAME {
                self.issue(Code::InvalidValue, &at, "invalid tool name");
                continue;
            }
            out.insert(tool.clone(), category);
        }
        out
    }
}

fn env_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'(' | b')'))
}

/// An HTTP token that does not collide with a header the transport owns.
fn header_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        && !lower.starts_with("mcp-")
        && !matches!(
            lower.as_str(),
            "host"
                | "content-length"
                | "content-type"
                | "transfer-encoding"
                | "connection"
                | "accept"
                | "origin"
                | "cookie"
        )
}

/// Validates one entry. Any issue rejects it as a whole.
///
/// An unsupported `runOn` is not an issue here: the definition is well formed.
pub(crate) fn parse_server(value: &Value, pointer: &str) -> Result<Parsed, Vec<Issue>> {
    let mut entry = Entry::new(pointer);
    let Some(map) = entry.object(value, &[]) else {
        return Err(entry.issues);
    };
    let kind = entry.required(map, &[], "transport", 32);
    let http = kind == "streamableHttp";
    let own: &[&str] = match kind.as_str() {
        "stdio" => &["command", "args", "env", "cwd"],
        "streamableHttp" => &["url"],
        other => {
            if !other.is_empty() {
                let message = "expected stdio or streamableHttp";
                entry.issue(Code::InvalidValue, &["transport"], message);
            }
            return Err(entry.issues);
        }
    };
    let mut known = vec![
        "transport",
        "runOn",
        "enabled",
        "auth",
        "timeoutMs",
        "tools",
        "toolCategories",
    ];
    known.extend_from_slice(own);
    entry.unknown_fields(map, &[], &known);

    let transport = if http {
        Transport::StreamableHttp {
            url: entry.url(map),
        }
    } else {
        Transport::Stdio {
            command: entry.required(map, &[], "command", MAX_ARG_BYTES),
            args: entry.args(map.get("args")),
            env: entry.env(map.get("env")),
            cwd: entry.cwd(map.get("cwd")),
        }
    };
    let no_env = BTreeMap::new();
    let env = match &transport {
        Transport::Stdio { env, .. } => env,
        Transport::StreamableHttp { .. } => &no_env,
    };
    let auth = entry.auth(map.get("auth"), http, env);
    let run_on = match map.get("runOn").map(Value::as_str) {
        None | Some(Some("workspace")) => RunOn::Workspace,
        Some(Some("ui")) => RunOn::Ui,
        _ => {
            entry.issue(Code::InvalidValue, &["runOn"], "expected workspace or ui");
            RunOn::Workspace
        }
    };
    let enabled = match map.get("enabled") {
        None => None,
        Some(v) => {
            if !v.is_boolean() {
                entry.issue(Code::InvalidType, &["enabled"], "expected a boolean");
            }
            v.as_bool()
        }
    };
    let timeout_ms = map.get("timeoutMs").and_then(|v| {
        let ms = v.as_u64().filter(|ms| (1..=MAX_TIMEOUT_MS).contains(ms));
        if ms.is_none() {
            let message = format!("expected an integer from 1 to {MAX_TIMEOUT_MS}");
            entry.issue(Code::InvalidValue, &["timeoutMs"], message);
        }
        ms
    });
    let tools = entry.filter(map.get("tools"));
    let tool_categories = entry.categories(map.get("toolCategories"));
    if !entry.issues.is_empty() {
        return Err(entry.issues);
    }
    Ok(Parsed {
        spec: ServerSpec {
            transport,
            run_on,
            enabled: enabled.unwrap_or(true),
            auth,
            timeout_ms,
            tools,
            tool_categories,
        },
        explicit_enable: enabled == Some(true),
    })
}
