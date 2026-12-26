//! Governance-free MCP 2026-07-28 client runtime for upstream servers.
//!
//! One [`Connection`] speaks to one upstream server over STDIO or Streamable HTTP. The only lifecycle is
//! `server/discover` for protocol `2026-07-28`: there is no `initialize`, no downgrade and no fallback, and no call is
//! ever retried. This crate is the only user of `rmcp`; it decides nothing about trust, approval or naming.
//!
//! Known deviations of the underlying SDK against non-conforming servers: a server-sent JSON-RPC *request* is answered
//! with `-32601`, and every request carries `_meta.progressToken`.

mod connection;
mod error;
mod http;
pub mod oauth;
mod stdio;
#[cfg(feature = "test-support")]
pub mod testing;

use std::path::PathBuf;
use std::time::Duration;

pub use connection::Connection;
pub use error::UpstreamError;
use serde_json::Value;
pub use tokio_util::sync::CancellationToken;

/// The only protocol version this runtime speaks.
pub const PROTOCOL_VERSION: &str = "2026-07-28";

/// A configuration value that may be a secret: never printed, and scrubbed from errors and stderr.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Secretish(String);

impl Secretish {
    /// Wraps a value.
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// The raw value. Only hand it to the transport that needs it.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl From<String> for Secretish {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for Secretish {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl std::fmt::Debug for Secretish {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secretish(..)")
    }
}

/// How to reach a server.
#[derive(Debug, Clone)]
pub enum TransportSpec {
    /// A child process speaking newline-delimited JSON-RPC on stdin/stdout.
    Stdio {
        /// Program name or path. A bare name is searched on `PATH`; no shell is involved.
        command: String,
        /// Arguments, passed verbatim.
        args: Vec<String>,
        /// The child environment is a minimal OS allow-list plus these; nothing else is inherited.
        env: Vec<(String, Secretish)>,
        /// Working directory.
        cwd: PathBuf,
    },
    /// A Streamable HTTP endpoint.
    Http {
        /// Endpoint URL; `https` unless it is loopback and `allow_loopback_http` is set.
        url: String,
        /// Extra headers sent on every request (for example `Authorization`).
        headers: Vec<(String, Secretish)>,
        /// Permit a loopback endpoint (and plain `http` to it).
        allow_loopback_http: bool,
        /// Permit private-network addresses (RFC 1918, CGNAT, ULA). Link-local and metadata addresses stay blocked.
        allow_private_network: bool,
    },
}

/// Resource bounds of a connection.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Spawn/resolve plus `server/discover`.
    pub connect_timeout: Duration,
    /// One request, including time queued behind other calls; also a whole paginated listing.
    pub call_timeout: Duration,
    /// Largest stdio line, HTTP JSON body or SSE event accepted.
    pub max_response_bytes: usize,
    /// Most entries one listing may return.
    pub max_tools: usize,
    /// Most pages one listing may walk.
    pub max_pages: usize,
    /// Largest serialized descriptor of one tool, resource, template or prompt.
    pub max_descriptor_bytes: usize,
    /// Requests in flight at once on one connection.
    pub max_concurrent_calls: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(20),
            call_timeout: Duration::from_secs(60),
            max_response_bytes: 4 * 1024 * 1024,
            max_tools: 512,
            max_pages: 32,
            max_descriptor_bytes: 128 * 1024,
            max_concurrent_calls: 8,
        }
    }
}

/// A tool as advertised by the server. Every field is untrusted display or validation input.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolDesc {
    /// Server-side name.
    pub name: String,
    /// Display title.
    pub title: Option<String>,
    /// Description.
    pub description: Option<String>,
    /// JSON Schema of the arguments.
    pub input_schema: Value,
    /// JSON Schema of the structured result.
    pub output_schema: Option<Value>,
    /// Hints, as sent.
    pub annotations: Option<Value>,
}

/// A resource.
#[derive(Debug, Clone, PartialEq)]
pub struct ResourceDesc {
    /// URI.
    pub uri: String,
    /// Name.
    pub name: String,
    /// Display title.
    pub title: Option<String>,
    /// Description.
    pub description: Option<String>,
    /// MIME type.
    pub mime_type: Option<String>,
    /// Size in bytes.
    pub size: Option<u64>,
}

/// A parameterized resource.
#[derive(Debug, Clone, PartialEq)]
pub struct ResourceTemplateDesc {
    /// RFC 6570 template.
    pub uri_template: String,
    /// Name.
    pub name: String,
    /// Display title.
    pub title: Option<String>,
    /// Description.
    pub description: Option<String>,
    /// MIME type.
    pub mime_type: Option<String>,
}

/// An argument of a prompt.
#[derive(Debug, Clone, PartialEq)]
pub struct PromptArg {
    /// Name.
    pub name: String,
    /// Description.
    pub description: Option<String>,
    /// Whether the server requires it.
    pub required: bool,
}

/// A prompt.
#[derive(Debug, Clone, PartialEq)]
pub struct PromptDesc {
    /// Name.
    pub name: String,
    /// Display title.
    pub title: Option<String>,
    /// Description.
    pub description: Option<String>,
    /// Arguments.
    pub arguments: Vec<PromptArg>,
}

/// Outcome of a tool call that the server answered.
#[derive(Debug, Clone, PartialEq)]
pub struct CallResult {
    /// Content blocks (`text`, `image`, `audio`, `resource_link`, `resource`) as sent.
    pub content: Vec<Value>,
    /// Structured result.
    pub structured: Option<Value>,
    /// The tool itself reported failure.
    pub is_error: bool,
}

/// A rendered prompt.
#[derive(Debug, Clone, PartialEq)]
pub struct PromptResult {
    /// Description.
    pub description: Option<String>,
    /// Messages (`{role, content}`) as sent.
    pub messages: Vec<Value>,
}

/// Which listing a cache hint belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListKind {
    /// `tools/list`.
    Tools,
    /// `resources/list`.
    Resources,
    /// `resources/templates/list`.
    ResourceTemplates,
    /// `prompts/list`.
    Prompts,
}

/// Cache metadata of the last complete listing. Nothing is cached by this crate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CacheHint {
    /// Shortest `ttlMs` over the pages; `None` if the server sent none.
    pub ttl: Option<Duration>,
    /// Some page said `private`: do not share across authorization contexts.
    pub private: bool,
}
