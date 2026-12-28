//! The connection: Discover-only lifecycle, bounded and cancellable requests, pagination and subscriptions.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use codemcp_oauth::{Resolve, SystemDns};
#[expect(deprecated)]
use rmcp::model::ListRootsResult;
use rmcp::model::{
    CacheScope, CallToolRequest, CallToolRequestParams, ClientCapabilities, ClientRequest,
    GetPromptRequest, GetPromptRequestParams, Implementation, InitializeRequestParams,
    ListPromptsRequest, ListResourceTemplatesRequest, ListResourcesRequest, ListRootsRequestMethod,
    ListToolsRequest, PaginatedRequestParams, ProtocolVersion, ReadResourceRequest,
    ReadResourceRequestParams, ResultType, ServerCapabilities, ServerResult, SubscriptionFilter,
};
use rmcp::service::{
    ClientCacheConfig, ClientInitializeError, ClientLifecycleMode, ClientServiceExt,
    NotificationContext, Peer, PeerRequestOptions, RequestContext, RequestHandle, RunningService,
};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::async_rw::AsyncRwTransport;
use rmcp::{ClientHandler, ErrorData, RoleClient, ServiceError};
use serde::Serialize;
use serde_json::{Map, Value};
use tokio::sync::{Semaphore, watch};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::error::Redactor;
use crate::oauth::TokenSource;
use crate::{
    CacheHint, CallResult, Limits, ListKind, PromptArg, PromptDesc, PromptResult, ResourceDesc,
    ResourceTemplateDesc, ToolDesc, TransportSpec, UpstreamError, http, stdio,
};

/// How long a cancellation notification may take to be written.
const CANCEL_GRACE: Duration = Duration::from_secs(1);
/// How long a server gets to exit after its input closed.
const EXIT_GRACE: Duration = Duration::from_secs(2);
/// Wait before an ended subscription is opened again. It doubles up to the maximum, and starts over once a subscription
/// held for a while: a server that ends every one at once is not asked in a tight loop. Calls are never retried.
const RELISTEN_MIN: Duration = Duration::from_millis(200);
const RELISTEN_MAX: Duration = Duration::from_secs(60);
const RELISTEN_HELD: Duration = Duration::from_secs(10);
/// Failed attempts in a row after which the connection says that it misses changes. It goes on trying.
const RELISTEN_QUIET: u32 = 5;

type Changes = Arc<watch::Sender<u64>>;

fn bump(changes: &watch::Sender<u64>) {
    changes.send_modify(|n| *n = n.wrapping_add(1));
}

struct Handler {
    changes: Changes,
}

// Refusing `roots/list` needs the deprecated types; the default handler would answer it with an empty list.
#[expect(deprecated)]
impl ClientHandler for Handler {
    fn get_info(&self) -> InitializeRequestParams {
        // No capabilities: roots, sampling and elicitation are not offered.
        InitializeRequestParams::new(
            ClientCapabilities::default(),
            Implementation::new("codemcp", env!("CARGO_PKG_VERSION")),
        )
    }

    async fn list_roots(
        &self,
        _: RequestContext<RoleClient>,
    ) -> Result<ListRootsResult, ErrorData> {
        Err(ErrorData::method_not_found::<ListRootsRequestMethod>())
    }

    async fn on_tool_list_changed(&self, _: NotificationContext<RoleClient>) {
        bump(&self.changes);
    }

    async fn on_prompt_list_changed(&self, _: NotificationContext<RoleClient>) {
        bump(&self.changes);
    }

    async fn on_resource_list_changed(&self, _: NotificationContext<RoleClient>) {
        bump(&self.changes);
    }
}

/// Cancels a request whose future was dropped.
struct InFlight(Option<RequestHandle<RoleClient>>);

impl InFlight {
    async fn cancel(&mut self, reason: &str) {
        if let Some(handle) = self.0.take() {
            let _ =
                tokio::time::timeout(CANCEL_GRACE, handle.cancel(Some(reason.to_owned()))).await;
        }
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            runtime.spawn(async move {
                let cancel = handle.cancel(Some("abandoned".to_owned()));
                let _ = tokio::time::timeout(CANCEL_GRACE, cancel).await;
            });
        }
    }
}

struct Page<T> {
    items: Vec<T>,
    next: Option<String>,
    ttl_ms: Option<u64>,
    scope: Option<CacheScope>,
    result_type: Option<ResultType>,
}

/// A live connection to one upstream server.
pub struct Connection {
    peer: Peer<RoleClient>,
    service: tokio::sync::Mutex<RunningService<RoleClient, Handler>>,
    process: Option<stdio::Guard>,
    stderr: stdio::Stderr,
    capabilities: ServerCapabilities,
    limits: Limits,
    permits: Semaphore,
    changes: Changes,
    /// The subscription ended and cannot be opened again for now.
    deaf: Arc<AtomicBool>,
    closed: CancellationToken,
    redactor: Arc<Redactor>,
    hints: Mutex<[Option<CacheHint>; 4]>,
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connection")
            .field("alive", &self.is_alive())
            .finish_non_exhaustive()
    }
}

impl Connection {
    /// Starts or reaches the server and performs `server/discover`. Nothing else is attempted if that fails.
    pub async fn connect(spec: TransportSpec, limits: Limits) -> Result<Self, UpstreamError> {
        Self::connect_with_dns(spec, limits, Arc::new(SystemDns)).await
    }

    /// [`Connection::connect`] with an injected DNS resolver for the HTTP address checks.
    pub async fn connect_with_dns(
        spec: TransportSpec,
        limits: Limits,
        dns: Arc<dyn Resolve>,
    ) -> Result<Self, UpstreamError> {
        Self::open(spec, limits, dns, None).await
    }

    /// Connects to an HTTP server authorizing every request with `tokens`, which must belong to that URL. A 401 is
    /// [`UpstreamError::AuthRequired`]; nothing is sent twice.
    pub async fn connect_with_tokens(
        spec: TransportSpec,
        limits: Limits,
        tokens: Arc<dyn TokenSource>,
    ) -> Result<Self, UpstreamError> {
        let TransportSpec::Http { url, headers, .. } = &spec else {
            return Err(UpstreamError::Blocked("tokens are for HTTP only".into()));
        };
        if url != tokens.resource() {
            return Err(UpstreamError::Blocked(
                "tokens were issued for another server".into(),
            ));
        }
        if headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("authorization"))
        {
            return Err(UpstreamError::Blocked(
                "an Authorization header conflicts with tokens".into(),
            ));
        }
        Self::open(spec, limits, Arc::new(SystemDns), Some(tokens)).await
    }

    async fn open(
        spec: TransportSpec,
        limits: Limits,
        dns: Arc<dyn Resolve>,
        tokens: Option<Arc<dyn TokenSource>>,
    ) -> Result<Self, UpstreamError> {
        let (changes, _) = watch::channel(0);
        let changes = Arc::new(changes);
        let handler = Handler {
            changes: changes.clone(),
        };
        let lifecycle = ClientLifecycleMode::Discover {
            preferred_versions: vec![ProtocolVersion::V_2026_07_28],
        };
        let deadline = Instant::now() + limits.connect_timeout;
        let timed_out = || UpstreamError::Timeout { sent: true };

        let (service, process, stderr, redactor) = match spec {
            TransportSpec::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                let redactor = Redactor::new(&env);
                let child = stdio::spawn(&command, &args, &env, &cwd)?;
                let transport = AsyncRwTransport::new_client(child.stdout, child.stdin)
                    .with_max_line_length(limits.max_response_bytes);
                let started = tokio::time::timeout_at(
                    deadline,
                    handler.serve_with_lifecycle(transport, lifecycle),
                )
                .await;
                let service = match started {
                    Ok(Ok(service)) => service,
                    failed => {
                        child.guard.shutdown(Duration::ZERO).await;
                        return Err(match failed {
                            Ok(Err(error)) => connect_error(&redactor, &error, &child.stderr),
                            _ => timed_out(),
                        });
                    }
                };
                (service, Some(child.guard), child.stderr, Arc::new(redactor))
            }
            TransportSpec::Http {
                url,
                headers,
                allow_loopback_http,
                allow_private_network,
            } => {
                let redactor = Arc::new(Redactor::new(&headers));
                let stderr = stdio::Stderr::default();
                let (endpoint, config) = tokio::time::timeout_at(
                    deadline,
                    http::endpoint(
                        &url,
                        &headers,
                        allow_loopback_http,
                        allow_private_network,
                        dns,
                        &limits,
                    ),
                )
                .await
                .map_err(|_| UpstreamError::Timeout { sent: false })??;
                let client = http::Client::new(endpoint, tokens, redactor.clone());
                let transport = StreamableHttpClientTransport::with_client(client, config);
                let service = tokio::time::timeout_at(
                    deadline,
                    handler.serve_with_lifecycle(transport, lifecycle),
                )
                .await
                .map_err(|_| timed_out())?
                .map_err(|error| connect_error(&redactor, &error, &stderr))?;
                (service, None, stderr, redactor)
            }
        };

        let peer = service.peer().clone();
        // The SDK caches list results by default; the registry owns freshness.
        peer.set_response_cache_config(ClientCacheConfig::disabled())
            .await;
        let capabilities = peer
            .peer_info()
            .map(|info| info.capabilities.clone())
            .ok_or_else(|| UpstreamError::Protocol("server sent no capabilities".into()))?;

        let connection = Self {
            peer,
            service: tokio::sync::Mutex::new(service),
            process,
            stderr,
            capabilities,
            limits,
            permits: Semaphore::new(limits.max_concurrent_calls.max(1)),
            changes,
            deaf: Arc::default(),
            closed: CancellationToken::new(),
            redactor,
            hints: Mutex::new([None; 4]),
        };
        connection.watch_exit();
        connection.subscribe().await;
        Ok(connection)
    }

    /// Reports process death through [`Connection::changes`].
    fn watch_exit(&self) {
        let Some(process) = &self.process else { return };
        let (exited, closed, changes) = (
            process.exited.clone(),
            self.closed.clone(),
            self.changes.clone(),
        );
        tokio::spawn(async move {
            tokio::select! {
                _ = closed.cancelled() => {}
                _ = exited.cancelled() => bump(&changes),
            }
        });
    }

    /// Opens `subscriptions/listen` for the list changes the server announces.
    async fn subscribe(&self) {
        let caps = &self.capabilities;
        let mut builder = SubscriptionFilter::builder();
        let mut wanted = false;
        if caps.tools.as_ref().and_then(|c| c.list_changed) == Some(true) {
            builder = builder.tools_list_changed();
            wanted = true;
        }
        if caps.prompts.as_ref().and_then(|c| c.list_changed) == Some(true) {
            builder = builder.prompts_list_changed();
            wanted = true;
        }
        if caps.resources.as_ref().and_then(|c| c.list_changed) == Some(true) {
            builder = builder.resources_list_changed();
            wanted = true;
        }
        if !wanted {
            return;
        }
        let filter = builder.build();
        let listen = self.peer.listen(filter.clone());
        let Ok(Ok(mut subscription)) =
            tokio::time::timeout(self.limits.connect_timeout, listen).await
        else {
            // A server that cannot be subscribed to is still usable; its lists are just not pushed.
            return;
        };
        let (peer, changes, closed, deaf) = (
            self.peer.clone(),
            self.changes.clone(),
            self.closed.clone(),
            self.deaf.clone(),
        );
        let ack_timeout = self.limits.connect_timeout;
        tokio::spawn(async move {
            let mut delay = RELISTEN_MIN;
            let mut opened = Instant::now();
            loop {
                let next = tokio::select! {
                    _ = closed.cancelled() => return,
                    next = subscription.next() => next,
                };
                if let Ok(Some(_)) = next {
                    bump(&changes);
                    continue;
                }
                // The stream ended. Open a new one; a change may have been missed.
                if opened.elapsed() >= RELISTEN_HELD {
                    delay = RELISTEN_MIN;
                }
                let mut failures = 0;
                subscription = loop {
                    if peer.is_transport_closed() {
                        bump(&changes);
                        return;
                    }
                    tokio::select! {
                        _ = closed.cancelled() => return,
                        _ = tokio::time::sleep(delay) => {}
                    }
                    delay = (delay * 2).min(RELISTEN_MAX);
                    if let Ok(Ok(again)) =
                        tokio::time::timeout(ack_timeout, peer.listen(filter.clone())).await
                    {
                        break again;
                    }
                    failures += 1;
                    if failures == RELISTEN_QUIET {
                        deaf.store(true, Ordering::Relaxed);
                        bump(&changes);
                    }
                };
                opened = Instant::now();
                deaf.store(false, Ordering::Relaxed);
                bump(&changes);
            }
        });
    }

    /// Whether requests can still be sent.
    pub fn is_alive(&self) -> bool {
        !self.closed.is_cancelled()
            && !self.peer.is_transport_closed()
            && self
                .process
                .as_ref()
                .is_none_or(|p| !p.exited.is_cancelled())
    }

    /// A counter that moves when a list changed or the server process died.
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.changes.subscribe()
    }

    /// Moves [`Connection::changes`], so that whoever watches it looks at the server again.
    pub fn recheck(&self) {
        bump(&self.changes);
    }

    /// The server announces list changes, but its subscription ended and cannot be opened again for now.
    pub fn misses_changes(&self) -> bool {
        self.deaf.load(Ordering::Relaxed)
    }

    /// Recent standard error of a STDIO server, bounded and with configured values removed.
    pub fn stderr_tail(&self) -> String {
        self.redactor.scrub(&self.stderr.text())
    }

    /// Cache metadata of the last complete listing of that kind.
    pub fn cache_hint(&self, kind: ListKind) -> Option<CacheHint> {
        self.hints.lock().unwrap_or_else(PoisonError::into_inner)[kind as usize]
    }

    /// Fails queued and in-flight requests, ends the server process tree and releases the transport. Idempotent.
    pub async fn close(&self) {
        self.closed.cancel();
        self.permits.close();
        let _ = self
            .service
            .lock()
            .await
            .close_with_timeout(EXIT_GRACE)
            .await;
        if let Some(process) = &self.process {
            process.shutdown(EXIT_GRACE).await;
        }
    }

    /// One request: at most one send, bounded by `deadline`, cancellable.
    async fn request(
        &self,
        request: ClientRequest,
        cancel: &CancellationToken,
        deadline: Instant,
    ) -> Result<ServerResult, UpstreamError> {
        let gone = || UpstreamError::Unavailable("connection closed".into());
        let _permit = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(UpstreamError::Cancelled { sent: false }),
            _ = tokio::time::sleep_until(deadline) => return Err(UpstreamError::Timeout { sent: false }),
            permit = self.permits.acquire() => permit.map_err(|_| gone())?,
        };
        if !self.is_alive() {
            return Err(gone());
        }
        // From here on the request may reach the server, even if queuing it is interrupted.
        let handle = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(UpstreamError::Cancelled { sent: true }),
            _ = tokio::time::sleep_until(deadline) => return Err(UpstreamError::Timeout { sent: true }),
            handle = self.peer.send_cancellable_request(request, PeerRequestOptions::no_options()) => {
                handle.map_err(|_| gone())?
            }
        };
        let mut pending = InFlight(Some(handle));
        let Some(handle) = pending.0.as_mut() else {
            return Err(gone());
        };
        let outcome = tokio::select! {
            biased;
            response = &mut handle.rx => Some(response),
            _ = cancel.cancelled() => None,
            _ = tokio::time::sleep_until(deadline) => None,
        };
        match outcome {
            Some(response) => {
                pending.0 = None;
                response
                    .unwrap_or(Err(ServiceError::TransportClosed))
                    .map_err(|e| self.redactor.after_send(e))
            }
            None => {
                let cancelled = cancel.is_cancelled();
                pending
                    .cancel(if cancelled { "cancelled" } else { "timeout" })
                    .await;
                Err(if cancelled {
                    UpstreamError::Cancelled { sent: true }
                } else {
                    UpstreamError::Timeout { sent: true }
                })
            }
        }
    }

    /// A request with the default deadline and no external cancellation.
    async fn simple(&self, request: ClientRequest) -> Result<ServerResult, UpstreamError> {
        let deadline = Instant::now() + self.limits.call_timeout;
        self.request(request, &CancellationToken::new(), deadline)
            .await
    }

    /// Walks every page of a listing under the page, entry and size bounds.
    async fn list<T: Serialize>(
        &self,
        kind: ListKind,
        make: impl Fn(PaginatedRequestParams) -> ClientRequest,
        page: impl Fn(ServerResult) -> Option<Page<T>>,
    ) -> Result<Vec<T>, UpstreamError> {
        let deadline = Instant::now() + self.limits.call_timeout;
        let cancel = CancellationToken::new();
        let total_budget = self.limits.max_response_bytes.saturating_mul(4);
        let mut items = Vec::new();
        let mut seen = HashSet::new();
        let mut cursor: Option<String> = None;
        let mut total = 0usize;
        let mut hint = CacheHint {
            ttl: None,
            private: false,
        };
        for _ in 0..self.limits.max_pages {
            let params = PaginatedRequestParams::default().with_cursor(cursor.take());
            let result = self.request(make(params), &cancel, deadline).await?;
            let page = page(result).ok_or_else(unexpected)?;
            complete(page.result_type.as_ref())?;
            for item in &page.items {
                let size = serde_json::to_vec(item).map_err(|_| unexpected())?.len();
                total = total.saturating_add(size);
                if size > self.limits.max_descriptor_bytes || total > total_budget {
                    return Err(UpstreamError::TooLarge);
                }
            }
            if items.len() + page.items.len() > self.limits.max_tools {
                return Err(UpstreamError::TooLarge);
            }
            items.extend(page.items);
            if let Some(ms) = page.ttl_ms {
                let ttl = Duration::from_millis(ms);
                hint.ttl = Some(hint.ttl.map_or(ttl, |old| old.min(ttl)));
            }
            hint.private |= page.scope == Some(CacheScope::Private);
            // An empty string is a valid cursor.
            let Some(next) = page.next else {
                self.hints.lock().unwrap_or_else(PoisonError::into_inner)[kind as usize] =
                    Some(hint);
                return Ok(items);
            };
            if !seen.insert(next.clone()) {
                return Err(UpstreamError::Protocol("pagination cursor repeats".into()));
            }
            cursor = Some(next);
        }
        Err(UpstreamError::TooLarge)
    }

    /// Every tool.
    pub async fn list_tools(&self) -> Result<Vec<ToolDesc>, UpstreamError> {
        if self.capabilities.tools.is_none() {
            return Ok(Vec::new());
        }
        let tools = self
            .list(
                ListKind::Tools,
                |p| ClientRequest::ListToolsRequest(ListToolsRequest::with_param(p)),
                |r| match r {
                    ServerResult::ListToolsResult(r) => Some(Page {
                        items: r.tools,
                        next: r.next_cursor,
                        ttl_ms: r.ttl_ms,
                        scope: r.cache_scope,
                        result_type: r.result_type,
                    }),
                    _ => None,
                },
            )
            .await?;
        tools
            .into_iter()
            .map(|t| {
                Ok(ToolDesc {
                    name: t.name.into_owned(),
                    title: t.title,
                    description: t.description.map(std::borrow::Cow::into_owned),
                    input_schema: Value::Object(Arc::unwrap_or_clone(t.input_schema)),
                    output_schema: t
                        .output_schema
                        .map(|s| Value::Object(Arc::unwrap_or_clone(s))),
                    annotations: t.annotations.map(json).transpose()?,
                })
            })
            .collect()
    }

    /// Every resource.
    pub async fn list_resources(&self) -> Result<Vec<ResourceDesc>, UpstreamError> {
        if self.capabilities.resources.is_none() {
            return Ok(Vec::new());
        }
        let resources = self
            .list(
                ListKind::Resources,
                |p| ClientRequest::ListResourcesRequest(ListResourcesRequest::with_param(p)),
                |r| match r {
                    ServerResult::ListResourcesResult(r) => Some(Page {
                        items: r.resources,
                        next: r.next_cursor,
                        ttl_ms: r.ttl_ms,
                        scope: r.cache_scope,
                        result_type: r.result_type,
                    }),
                    _ => None,
                },
            )
            .await?;
        Ok(resources
            .into_iter()
            .map(|r| ResourceDesc {
                uri: r.uri,
                name: r.name,
                title: r.title,
                description: r.description,
                mime_type: r.mime_type,
                size: r.size,
            })
            .collect())
    }

    /// Every resource template.
    pub async fn list_resource_templates(
        &self,
    ) -> Result<Vec<ResourceTemplateDesc>, UpstreamError> {
        if self.capabilities.resources.is_none() {
            return Ok(Vec::new());
        }
        let templates = self
            .list(
                ListKind::ResourceTemplates,
                |p| {
                    ClientRequest::ListResourceTemplatesRequest(
                        ListResourceTemplatesRequest::with_param(p),
                    )
                },
                |r| match r {
                    ServerResult::ListResourceTemplatesResult(r) => Some(Page {
                        items: r.resource_templates,
                        next: r.next_cursor,
                        ttl_ms: r.ttl_ms,
                        scope: r.cache_scope,
                        result_type: r.result_type,
                    }),
                    _ => None,
                },
            )
            .await?;
        Ok(templates
            .into_iter()
            .map(|r| ResourceTemplateDesc {
                uri_template: r.uri_template,
                name: r.name,
                title: r.title,
                description: r.description,
                mime_type: r.mime_type,
            })
            .collect())
    }

    /// Every prompt.
    pub async fn list_prompts(&self) -> Result<Vec<PromptDesc>, UpstreamError> {
        if self.capabilities.prompts.is_none() {
            return Ok(Vec::new());
        }
        let prompts = self
            .list(
                ListKind::Prompts,
                |p| ClientRequest::ListPromptsRequest(ListPromptsRequest::with_param(p)),
                |r| match r {
                    ServerResult::ListPromptsResult(r) => Some(Page {
                        items: r.prompts,
                        next: r.next_cursor,
                        ttl_ms: r.ttl_ms,
                        scope: r.cache_scope,
                        result_type: r.result_type,
                    }),
                    _ => None,
                },
            )
            .await?;
        Ok(prompts
            .into_iter()
            .map(|p| PromptDesc {
                name: p.name,
                title: p.title,
                description: p.description,
                arguments: p
                    .arguments
                    .unwrap_or_default()
                    .into_iter()
                    .map(|a| PromptArg {
                        name: a.name,
                        description: a.description,
                        required: a.required == Some(true),
                    })
                    .collect(),
            })
            .collect())
    }

    /// Calls a tool exactly once. After the request left, every failure that is not an answer from the server is
    /// [`UpstreamError::UnknownOutcome`], `Timeout { sent: true }` or `Cancelled { sent: true }`.
    pub async fn call_tool(
        &self,
        name: &str,
        args: Map<String, Value>,
        cancel: CancellationToken,
    ) -> Result<CallResult, UpstreamError> {
        let params = CallToolRequestParams::new(name.to_owned()).with_arguments(args);
        let request = ClientRequest::CallToolRequest(CallToolRequest::new(params));
        let deadline = Instant::now() + self.limits.call_timeout;
        let result = match self.request(request, &cancel, deadline).await {
            // An unreadable reply says nothing about whether the tool ran.
            Err(UpstreamError::Protocol(m)) => return Err(UpstreamError::UnknownOutcome(m)),
            other => other?,
        };
        match result {
            ServerResult::CallToolResult(r) => {
                if r.result_type.as_ref().is_some_and(|t| !t.is_complete()) {
                    return Err(UpstreamError::UnknownOutcome("unknown result type".into()));
                }
                Ok(CallResult {
                    content: r.content.into_iter().map(json).collect::<Result<_, _>>()?,
                    structured: r.structured_content,
                    is_error: r.is_error == Some(true),
                })
            }
            // A reply without `content`.
            ServerResult::EmptyResult(_) => Ok(CallResult {
                content: Vec::new(),
                structured: None,
                is_error: false,
            }),
            ServerResult::InputRequiredResult(_) => Err(UpstreamError::Protocol(
                "server requires interactive input, which is not supported".into(),
            )),
            ServerResult::CreateTaskResult(_) => Err(UpstreamError::Protocol(
                "server started a task, which is not supported".into(),
            )),
            _ => Err(UpstreamError::UnknownOutcome("unexpected response".into())),
        }
    }

    /// Reads a resource; the entries are `{uri, mimeType?, text | blob}`.
    pub async fn read_resource(&self, uri: &str) -> Result<Vec<Value>, UpstreamError> {
        let params = ReadResourceRequestParams::new(uri.to_owned());
        match self
            .simple(ClientRequest::ReadResourceRequest(
                ReadResourceRequest::new(params),
            ))
            .await?
        {
            ServerResult::ReadResourceResult(r) => {
                complete(r.result_type.as_ref())?;
                r.contents.into_iter().map(json).collect()
            }
            _ => Err(unexpected()),
        }
    }

    /// Renders a prompt.
    pub async fn get_prompt(
        &self,
        name: &str,
        args: Map<String, Value>,
    ) -> Result<PromptResult, UpstreamError> {
        let mut params = GetPromptRequestParams::new(name.to_owned());
        if !args.is_empty() {
            params.arguments = Some(args);
        }
        match self
            .simple(ClientRequest::GetPromptRequest(GetPromptRequest::new(
                params,
            )))
            .await?
        {
            ServerResult::GetPromptResult(r) => {
                complete(r.result_type.as_ref())?;
                Ok(PromptResult {
                    description: r.description,
                    messages: r.messages.into_iter().map(json).collect::<Result<_, _>>()?,
                })
            }
            _ => Err(unexpected()),
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}

fn unexpected() -> UpstreamError {
    UpstreamError::Protocol("unexpected response".into())
}

/// An absent `resultType` means complete.
fn complete(result_type: Option<&ResultType>) -> Result<(), UpstreamError> {
    match result_type {
        Some(t) if !t.is_complete() => {
            Err(UpstreamError::Protocol("unsupported result type".into()))
        }
        _ => Ok(()),
    }
}

fn json<T: Serialize>(value: T) -> Result<Value, UpstreamError> {
    serde_json::to_value(value).map_err(|_| unexpected())
}

fn connect_error(
    redactor: &Redactor,
    error: &ClientInitializeError,
    stderr: &stdio::Stderr,
) -> UpstreamError {
    match error {
        ClientInitializeError::NoCompatibleProtocolVersion {
            server_supported, ..
        } => UpstreamError::IncompatibleProtocol {
            supported: server_supported
                .iter()
                .take(16)
                .map(|v| v.as_str().chars().take(32).collect())
                .collect(),
        },
        // `-32601` or a rejection without a modern error body: a server of an earlier protocol.
        ClientInitializeError::JsonRpcError(e) => match e.code.0 {
            -32601 | -32600 => UpstreamError::IncompatibleProtocol {
                supported: Vec::new(),
            },
            _ => redactor.remote(e),
        },
        ClientInitializeError::TransportError { error, .. } => match redactor.transport(error) {
            // Discovery has no effect, so there is no outcome to be unsure about.
            UpstreamError::UnknownOutcome(m) => UpstreamError::Unavailable(m),
            other => other,
        },
        ClientInitializeError::ResponseTooLarge { .. } => UpstreamError::TooLarge,
        ClientInitializeError::ConnectionClosed(_) => {
            let text = stderr.text();
            let text = redactor.scrub(&text);
            let mut start = text.len().saturating_sub(512);
            while !text.is_char_boundary(start) {
                start += 1;
            }
            UpstreamError::Unavailable(format!(
                "server closed the connection: {}",
                text[start..].trim()
            ))
        }
        other => UpstreamError::Protocol(redactor.message(&other.to_string())),
    }
}
