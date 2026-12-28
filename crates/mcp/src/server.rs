use crate::dynamic::RegistryHandle;
use crate::facade::{self, EXECUTE_TOOL, Execute, SEARCH_TOOL, SearchQuery};
use crate::mode::{McpMode, ModeCell};
use crate::registry::{PromptDef, Registry, ToolDef};
use crate::session::{SessionError, SessionStore};
use crate::{LEGACY_VERSIONS, MAX_REQUEST_BYTES, META_SERVER_INFO, META_VERSION, MODERN_VERSION};
use base64::Engine as _;
use codemcp_protocol::{Category, ErrorCode};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::fmt::Write;
use std::sync::OnceLock;

/// Ingresses on which a provider-stamped conversation id may stand in for the MCP session: every remote ingress,
/// each authenticated by a credential the owner issued. The local endpoint is not one of them.
const CONVERSATION_STAMP_INGRESSES: [&str; 4] = [
    "openai-tunnel",
    "oauth",
    "cloudflare-named",
    "cloudflare-quick",
];
use std::pin::Pin;
use std::sync::Arc;

/// Boxed future (keeps [`Backend`] object safe without extra dependencies).
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Protocol era of the current request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Era {
    /// `2026-07-28` and later: stateless, per-request metadata.
    Modern,
    /// `initialize` handshake revisions.
    Legacy,
}

/// Everything a backend may know about the call. The principal is supplied by the ingress after it authenticated
/// the transport; the dispatcher never invents one.
#[derive(Debug, Clone)]
pub struct CallCtx {
    /// Authenticated caller or scoped tunnel identity.
    pub caller: String,
    /// Ingress name (`local-http`, `openai-tunnel`, `cloudflare`): metadata only, never a privilege.
    pub transport: String,
    /// Era of this request.
    pub era: Era,
    /// JSON-RPC id rendered as text.
    pub request_id: String,
    /// Categories this caller may use (`None` = all).
    pub scopes: Option<Vec<Category>>,
    /// The MCP session id the transport proved (`Mcp-Session-Id`, legacy era only); `None` for stateless requests. It is
    /// minted by this server and tied to the authenticated caller, so it is usable as a binding key together with `caller`.
    pub session: Option<String>,
    /// The request declared the `io.modelcontextprotocol/tasks` extension (modern era only). Task handles are returned
    /// only when this is true.
    pub tasks: bool,
    /// The mode this request is served in: how an answer must word a follow-up call.
    pub mode: McpMode,
}

impl CallCtx {
    /// True when the caller's scopes include `c`.
    pub fn allows(&self, c: Category) -> bool {
        self.scopes.as_ref().is_none_or(|s| s.contains(&c))
    }
}

/// Successful tool output.
#[derive(Debug, Clone, Default)]
pub struct ToolOutput {
    /// MCP content blocks.
    pub content: Vec<Value>,
    /// Optional structured result.
    pub structured: Option<Value>,
    /// The tool ran and reported failure: still a result (its content reaches the caller), not a protocol failure.
    pub is_error: bool,
    /// A task handle (`taskId`, `status`, ...) for work that continues in the background. It is returned as a
    /// `CreateTaskResult` only to clients that declared the Tasks extension; everyone else gets the normal result.
    pub task: Option<Value>,
}

/// Operations of the Tasks extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskOp {
    /// `tasks/get`
    Get,
    /// `tasks/update`
    Update,
    /// `tasks/cancel`
    Cancel,
}

/// Failure of a tool call as the model should see it (`isError: true`).
#[derive(Debug, Clone)]
pub struct ToolFailure {
    /// Stable machine-readable code (protocol error taxonomy name).
    pub code: String,
    /// Sanitized message.
    pub message: String,
}

/// A rendered prompt: the description and the MCP `messages` to hand to the client.
#[derive(Debug, Clone)]
pub struct PromptOutput {
    /// Description of this rendering.
    pub description: String,
    /// MCP prompt messages (`role` plus `content`).
    pub messages: Vec<Value>,
}

/// Which discovery surface asks whether a caller may see a tool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Surface {
    /// `tools/list`: fetched once per connection, before the caller's role can change.
    List,
    /// An on-demand lookup (`search`, the bridge of running code, the catalogue resources): the caller as it is now.
    Search,
}

/// Where tool calls and resource reads are executed.
pub trait Backend: Send + Sync {
    /// Whether `surface` may show `tool` to this caller, beyond the credential's scopes (already applied). Showing a
    /// tool grants nothing: every call is decided again.
    fn discoverable(&self, _ctx: &CallCtx, _tool: &ToolDef, _surface: Surface) -> bool {
        true
    }
    /// Admits one discovery request that costs work (rate limit).
    fn admit_discovery(&self, _ctx: &CallCtx) -> Result<(), ToolFailure> {
        Ok(())
    }
    /// A call of `tool` is about to be refused without reaching [`Self::call_tool`]: `code` is `ApprovalDenied` for a
    /// scope the credential lacks and `InvalidRequest` for arguments that do not match. An error (the rate limit) is
    /// answered in place of the refusal.
    fn refused_call(
        &self,
        _ctx: &CallCtx,
        _tool: &ToolDef,
        _code: ErrorCode,
    ) -> Result<(), ToolFailure> {
        Ok(())
    }
    /// The caller was just sent the tool list identified by `fingerprint` ([`McpServer::catalog_fingerprint`]).
    fn tools_listed(&self, _ctx: &CallCtx, _fingerprint: &str) {}
    /// `caller` asked for what it caches of this server: `method` is `initialize`, `server/discover` or `tools/list`,
    /// `refused` the JSON-RPC error code it was answered with instead.
    fn catalog_requested(&self, _caller: &str, _method: &str, _refused: Option<i64>) {}
    /// The client cancelled request `request_id` of its session (`notifications/cancelled`).
    fn request_cancelled(&self, _caller: &str, _session: &str, _request_id: &str) {}
    /// Runs a tool. Arguments are already schema-validated.
    fn call_tool<'a>(
        &'a self,
        ctx: &'a CallCtx,
        tool: &'a ToolDef,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolFailure>>;
    /// Rewrites deprecated input spellings before schema validation, so the call, its approval and its trace only
    /// ever see the current ones.
    fn normalize_args(&self, _tool: &str, _args: &mut Value) {}
    /// Reads a registered resource; returns MCP `contents` entries.
    fn read_resource<'a>(
        &'a self,
        ctx: &'a CallCtx,
        uri: &'a str,
    ) -> BoxFuture<'a, Result<Vec<Value>, ToolFailure>>;
    /// Renders a registered prompt. The dispatcher has already validated the name and the arguments against the
    /// prompt's declared arguments. Rendering must be side-effect free: it returns text and does nothing else.
    fn get_prompt<'a>(
        &'a self,
        _ctx: &'a CallCtx,
        _prompt: &'a PromptDef,
        _args: &'a Map<String, Value>,
    ) -> BoxFuture<'a, Result<PromptOutput, ToolFailure>> {
        Box::pin(async {
            Err(ToolFailure {
                code: "UnsupportedCapability".into(),
                message: "prompts are not supported".into(),
            })
        })
    }
    /// Prompts defined at runtime that the caller may see, in the shape of `prompts/list`.
    fn dynamic_prompts(&self, _ctx: &CallCtx) -> Vec<Value> {
        Vec::new()
    }
    /// Renders a prompt defined at runtime; `None` when there is none of that name.
    fn get_dynamic_prompt<'a>(
        &'a self,
        _ctx: &'a CallCtx,
        _name: &'a str,
        _args: &'a Map<String, Value>,
    ) -> BoxFuture<'a, Option<Result<PromptOutput, ToolFailure>>> {
        Box::pin(async { None })
    }
    /// Resources defined at runtime that the caller may see, in the shape of `resources/list`.
    fn dynamic_resources(&self, _ctx: &CallCtx) -> Vec<Value> {
        Vec::new()
    }
    /// Resource templates defined at runtime, in the shape of `resources/templates/list`.
    fn dynamic_templates(&self, _ctx: &CallCtx) -> Vec<Value> {
        Vec::new()
    }
    /// Whether `uri` names a resource defined at runtime; [`read_resource`](Self::read_resource) reads it.
    fn has_dynamic_resource(&self, _ctx: &CallCtx, _uri: &str) -> bool {
        false
    }
    /// Whether durable tasks are available; the extension is advertised only then.
    fn supports_tasks(&self) -> bool {
        false
    }
    /// Runs a Tasks operation for the caller's task `task_id`; `Get` returns the task object, the others `{}`.
    fn task_op<'a>(
        &'a self,
        _ctx: &'a CallCtx,
        _op: TaskOp,
        _task_id: &'a str,
    ) -> BoxFuture<'a, Result<Value, ToolFailure>> {
        Box::pin(async {
            Err(ToolFailure {
                code: "UnsupportedCapability".into(),
                message: "tasks are not supported".into(),
            })
        })
    }
}

/// Transport metadata mirrored into headers (HTTP) or the tunnel command's headers.
#[derive(Debug, Clone, Default)]
pub struct HeaderView<'a> {
    /// `MCP-Protocol-Version`.
    pub protocol_version: Option<&'a str>,
    /// `Mcp-Method`.
    pub method: Option<&'a str>,
    /// `Mcp-Name`.
    pub name: Option<&'a str>,
}

/// One inbound message with its authenticated context.
#[derive(Debug, Clone)]
pub struct Ingress<'a> {
    /// Authenticated principal.
    pub caller: &'a str,
    /// Ingress name.
    pub transport: &'a str,
    /// `Mcp-Session-Id` (legacy era).
    pub session: Option<&'a str>,
    /// Mirrored headers.
    pub headers: HeaderView<'a>,
    /// Reject modern requests that omit `Mcp-Method` or a defined `Mcp-Name`, and legacy ones that name an unsupported
    /// `MCP-Protocol-Version` (true for HTTP, which must follow the spec strictly).
    pub require_mirrored_headers: bool,
    /// Tool categories this credential may use; `None` means every category. Out-of-scope tools are neither listed
    /// nor callable, and resources need the `read` scope.
    pub scopes: Option<&'a [Category]>,
}

/// What to send back.
#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    /// Suggested HTTP status (tunnels pass it through as `resp_code`).
    pub status: u16,
    /// JSON-RPC response; `None` for notifications and ignored client responses.
    pub body: Option<Value>,
    /// `Mcp-Session-Id` to return (legacy `initialize`).
    pub session_id: Option<String>,
}

fn err(status: u16, id: Value, code: i64, message: &str, data: Option<Value>) -> Reply {
    let mut e = json!({"code": code, "message": message});
    if let Some(d) = data {
        e["data"] = d;
    }
    Reply {
        status,
        body: Some(json!({"jsonrpc": "2.0", "id": id, "error": e})),
        session_id: None,
    }
}

fn ok(id: Value, result: Value) -> Reply {
    Reply {
        status: 200,
        body: Some(json!({"jsonrpc": "2.0", "id": id, "result": result})),
        session_id: None,
    }
}

/// The refusal of a protocol revision this server does not speak.
fn unsupported_version(id: Value, version: &str) -> Reply {
    err(
        400,
        id,
        -32022,
        "Unsupported protocol version",
        Some(json!({"supported": supported_versions(), "requested": version})),
    )
}

/// The value of a mirrored header, which carries text a header cannot hold as `=?base64?...?=`. `None` when that is
/// malformed.
fn header_text(h: &str) -> Option<Cow<'_, str>> {
    let Some(encoded) = h
        .strip_prefix("=?base64?")
        .and_then(|r| r.strip_suffix("?="))
    else {
        return Some(Cow::Borrowed(h));
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()?;
    String::from_utf8(bytes).ok().map(Cow::Owned)
}

/// The tool result as it is sent: one over the size limit is replaced by a failure.
fn bounded(result: Value) -> Value {
    if serde_json::to_vec(&result).map_or(usize::MAX, |v| v.len()) > MAX_RESULT_BYTES {
        failure_result(&ToolFailure {
            code: "PayloadTooLarge".into(),
            message: "tool result exceeds the size limit".into(),
        })
    } else {
        result
    }
}

/// What a client is told about a tool's behaviour (the MCP tool annotations). They are advice for the client: what a
/// call may do is decided by its category alone.
#[derive(Debug, Clone, Copy)]
pub struct Hints {
    /// Changes nothing, not even something CodeMCP stores.
    pub read_only: bool,
    /// May remove or overwrite something.
    pub destructive: bool,
    /// Calling it again with the same arguments changes nothing more.
    pub idempotent: bool,
    /// May reach things outside the workspace.
    pub open_world: bool,
}

impl Hints {
    fn of(c: Category) -> Self {
        Self {
            read_only: c == Category::Read,
            destructive: matches!(c, Category::Write | Category::Execute),
            idempotent: c == Category::Read,
            // A program that is run may use the network.
            open_world: matches!(c, Category::Network | Category::Execute),
        }
    }
}

/// Corrects the hints of the named native tool where its category does not describe its behaviour.
pub type AdjustHints = fn(name: &str, hints: &mut Hints);

/// One entry of `tools/list`.
fn advertised(t: &ToolDef, adjust: AdjustHints) -> Value {
    let mut hints = Hints::of(t.category);
    if !t.is_dynamic() {
        adjust(&t.name, &mut hints);
    }
    json!({
        "name": t.name,
        "title": t.title,
        "description": t.description,
        "inputSchema": t.input_schema,
        "annotations": {
            "title": t.title,
            "readOnlyHint": hints.read_only,
            "destructiveHint": hints.destructive,
            "idempotentHint": hints.idempotent,
            "openWorldHint": hints.open_world,
        },
    })
}

/// A JSON-RPC id as text.
fn id_text(id: &Value) -> Option<String> {
    match id {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn supported_versions() -> Vec<&'static str> {
    std::iter::once(MODERN_VERSION)
        .chain(LEGACY_VERSIONS)
        .collect()
}

/// The server.
pub struct McpServer {
    registry: RegistryHandle,
    backend: Arc<dyn Backend>,
    sessions: SessionStore,
    name: String,
    version: String,
    instructions: String,
    hints: AdjustHints,
    code: Option<CodeFacade>,
    /// Catalog fingerprints of direct and code mode, computed on first use. They cover native tools only, which never
    /// change while the server runs.
    fingerprints: [OnceLock<String>; 2],
}

/// What a server needs to offer both modes.
pub struct CodeMode {
    /// The mode to start in.
    pub mode: McpMode,
    /// Server instructions in code mode (the constructor's instructions are those of direct mode).
    pub instructions: String,
    /// Description of the `search` tool.
    pub search_description: &'static str,
    /// Put before every workflow prompt in code mode, whose text names native tools.
    pub prompt_note: &'static str,
}

struct CodeFacade {
    mode: ModeCell,
    instructions: String,
    prompt_note: &'static str,
    /// `search` and the public `execute`, in the order code mode lists them.
    tools: Registry,
}

/// Largest serialised tool result; a larger one is refused after the tool ran.
pub const MAX_RESULT_BYTES: usize = 900 * 1024;

impl McpServer {
    /// Creates a server around a registry and a backend.
    pub fn new(
        registry: impl Into<RegistryHandle>,
        backend: Arc<dyn Backend>,
        name: &str,
        version: &str,
        instructions: &str,
    ) -> Self {
        Self {
            registry: registry.into(),
            backend,
            sessions: SessionStore::default(),
            name: name.to_owned(),
            version: version.to_owned(),
            instructions: instructions.to_owned(),
            hints: |_, _| {},
            code: None,
            fingerprints: Default::default(),
        }
    }

    /// Sets what corrects the hints that follow from a tool's category.
    #[must_use]
    pub fn with_hints(mut self, adjust: AdjustHints) -> Self {
        self.hints = adjust;
        self
    }

    /// Adds the public `search` and `execute` tools and the mode switch. The registry must hold the runtime tool
    /// [`EXECUTE_TOOL`]; it stays the canonical definition that `action: "run"` runs.
    pub fn with_code_mode(mut self, code: CodeMode) -> Result<Self, String> {
        let registry = self.registry.load();
        let run = registry
            .tool(EXECUTE_TOOL)
            .ok_or_else(|| format!("the registry has no {EXECUTE_TOOL} tool"))?;
        let tools = vec![
            ToolDef {
                name: SEARCH_TOOL.into(),
                title: "Search tools".into(),
                description: code.search_description.into(),
                input_schema: facade::search_schema(),
                category: Category::Read,
            },
            ToolDef {
                name: EXECUTE_TOOL.into(),
                title: run.title.clone(),
                description: run.description.clone(),
                input_schema: facade::execute_schema(&run.input_schema),
                category: run.category,
            },
        ];
        self.code = Some(CodeFacade {
            mode: ModeCell::new(code.mode),
            instructions: code.instructions,
            prompt_note: code.prompt_note,
            tools: Registry::new(tools, Vec::new())?,
        });
        Ok(self)
    }

    /// The effective mode (direct for a server without the facade).
    pub fn mode(&self) -> McpMode {
        self.code.as_ref().map_or(McpMode::Direct, |c| c.mode.get())
    }

    /// Switches the mode. Requests admitted afterwards see it; legacy sessions keep the one they started with, and
    /// nothing running is interrupted. No effect on a server without the facade.
    pub fn set_mode(&self, mode: McpMode) {
        if let Some(c) = &self.code {
            c.mode.set(mode);
        }
    }

    /// Number of tools a full-access client is offered in the effective mode.
    pub fn public_tool_count(&self) -> usize {
        match (&self.code, self.mode()) {
            (Some(c), McpMode::Code) => c.tools.tools().count(),
            _ => self.registry.load().tools().count(),
        }
    }

    /// Legacy sessions still pinned to another mode; they change when the client reconnects.
    pub fn stale_sessions(&self) -> usize {
        self.sessions.pinned_elsewhere(self.mode())
    }

    fn instructions_for(&self, mode: McpMode) -> &str {
        match (&self.code, mode) {
            (Some(c), McpMode::Code) => &c.instructions,
            _ => &self.instructions,
        }
    }

    /// The `tools/list` entries of `mode`; `shown` filters the native tools (code mode lists the two facade tools only).
    fn advertised_tools<'a>(
        &self,
        mode: McpMode,
        native: impl Iterator<Item = &'a ToolDef>,
        shown: impl Fn(&ToolDef) -> bool,
    ) -> Vec<Value> {
        match (&self.code, mode) {
            (Some(c), McpMode::Code) => {
                c.tools.tools().map(|t| advertised(t, self.hints)).collect()
            }
            (code, _) => native
                .filter(|t| shown(t))
                .map(|t| {
                    let public = code
                        .as_ref()
                        .filter(|_| t.name == EXECUTE_TOOL)
                        .and_then(|c| c.tools.tool(EXECUTE_TOOL));
                    advertised(public.unwrap_or(t), self.hints)
                })
                .collect(),
        }
    }

    /// Identifies what a client that caches the catalog of `mode` holds: every public native tool definition, whatever
    /// the caller's scopes, and the server instructions. The server version and dynamic tools are not part of it, so a
    /// dynamic publication never makes a client's knowledge of the native tools look out of date.
    pub fn catalog_fingerprint(&self, mode: McpMode) -> &str {
        self.fingerprints[usize::from(mode == McpMode::Code)].get_or_init(|| {
            let registry = self.registry.load();
            let catalog = json!([
                self.advertised_tools(mode, registry.native_tools(), |_| true),
                self.instructions_for(mode)
            ]);
            Sha256::digest(catalog.to_string().as_bytes()).iter().fold(
                String::with_capacity(64),
                |mut hex, b| {
                    let _ = write!(hex, "{b:02x}");
                    hex
                },
            )
        })
    }

    /// Protocol revisions this server speaks, newest first.
    pub fn supported_versions(&self) -> Vec<&'static str> {
        supported_versions()
    }

    /// The canonical tool a `tools/call` with these `params` runs: `execute` with action "call" stands for the tool it
    /// names. `None` when the call names no tool; dispatching it reports what is wrong.
    pub fn call_target(&self, mut params: Value) -> Option<String> {
        let Value::String(name) = params.get_mut("name")?.take() else {
            return None;
        };
        if self.code.is_none() || name != EXECUTE_TOOL {
            return Some(name);
        }
        let args = params
            .get_mut("arguments")
            .map_or_else(|| json!({}), Value::take);
        match facade::resolve_execute(args).ok()? {
            Execute::Run(_) => Some(name),
            Execute::Call { tool, .. } => Some(tool),
        }
    }

    /// The registry snapshot in effect.
    pub fn registry(&self) -> Arc<Registry> {
        self.registry.load()
    }

    /// The shared registry, to publish dynamic tools into.
    pub fn registry_handle(&self) -> RegistryHandle {
        self.registry.clone()
    }

    /// Terminates a legacy session (HTTP DELETE). Returns whether it existed for this principal.
    pub fn end_session(&self, id: &str, caller: &str) -> bool {
        self.sessions.end(id, caller)
    }

    /// Ends every session of one principal (for example when the transport that authenticated it is switched off).
    pub fn end_sessions_for(&self, caller: &str) -> usize {
        self.sessions.end_all_for(caller)
    }

    /// The principal of every live session, once per session.
    pub fn session_owners(&self) -> Vec<String> {
        self.sessions.owners()
    }

    fn capabilities(&self) -> Value {
        let registry = self.registry.load();
        let mut c = Map::new();
        if registry.has_tools() {
            c.insert("tools".into(), json!({"listChanged": false}));
        }
        if registry.has_resources() {
            c.insert(
                "resources".into(),
                json!({"subscribe": false, "listChanged": false}),
            );
        }
        if registry.has_prompts() {
            c.insert("prompts".into(), json!({"listChanged": false}));
        }
        if registry.has_completions() {
            c.insert("completions".into(), json!({}));
        }
        Value::Object(c)
    }

    /// Capabilities for `server/discover`: the base set plus the Tasks extension when tasks are really available.
    fn discover_capabilities(&self) -> Value {
        let mut c = self.capabilities();
        if self.backend.supports_tasks()
            && let Some(o) = c.as_object_mut()
        {
            o.insert("extensions".into(), json!({ TASKS_EXTENSION: {} }));
        }
        c
    }

    /// Handles one raw message.
    pub async fn handle(&self, ing: &Ingress<'_>, raw: &[u8]) -> Reply {
        if raw.len() > MAX_REQUEST_BYTES {
            return err(
                413,
                Value::Null,
                -32600,
                "request exceeds the size limit",
                None,
            );
        }
        let Ok(value) = serde_json::from_slice::<Value>(raw) else {
            return err(400, Value::Null, -32700, "parse error", None);
        };
        let Value::Object(obj) = value else {
            let msg = if value.is_array() {
                "batch requests are not supported"
            } else {
                "invalid request"
            };
            return err(400, Value::Null, -32600, msg, None);
        };
        let id = obj.get("id").cloned();
        let id_ok = matches!(id, None | Some(Value::String(_)) | Some(Value::Number(_)));
        if obj.get("jsonrpc") != Some(&json!("2.0")) || !id_ok {
            return err(400, Value::Null, -32600, "invalid request", None);
        }
        let Some(method) = obj.get("method").and_then(Value::as_str) else {
            // A client "response" to a server request: this server never sends requests, so it is ignored.
            return Reply {
                status: 202,
                body: None,
                session_id: None,
            };
        };
        let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));
        if !params.is_object() {
            return err(
                400,
                id.unwrap_or(Value::Null),
                -32602,
                "params must be an object",
                None,
            );
        }
        let Some(id) = id else {
            return self.notification(ing, method, &params);
        };
        let reply = self.request(ing, id, method, &params).await;
        if matches!(method, "initialize" | "server/discover" | "tools/list") {
            let refused = reply
                .body
                .as_ref()
                .and_then(|b| b.pointer("/error/code"))
                .and_then(Value::as_i64);
            self.backend.catalog_requested(ing.caller, method, refused);
        }
        reply
    }

    fn notification(&self, ing: &Ingress<'_>, method: &str, params: &Value) -> Reply {
        // Request ids are unique within one session only, so a cancellation without a session names nothing.
        if method == "notifications/cancelled"
            && let Some(s) = ing.session
            && self.sessions.touch(s, ing.caller).is_ok()
            && let Some(id) = params.get("requestId").and_then(id_text)
        {
            self.backend.request_cancelled(ing.caller, s, &id);
        }
        if method == "notifications/initialized"
            && let Some(s) = ing.session
            && self.sessions.mark_initialized(s, ing.caller).is_err()
        {
            return err(404, Value::Null, -32001, "unknown session", None);
        }
        Reply {
            status: 202,
            body: None,
            session_id: None,
        }
    }

    async fn request(&self, ing: &Ingress<'_>, id: Value, method: &str, params: &Value) -> Reply {
        if method == "initialize" {
            return self.initialize(ing, id, params);
        }
        let meta = params.get("_meta").and_then(Value::as_object);
        let meta_version = meta
            .and_then(|m| m.get(META_VERSION))
            .and_then(Value::as_str);
        // Read once: everything this request lists, calls and describes agrees on one mode.
        let mut mode = self.mode();
        let era = if meta_version.is_some() {
            if let Some(r) =
                self.check_modern(ing, &id, method, params, meta_version.unwrap_or_default())
            {
                return r;
            }
            Era::Modern
        } else if method == "server/discover" {
            Era::Modern // discovery is the era-neutral entry point
        } else {
            match self.legacy_session(ing, &id) {
                Ok(pinned) => {
                    mode = pinned;
                    Era::Legacy
                }
                Err(r) => return r,
            }
        };
        let ctx = CallCtx {
            caller: ing.caller.to_owned(),
            transport: ing.transport.to_owned(),
            era,
            request_id: id_text(&id).unwrap_or_default(),
            scopes: ing.scopes.map(<[Category]>::to_vec),
            session: if era == Era::Legacy && ing.session.is_some() {
                ing.session.map(str::to_owned)
            } else if CONVERSATION_STAMP_INGRESSES.contains(&ing.transport) {
                // A stateless (modern era) provider connector sends no `Mcp-Session-Id`, but ChatGPT (not the model)
                // stamps each tool call with an opaque conversation id. On an ingress that the owner's own credential
                // authenticates it stands in for the MCP session; sessionful providers keep using `Mcp-Session-Id`.
                meta.and_then(|m| m.get("openai/session"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty() && v.len() <= 256)
                    .map(|v| format!("openai:{v}"))
            } else {
                None
            },
            tasks: era == Era::Modern && declares_tasks(meta),
            mode,
        };
        let not_found = |id: Value| {
            err(
                if era == Era::Modern { 404 } else { 200 },
                id,
                -32601,
                "method not found",
                None,
            )
        };
        // Loaded once: listing, lookup, validation and execution of this request see the same definitions.
        let registry = self.registry.load();
        match method {
            "ping" => ok(id, with_type(json!({}), era)),
            "server/discover" => self.discover(id, mode),
            "tools/list" if registry.has_tools() => {
                self.tools_list(&ctx, id, params, era, mode, &registry)
            }
            "prompts/list" if registry.has_prompts() => {
                self.prompts_list(&ctx, id, params, era, &registry)
            }
            "prompts/get" if registry.has_prompts() => {
                self.prompts_get(&ctx, id, params, era, mode, &registry)
                    .await
            }
            "tasks/get" | "tasks/update" | "tasks/cancel"
                if era == Era::Modern && self.backend.supports_tasks() =>
            {
                self.tasks_method(&ctx, id, method, params).await
            }
            "tools/call" if registry.has_tools() => {
                self.tools_call(&ctx, id, params, era, mode, &registry)
                    .await
            }
            "resources/list" if registry.has_resources() => {
                if let Some(r) = bad_cursor(&id, params) {
                    return r;
                }
                // Resources need the `read` scope; a credential without it sees none, like it sees no tools it may not call.
                let mut list: Vec<Value> = if ctx.allows(Category::Read) {
                    registry
                        .resources()
                        .iter()
                        .map(|r| json!({"uri": r.uri, "name": r.name, "description": r.description, "mimeType": r.mime_type}))
                        .collect()
                } else {
                    Vec::new()
                };
                if ctx.allows(Category::Read) {
                    list.extend(self.backend.dynamic_resources(&ctx));
                }
                ok(id, cacheable(json!({"resources": list}), era))
            }
            "resources/templates/list" if registry.has_resources() => {
                if let Some(r) = bad_cursor(&id, params) {
                    return r;
                }
                let mut list: Vec<Value> = if ctx.allows(Category::Read) {
                    registry
                        .resource_templates()
                        .map(|t| json!({"uriTemplate": t.uri_template, "name": t.name, "description": t.description, "mimeType": t.mime_type}))
                        .collect()
                } else {
                    Vec::new()
                };
                if ctx.allows(Category::Read) {
                    list.extend(self.backend.dynamic_templates(&ctx));
                }
                ok(id, cacheable(json!({"resourceTemplates": list}), era))
            }
            "resources/read" if registry.has_resources() => {
                self.resources_read(&ctx, id, params, era, &registry).await
            }
            "completion/complete" if registry.has_completions() => {
                self.completion_complete(&ctx, id, params, era, &registry)
            }
            _ => not_found(id),
        }
    }

    fn initialize(&self, ing: &Ingress<'_>, id: Value, params: &Value) -> Reply {
        let requested = params.get("protocolVersion").and_then(Value::as_str);
        if requested.is_none() {
            return err(400, id, -32602, "protocolVersion is required", None);
        }
        // Echo the client's version when it is one we serve; otherwise offer our newest legacy revision.
        let version = requested
            .filter(|v| LEGACY_VERSIONS.contains(v))
            .unwrap_or(LEGACY_VERSIONS[0]);
        let mode = self.mode();
        let session = self.sessions.create(ing.caller, mode);
        let mut reply = ok(
            id,
            json!({
                "protocolVersion": version,
                "capabilities": self.capabilities(),
                "serverInfo": {"name": self.name, "version": self.version},
                "instructions": self.instructions_for(mode),
            }),
        );
        reply.session_id = Some(session);
        reply
    }

    fn legacy_session(&self, ing: &Ingress<'_>, id: &Value) -> Result<McpMode, Reply> {
        if let Some(v) = ing.headers.protocol_version
            && ing.require_mirrored_headers
            && !supported_versions().contains(&v)
        {
            return Err(unsupported_version(id.clone(), v));
        }
        let Some(s) = ing.session else {
            return Err(err(
                400,
                id.clone(),
                -32600,
                "Mcp-Session-Id is required; send initialize first",
                None,
            ));
        };
        match self.sessions.touch(s, ing.caller) {
            Ok(mode) => Ok(mode),
            Err(SessionError::Unknown) => Err(err(
                404,
                id.clone(),
                -32001,
                "unknown or expired session",
                None,
            )),
            Err(SessionError::NotInitialized) => Err(err(
                400,
                id.clone(),
                -32600,
                "session is not initialized; send notifications/initialized",
                None,
            )),
        }
    }

    fn check_modern(
        &self,
        ing: &Ingress<'_>,
        id: &Value,
        method: &str,
        params: &Value,
        version: &str,
    ) -> Option<Reply> {
        if version != MODERN_VERSION {
            return Some(unsupported_version(id.clone(), version));
        }
        let mismatch = |what: &str| {
            err(
                400,
                id.clone(),
                -32020,
                &format!("{what} header is missing or does not match the request body"),
                None,
            )
        };
        if let Some(h) = ing.headers.protocol_version
            && h != version
        {
            return Some(mismatch("MCP-Protocol-Version"));
        }
        match ing.headers.method {
            Some(h) if h != method => return Some(mismatch("Mcp-Method")),
            None if ing.require_mirrored_headers => return Some(mismatch("Mcp-Method")),
            _ => {}
        }
        let (key, required) = match method {
            "tools/call" | "prompts/get" => ("name", true),
            "resources/read" => ("uri", true),
            "tasks/get" | "tasks/update" | "tasks/cancel" => ("taskId", false),
            _ => return None,
        };
        let expected = params.get(key).and_then(Value::as_str);
        let matches = match ing.headers.name {
            Some(h) => header_text(h).is_some_and(|h| expected == Some(&*h)),
            // A body without a name gets the error that says so.
            None => !(required && ing.require_mirrored_headers && expected.is_some()),
        };
        (!matches).then(|| mismatch("Mcp-Name"))
    }

    fn discover(&self, id: Value, mode: McpMode) -> Reply {
        ok(
            id,
            json!({
                "resultType": "complete",
                "supportedVersions": supported_versions(),
                "capabilities": self.discover_capabilities(),
                "_meta": { META_SERVER_INFO: {"name": self.name, "version": self.version} },
                "instructions": self.instructions_for(mode),
                "ttlMs": 60_000,
                "cacheScope": "private",
            }),
        )
    }

    fn tools_list(
        &self,
        ctx: &CallCtx,
        id: Value,
        params: &Value,
        era: Era,
        mode: McpMode,
        registry: &Registry,
    ) -> Reply {
        if let Some(r) = bad_cursor(&id, params) {
            return r;
        }
        let shown = |t: &ToolDef| {
            ctx.allows(t.category) && self.backend.discoverable(ctx, t, Surface::List)
        };
        // A credential with any scope needs both code-mode tools: `execute` with action "call" reaches the tools of
        // its scopes, and what that call may do is decided by the tool it names.
        let tools = if mode == McpMode::Code
            && self.code.is_some()
            && ctx.scopes.as_ref().is_some_and(Vec::is_empty)
        {
            Vec::new()
        } else {
            self.advertised_tools(mode, registry.tools(), shown)
        };
        self.backend
            .tools_listed(ctx, self.catalog_fingerprint(mode));
        ok(id, cacheable(json!({"tools": tools}), era))
    }

    fn prompts_list(
        &self,
        ctx: &CallCtx,
        id: Value,
        params: &Value,
        era: Era,
        registry: &Registry,
    ) -> Reply {
        if let Some(r) = bad_cursor(&id, params) {
            return r;
        }
        // Prompts are text for the person's model; a credential that may not read gets an empty list rather than an
        // error, like a tool list filtered to nothing.
        let mut prompts: Vec<Value> = if ctx.allows(Category::Read) {
            registry
                .prompts()
                .map(|p| {
                    let mut v = json!({"name": p.name, "title": p.title, "description": p.description});
                    if !p.arguments.is_empty() {
                        v["arguments"] = p
                            .arguments
                            .iter()
                            .map(|a| json!({"name": a.name, "description": a.description, "required": a.required}))
                            .collect();
                    }
                    v
                })
                .collect()
        } else {
            Vec::new()
        };
        if ctx.allows(Category::Read) {
            prompts.extend(self.backend.dynamic_prompts(ctx));
        }
        ok(id, cacheable(json!({"prompts": prompts}), era))
    }

    async fn prompts_get(
        &self,
        ctx: &CallCtx,
        id: Value,
        params: &Value,
        era: Era,
        mode: McpMode,
        registry: &Registry,
    ) -> Reply {
        let Some(name) = params.get("name").and_then(Value::as_str) else {
            return err(200, id, -32602, "name is required", None);
        };
        if !ctx.allows(Category::Read) {
            return err(
                200,
                id,
                -32603,
                "Forbidden: this credential may not read prompts",
                None,
            );
        }
        let args = match params.get("arguments") {
            None | Some(Value::Null) => Map::new(),
            Some(Value::Object(o)) => o.clone(),
            Some(_) => return err(200, id, -32602, "arguments must be an object", None),
        };
        let rendered = match registry.prompt(name) {
            Some(def) => {
                if let Err(m) = def.check_arguments(&args) {
                    return err(200, id, -32602, &format!("invalid arguments: {m}"), None);
                }
                self.backend.get_prompt(ctx, def, &args).await
            }
            None => match self.backend.get_dynamic_prompt(ctx, name, &args).await {
                Some(rendered) => rendered,
                None => return err(200, id, -32602, "unknown prompt", None),
            },
        };
        match rendered {
            Ok(mut out) => {
                if let Some(c) = self.code.as_ref().filter(|_| mode == McpMode::Code)
                    && let Some(Value::String(text)) = out
                        .messages
                        .first_mut()
                        .and_then(|m| m.pointer_mut("/content/text"))
                {
                    text.insert_str(0, &format!("{}\n\n", c.prompt_note.trim_end()));
                }
                let r = json!({"description": out.description, "messages": out.messages});
                // A prompt is bounded text; one that is not would be a catalogue bug, so it is refused, not truncated.
                if serde_json::to_vec(&r).map_or(usize::MAX, |v| v.len()) > MAX_RESULT_BYTES {
                    return err(
                        200,
                        id,
                        -32603,
                        "PayloadTooLarge: prompt exceeds the size limit",
                        None,
                    );
                }
                ok(id, with_type(r, era))
            }
            Err(f) => err(200, id, -32603, &format!("{}: {}", f.code, f.message), None),
        }
    }

    /// The `search` tool: reads definitions of the canonical registry the caller may discover; runs nothing.
    fn search(
        &self,
        ctx: &CallCtx,
        id: Value,
        args: &Value,
        era: Era,
        tools: &Registry,
        registry: &Registry,
    ) -> Reply {
        if let Err(m) = tools.validate(SEARCH_TOOL, args) {
            return err(200, id, -32602, &format!("invalid arguments: {m}"), None);
        }
        if let Err(f) = self.backend.admit_discovery(ctx) {
            return ok(id, with_type(failure_result(&f), era));
        }
        let empty = Map::new();
        let query = SearchQuery::new(args.as_object().unwrap_or(&empty));
        let visible = registry.tools().filter(|t| {
            ctx.allows(t.category) && self.backend.discoverable(ctx, t, Surface::Search)
        });
        let (text, structured) = facade::search(&query, visible);
        ok(
            id,
            with_type(
                bounded(
                    json!({"content": [{"type": "text", "text": text}], "structuredContent": structured, "isError": false}),
                ),
                era,
            ),
        )
    }

    async fn tools_call(
        &self,
        ctx: &CallCtx,
        id: Value,
        params: &Value,
        era: Era,
        mode: McpMode,
        registry: &Registry,
    ) -> Reply {
        let Some(mut name) = params.get("name").and_then(Value::as_str) else {
            return err(200, id, -32602, "name is required", None);
        };
        let mut args = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        if !args.is_object() {
            return err(200, id, -32602, "arguments must be an object", None);
        }
        // The facade is resolved first, so scopes, validation and every later gate see the canonical tool only.
        let target;
        if let Some(c) = &self.code {
            match name {
                EXECUTE_TOOL => match facade::resolve_execute(args) {
                    Ok(Execute::Run(a)) => args = a,
                    Ok(Execute::Call { tool, args: a }) => {
                        target = tool;
                        name = &target;
                        args = a;
                    }
                    Err(m) => {
                        return err(200, id, -32602, &format!("invalid arguments: {m}"), None);
                    }
                },
                SEARCH_TOOL if mode == McpMode::Code => {
                    return self.search(ctx, id, &args, era, &c.tools, registry);
                }
                _ if mode == McpMode::Code => {
                    return err(
                        200,
                        id,
                        -32602,
                        "unknown tool: this server is in code mode; call tools through execute with action \"call\" (reconnect if your tool list is old)",
                        None,
                    );
                }
                _ => {}
            }
        }
        let Some(tool) = registry.tool(name) else {
            return err(200, id, -32602, "unknown tool", None);
        };
        if !ctx.allows(tool.category) {
            let refused = self
                .backend
                .refused_call(ctx, tool, ErrorCode::ApprovalDenied)
                .err()
                .unwrap_or_else(|| ToolFailure {
                    code: "Forbidden".into(),
                    message: format!(
                        "this credential may not use {} tools",
                        tool.category.as_str()
                    ),
                });
            return ok(id, with_type(failure_result(&refused), era));
        }
        self.backend.normalize_args(name, &mut args);
        if let Err(m) = registry.validate(name, &args) {
            if let Err(f) = self
                .backend
                .refused_call(ctx, tool, ErrorCode::InvalidRequest)
            {
                return ok(id, with_type(failure_result(&f), era));
            }
            return err(200, id, -32602, &format!("invalid arguments: {m}"), None);
        }
        let mut task_handle = None;
        let result = match self.backend.call_tool(ctx, tool, args).await {
            Ok(out) => {
                if ctx.tasks {
                    task_handle = out.task.clone();
                }
                let mut r = json!({"content": out.content, "isError": out.is_error});
                if let Some(s) = out.structured {
                    r["structuredContent"] = s;
                }
                r
            }
            Err(f) => failure_result(&f),
        };
        if let Some(Value::Object(mut t)) = task_handle {
            // Only a client that declared the extension reaches this branch; the handle replaces the standard result.
            t.insert("resultType".into(), json!("task"));
            return ok(id, Value::Object(t));
        }
        ok(id, with_type(bounded(result), era))
    }

    async fn tasks_method(&self, ctx: &CallCtx, id: Value, method: &str, params: &Value) -> Reply {
        if !ctx.tasks {
            return err(
                400,
                id,
                -32021,
                "Missing required client capability",
                Some(json!({"requiredCapabilities": {"extensions": {TASKS_EXTENSION: {}}}})),
            );
        }
        let Some(task_id) = params
            .get("taskId")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty() && t.len() <= 128)
        else {
            return err(200, id, -32602, "taskId is required", None);
        };
        let op = match method {
            "tasks/get" => TaskOp::Get,
            "tasks/update" => TaskOp::Update,
            _ => TaskOp::Cancel,
        };
        match self.backend.task_op(ctx, op, task_id).await {
            Ok(v) => {
                let mut r = if op == TaskOp::Get { v } else { json!({}) };
                if let Some(o) = r.as_object_mut() {
                    o.insert("resultType".into(), json!("complete"));
                }
                ok(id, r)
            }
            // Unknown and foreign tasks are indistinguishable by design.
            Err(f) if f.code == "InvalidRequest" => err(200, id, -32602, "unknown task", None),
            Err(f) => err(200, id, -32603, &format!("{}: {}", f.code, f.message), None),
        }
    }

    async fn resources_read(
        &self,
        ctx: &CallCtx,
        id: Value,
        params: &Value,
        era: Era,
        registry: &Registry,
    ) -> Reply {
        let Some(uri) = params.get("uri").and_then(Value::as_str) else {
            return err(200, id, -32602, "uri is required", None);
        };
        if !ctx.allows(Category::Read) {
            return err(
                200,
                id,
                -32603,
                "Forbidden: this credential may not read resources",
                None,
            );
        }
        // `-32002` before 2026-07-28, `-32602` afterwards.
        let not_found = |id: Value| {
            let code = if era == Era::Legacy { -32002 } else { -32602 };
            err(
                200,
                id,
                code,
                "resource not found",
                Some(json!({"uri": uri})),
            )
        };
        if registry.match_resource(uri).is_none() && !self.backend.has_dynamic_resource(ctx, uri) {
            return not_found(id);
        }
        match self.backend.read_resource(ctx, uri).await {
            Ok(contents) => ok(id, cacheable(json!({"contents": contents}), era)),
            // An unknown, expired and another caller's object all fail as InvalidRequest in the backing store and must
            // look the same here.
            Err(f) if f.code == "InvalidRequest" => not_found(id),
            Err(f) => err(200, id, -32603, &format!("{}: {}", f.code, f.message), None),
        }
    }

    /// `completion/complete` for a resource template argument: bounded, read-only candidates the template itself offers.
    fn completion_complete(
        &self,
        ctx: &CallCtx,
        id: Value,
        params: &Value,
        era: Era,
        registry: &Registry,
    ) -> Reply {
        if !ctx.allows(Category::Read) {
            return err(
                200,
                id,
                -32603,
                "Forbidden: this credential may not read resources",
                None,
            );
        }
        let r = params.get("ref");
        let (Some("ref/resource"), Some(template)) = (
            r.and_then(|r| r.get("type")).and_then(Value::as_str),
            r.and_then(|r| r.get("uri")).and_then(Value::as_str),
        ) else {
            return err(200, id, -32602, "only ref/resource can be completed", None);
        };
        let arg = params.get("argument");
        let (Some(name), Some(typed)) = (
            arg.and_then(|a| a.get("name")).and_then(Value::as_str),
            arg.and_then(|a| a.get("value")).and_then(Value::as_str),
        ) else {
            return err(
                200,
                id,
                -32602,
                "argument name and value are required",
                None,
            );
        };
        if typed.len() > MAX_COMPLETION_INPUT_BYTES {
            return err(200, id, -32602, "argument value is too long", None);
        }
        let mut values = registry
            .resource_template(template)
            .and_then(|t| t.completer)
            .map(|f| f(name, typed))
            .unwrap_or_default();
        values.sort();
        values.dedup();
        let total = values.len();
        values.truncate(MAX_COMPLETION_VALUES);
        let has_more = total > values.len();
        ok(
            id,
            with_type(
                json!({"completion": {"values": values, "total": total, "hasMore": has_more}}),
                era,
            ),
        )
    }
}

/// Whether per-request capabilities declare the Tasks extension.
fn declares_tasks(meta: Option<&Map<String, Value>>) -> bool {
    meta.and_then(|m| m.get(crate::META_CAPABILITIES))
        .and_then(|c| c.get("extensions"))
        .and_then(|e| e.get(TASKS_EXTENSION))
        .is_some_and(Value::is_object)
}

/// At most this many completion candidates are returned (the specification's own cap).
const MAX_COMPLETION_VALUES: usize = 100;
/// Longest accepted partially typed value, in bytes.
const MAX_COMPLETION_INPUT_BYTES: usize = 256;

const TASKS_EXTENSION: &str = "io.modelcontextprotocol/tasks";

fn failure_result(f: &ToolFailure) -> Value {
    json!({
        "content": [{"type": "text", "text": format!("{}: {}", f.code, f.message)}],
        "structuredContent": {"error": {"code": f.code, "message": f.message}},
        "isError": true,
    })
}

fn with_type(mut v: Value, era: Era) -> Value {
    if era == Era::Modern
        && let Some(o) = v.as_object_mut()
    {
        o.insert("resultType".into(), json!("complete"));
    }
    v
}

/// [`with_type`] plus the caching hints the modern era requires on cacheable results. Everything here depends on the
/// credential (scope filtering, active workspace), so it is `private` and short-lived.
fn cacheable(v: Value, era: Era) -> Value {
    let mut v = with_type(v, era);
    if era == Era::Modern
        && let Some(o) = v.as_object_mut()
    {
        o.insert("ttlMs".into(), json!(60_000));
        o.insert("cacheScope".into(), json!("private"));
    }
    v
}

/// We never issue pagination cursors, so any supplied cursor is invalid.
fn bad_cursor(id: &Value, params: &Value) -> Option<Reply> {
    match params.get("cursor") {
        None | Some(Value::Null) => None,
        Some(_) => Some(err(200, id.clone(), -32602, "invalid cursor", None)),
    }
}
