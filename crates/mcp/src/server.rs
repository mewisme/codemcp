use crate::registry::{PromptDef, Registry, ToolDef};
use crate::session::{SessionError, SessionStore};
use crate::{LEGACY_VERSIONS, MAX_REQUEST_BYTES, META_SERVER_INFO, META_VERSION, MODERN_VERSION};
use codemcp_protocol::Category;
use serde_json::{Map, Value, json};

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

/// Where tool calls and resource reads are executed.
pub trait Backend: Send + Sync {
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
    /// Reject modern requests that omit `Mcp-Method` (true for HTTP, which must follow the spec strictly).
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

fn supported_versions() -> Vec<&'static str> {
    std::iter::once(MODERN_VERSION)
        .chain(LEGACY_VERSIONS)
        .collect()
}

/// The server.
pub struct McpServer {
    registry: Registry,
    backend: Arc<dyn Backend>,
    sessions: SessionStore,
    name: String,
    version: String,
    instructions: String,
}

const MAX_RESULT_BYTES: usize = 900 * 1024;

impl McpServer {
    /// Creates a server around a registry and a backend.
    pub fn new(
        registry: Registry,
        backend: Arc<dyn Backend>,
        name: &str,
        version: &str,
        instructions: &str,
    ) -> Self {
        Self {
            registry,
            backend,
            sessions: SessionStore::default(),
            name: name.to_owned(),
            version: version.to_owned(),
            instructions: instructions.to_owned(),
        }
    }

    /// Protocol revisions this server speaks, newest first.
    pub fn supported_versions(&self) -> Vec<&'static str> {
        supported_versions()
    }

    /// The registry (for diagnostics, e.g. effective tool count).
    pub fn registry(&self) -> &Registry {
        &self.registry
    }

    /// Terminates a legacy session (HTTP DELETE). Returns whether it existed for this principal.
    pub fn end_session(&self, id: &str, caller: &str) -> bool {
        self.sessions.end(id, caller)
    }

    /// Ends every session of one principal (for example when the transport that authenticated it is switched off).
    pub fn end_sessions_for(&self, caller: &str) -> usize {
        self.sessions.end_all_for(caller)
    }

    fn capabilities(&self) -> Value {
        let mut c = Map::new();
        if self.registry.has_tools() {
            c.insert("tools".into(), json!({"listChanged": false}));
        }
        if self.registry.has_resources() {
            c.insert(
                "resources".into(),
                json!({"subscribe": false, "listChanged": false}),
            );
        }
        if self.registry.has_prompts() {
            c.insert("prompts".into(), json!({"listChanged": false}));
        }
        if self.registry.has_completions() {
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
            return self.notification(ing, method);
        };
        self.request(ing, id, method, &params).await
    }

    fn notification(&self, ing: &Ingress<'_>, method: &str) -> Reply {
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
                Ok(()) => Era::Legacy,
                Err(r) => return r,
            }
        };
        let ctx = CallCtx {
            caller: ing.caller.to_owned(),
            transport: ing.transport.to_owned(),
            era,
            request_id: match &id {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            },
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
        match method {
            "ping" => ok(id, with_type(json!({}), era)),
            "server/discover" => self.discover(id),
            "tools/list" if self.registry.has_tools() => self.tools_list(&ctx, id, params, era),
            "prompts/list" if self.registry.has_prompts() => {
                self.prompts_list(&ctx, id, params, era)
            }
            "prompts/get" if self.registry.has_prompts() => {
                self.prompts_get(&ctx, id, params, era).await
            }
            "tasks/get" | "tasks/update" | "tasks/cancel"
                if era == Era::Modern && self.backend.supports_tasks() =>
            {
                self.tasks_method(&ctx, id, method, params).await
            }
            "tools/call" if self.registry.has_tools() => {
                self.tools_call(&ctx, id, params, era).await
            }
            "resources/list" if self.registry.has_resources() => {
                if let Some(r) = bad_cursor(&id, params) {
                    return r;
                }
                // Resources need the `read` scope; a credential without it sees none, like it sees no tools it may not call.
                let list: Vec<Value> = if ctx.allows(Category::Read) {
                    self.registry
                        .resources()
                        .iter()
                        .map(|r| json!({"uri": r.uri, "name": r.name, "description": r.description, "mimeType": r.mime_type}))
                        .collect()
                } else {
                    Vec::new()
                };
                ok(id, cacheable(json!({"resources": list}), era))
            }
            "resources/templates/list" if self.registry.has_resources() => {
                if let Some(r) = bad_cursor(&id, params) {
                    return r;
                }
                let list: Vec<Value> = if ctx.allows(Category::Read) {
                    self.registry
                        .resource_templates()
                        .map(|t| json!({"uriTemplate": t.uri_template, "name": t.name, "description": t.description, "mimeType": t.mime_type}))
                        .collect()
                } else {
                    Vec::new()
                };
                ok(id, cacheable(json!({"resourceTemplates": list}), era))
            }
            "resources/read" if self.registry.has_resources() => {
                self.resources_read(&ctx, id, params, era).await
            }
            "completion/complete" if self.registry.has_completions() => {
                self.completion_complete(&ctx, id, params, era)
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
        let session = self.sessions.create(ing.caller, version);
        let mut reply = ok(
            id,
            json!({
                "protocolVersion": version,
                "capabilities": self.capabilities(),
                "serverInfo": {"name": self.name, "version": self.version},
                "instructions": self.instructions,
            }),
        );
        reply.session_id = Some(session);
        reply
    }

    fn legacy_session(&self, ing: &Ingress<'_>, id: &Value) -> Result<(), Reply> {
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
            Ok(_) => Ok(()),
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
            return Some(err(
                400,
                id.clone(),
                -32022,
                "Unsupported protocol version",
                Some(json!({"supported": supported_versions(), "requested": version})),
            ));
        }
        let mismatch = |what: &str| {
            err(
                400,
                id.clone(),
                -32020,
                &format!("{what} header does not match the request body"),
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
        if let Some(h) = ing.headers.name
            && matches!(
                method,
                "tools/call"
                    | "prompts/get"
                    | "resources/read"
                    | "tasks/get"
                    | "tasks/update"
                    | "tasks/cancel"
            )
            && !h.starts_with("=?base64?")
        {
            let expected = params
                .get("name")
                .or_else(|| params.get("uri"))
                .or_else(|| params.get("taskId"))
                .and_then(Value::as_str);
            if expected != Some(h) {
                return Some(mismatch("Mcp-Name"));
            }
        }
        None
    }

    fn discover(&self, id: Value) -> Reply {
        ok(
            id,
            json!({
                "resultType": "complete",
                "supportedVersions": supported_versions(),
                "capabilities": self.discover_capabilities(),
                "_meta": { META_SERVER_INFO: {"name": self.name, "version": self.version} },
                "instructions": self.instructions,
                "ttlMs": 60_000,
                "cacheScope": "private",
            }),
        )
    }

    fn tools_list(&self, ctx: &CallCtx, id: Value, params: &Value, era: Era) -> Reply {
        if let Some(r) = bad_cursor(&id, params) {
            return r;
        }
        let tools: Vec<Value> = self
            .registry
            .tools()
            .filter(|t| ctx.allows(t.category))
            .map(|t| {
                json!({
                    "name": t.name,
                    "title": t.title,
                    "description": t.description,
                    "inputSchema": t.input_schema,
                    "annotations": {
                        "title": t.title,
                        "readOnlyHint": t.category == Category::Read,
                        "destructiveHint": matches!(t.category, Category::Write | Category::Execute),
                        "idempotentHint": t.category == Category::Read,
                        "openWorldHint": matches!(t.category, Category::Network),
                    },
                })
            })
            .collect();
        ok(id, cacheable(json!({"tools": tools}), era))
    }

    fn prompts_list(&self, ctx: &CallCtx, id: Value, params: &Value, era: Era) -> Reply {
        if let Some(r) = bad_cursor(&id, params) {
            return r;
        }
        // Prompts are text for the person's model; a credential that may not read gets an empty list rather than an
        // error, like a tool list filtered to nothing.
        let prompts: Vec<Value> = if ctx.allows(Category::Read) {
            self.registry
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
        ok(id, cacheable(json!({"prompts": prompts}), era))
    }

    async fn prompts_get(&self, ctx: &CallCtx, id: Value, params: &Value, era: Era) -> Reply {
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
        let Some(def) = self.registry.prompt(name) else {
            return err(200, id, -32602, "unknown prompt", None);
        };
        let args = match params.get("arguments") {
            None | Some(Value::Null) => Map::new(),
            Some(Value::Object(o)) => o.clone(),
            Some(_) => return err(200, id, -32602, "arguments must be an object", None),
        };
        if let Err(m) = def.check_arguments(&args) {
            return err(200, id, -32602, &format!("invalid arguments: {m}"), None);
        }
        match self.backend.get_prompt(ctx, def, &args).await {
            Ok(out) => {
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

    async fn tools_call(&self, ctx: &CallCtx, id: Value, params: &Value, era: Era) -> Reply {
        let Some(name) = params.get("name").and_then(Value::as_str) else {
            return err(200, id, -32602, "name is required", None);
        };
        let Some(tool) = self.registry.tool(name) else {
            return err(200, id, -32602, "unknown tool", None);
        };
        if !ctx.allows(tool.category) {
            return ok(
                id,
                with_type(
                    failure_result(&ToolFailure {
                        code: "Forbidden".into(),
                        message: format!(
                            "this credential may not use {} tools",
                            tool.category.as_str()
                        ),
                    }),
                    era,
                ),
            );
        }
        let mut args = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        if !args.is_object() {
            return err(200, id, -32602, "arguments must be an object", None);
        }
        self.backend.normalize_args(name, &mut args);
        if let Err(m) = self.registry.validate(name, &args) {
            return err(200, id, -32602, &format!("invalid arguments: {m}"), None);
        }
        let mut task_handle = None;
        let result = match self.backend.call_tool(ctx, tool, args).await {
            Ok(out) => {
                if ctx.tasks {
                    task_handle = out.task.clone();
                }
                let mut r = json!({"content": out.content, "isError": false});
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
        let result =
            if serde_json::to_vec(&result).map_or(usize::MAX, |v| v.len()) > MAX_RESULT_BYTES {
                failure_result(&ToolFailure {
                    code: "PayloadTooLarge".into(),
                    message: "tool result exceeds the size limit".into(),
                })
            } else {
                result
            };
        ok(id, with_type(result, era))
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

    async fn resources_read(&self, ctx: &CallCtx, id: Value, params: &Value, era: Era) -> Reply {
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
        if self.registry.match_resource(uri).is_none() {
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
    fn completion_complete(&self, ctx: &CallCtx, id: Value, params: &Value, era: Era) -> Reply {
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
        let mut values = self
            .registry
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
