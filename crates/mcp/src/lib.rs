//! MCP dispatcher shared by every ingress (local HTTP, OpenAI tunnel, Cloudflare tunnel).
//!
//! One [`McpServer`] owns the canonical registry; transports only move bytes and metadata in and out, so every
//! ingress gets identical behaviour apart from the authenticated principal it supplies.
//!
//! Two protocol eras are served side by side, chosen by how a request opens (MCP "dual-era" server):
//! * **modern** (`2026-07-28`): stateless; every request carries `_meta."io.modelcontextprotocol/protocolVersion"`;
//!   `server/discover` describes the server; unsupported versions get `-32022`;
//! * **legacy** (`2024-11-05` … `2025-11-25`): `initialize`, `notifications/initialized`, then session-scoped calls.
//!
//! Capabilities are advertised only when implemented: prompts appear when the registry holds prompt templates (the
//! methods `prompts/list` and `prompts/get` exist only then); tasks only when the backend supports them.

mod dynamic;
mod facade;
mod mode;
mod registry;
mod server;
mod session;

pub use dynamic::{
    MAX_DYNAMIC_SCHEMA_BYTES, MAX_DYNAMIC_SCHEMA_DEPTH, MAX_DYNAMIC_TOOLS, MAX_TOOL_NAME_BYTES,
    Publication, RegistryHandle,
};
pub use facade::{EXECUTE_TOOL, SEARCH_TOOL};
pub use mode::McpMode;
pub use registry::{
    Completer, MAX_PROMPT_ARG_BYTES, MAX_PROMPT_ARGS_TOTAL_BYTES, MAX_RESOURCE_URI_BYTES,
    PromptArgDef, PromptDef, RegisteredTool, Registry, ResourceDef, ResourceMatch,
    ResourceTemplateDef, ToolDef, is_dynamic_name, parse_resource_uri,
};
pub use server::{
    AdjustHints, Backend, BoxFuture, CallCtx, CodeMode, Era, HeaderView, Hints, Ingress,
    MAX_RESULT_BYTES, McpServer, PromptOutput, Reply, Surface, TaskOp, ToolFailure, ToolOutput,
};
pub use session::SessionStore;

/// The modern protocol revision.
pub const MODERN_VERSION: &str = "2026-07-28";
/// Legacy revisions served through the `initialize` handshake, newest first.
pub const LEGACY_VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/// Key under `_meta` carrying the protocol version of a modern request.
pub const META_VERSION: &str = "io.modelcontextprotocol/protocolVersion";
/// Key under `_meta` carrying the client capabilities of a modern request.
pub const META_CAPABILITIES: &str = "io.modelcontextprotocol/clientCapabilities";
/// Key under `_meta` carrying the server identity in `server/discover`.
pub const META_SERVER_INFO: &str = "io.modelcontextprotocol/serverInfo";
/// Maximum accepted request body.
pub const MAX_REQUEST_BYTES: usize = 1024 * 1024;
