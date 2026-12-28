//! Poll loop, retries and response delivery.

use crate::wire::{
    Command, Decoded, Polled, RespType, ResponsePayload, WIRE_PROTOCOL_VERSION, decode_poll,
    filter_response_headers, server_info_header,
};
use rand::RngExt;
use reqwest::header::{HeaderMap, HeaderValue, RETRY_AFTER};
use serde_json::Value;
use std::collections::{HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{Semaphore, watch};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// Boxed send future.
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// API key that never prints itself.
#[derive(Clone)]
pub struct SecretString(String);

impl SecretString {
    /// Wraps a secret.
    pub fn new(s: impl Into<String>) -> Self {
        Self(s.into())
    }
    fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for SecretString {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SecretString(<redacted>)")
    }
}

/// Exponential backoff with full jitter in the upper half of the window.
#[derive(Debug, Clone, Copy)]
pub struct Backoff {
    /// First delay.
    pub initial: Duration,
    /// Ceiling.
    pub max: Duration,
}

impl Backoff {
    fn delay(&self, failures: u32) -> Duration {
        let exp = self
            .initial
            .saturating_mul(1u32 << failures.saturating_sub(1).min(16));
        let cap = exp.min(self.max);
        let lo = cap / 2;
        let span = cap.saturating_sub(lo).as_millis().max(1) as u64;
        lo + Duration::from_millis(rand::rng().random_range(0..span))
    }
}

/// Connection settings. The key is held in memory only.
#[derive(Debug, Clone)]
pub struct TunnelConfig {
    /// Control-plane origin, e.g. `https://api.openai.com` (plain `http` only for loopback tests).
    pub base_url: String,
    /// Tunnel id (`[A-Za-z0-9_-]`, 1..=128).
    pub tunnel_id: String,
    /// Bearer key.
    pub api_key: SecretString,
    /// Diagnostic client name.
    pub client_name: String,
    /// Diagnostic client version.
    pub client_version: String,
    /// Stable id of this process.
    pub instance_id: String,
    /// Commands executed at once.
    pub max_concurrency: usize,
    /// Poll `limit` hint (1..=25).
    pub poll_limit: u32,
    /// Requested long-poll wait.
    pub poll_timeout: Duration,
    /// Retry pacing.
    pub backoff: Backoff,
    /// Upper bound applied to `Retry-After`.
    pub retry_after_cap: Duration,
    /// Attempts for one response POST.
    pub post_attempts: u32,
    /// Requests this configuration already ran. A clone shares it, so a connection started again from the same
    /// settings does not run a redelivered request a second time.
    pub handled: Handled,
}

/// The ids of the requests that already ran or are running.
#[derive(Debug, Clone, Default)]
pub struct Handled(Arc<Mutex<Recent>>);

impl TunnelConfig {
    /// Production defaults for the given tunnel.
    pub fn new(
        base_url: impl Into<String>,
        tunnel_id: impl Into<String>,
        api_key: SecretString,
        version: &str,
    ) -> Self {
        Self {
            base_url: base_url.into(),
            tunnel_id: tunnel_id.into(),
            api_key,
            client_name: "codemcp-vscode".to_owned(),
            client_version: version.to_owned(),
            instance_id: random_hex(8),
            max_concurrency: 8,
            poll_limit: 25,
            poll_timeout: Duration::from_secs(25),
            backoff: Backoff {
                initial: Duration::from_millis(500),
                max: Duration::from_secs(30),
            },
            retry_after_cap: Duration::from_secs(60),
            post_attempts: 5,
            handled: Handled::default(),
        }
    }
}

/// Why a configuration was refused.
#[derive(Debug, PartialEq, Eq)]
pub enum ConfigError {
    /// Tunnel id has characters outside `[A-Za-z0-9_-]` or a bad length.
    TunnelId,
    /// URL is not https (or loopback http).
    BaseUrl,
    /// Empty key.
    ApiKey,
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::TunnelId => "tunnel id must be 1-128 characters of letters, digits, '_' or '-'",
            Self::BaseUrl => "control-plane URL must be https",
            Self::ApiKey => "API key is empty",
        })
    }
}

impl std::error::Error for ConfigError {}

fn validate(cfg: &TunnelConfig) -> Result<(), ConfigError> {
    let ok_id = !cfg.tunnel_id.is_empty()
        && cfg.tunnel_id.len() <= 128
        && cfg
            .tunnel_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !ok_id {
        return Err(ConfigError::TunnelId);
    }
    let loopback_http = ["http://127.0.0.1", "http://localhost", "http://[::1]"]
        .iter()
        .any(|p| {
            cfg.base_url
                .strip_prefix(p)
                .is_some_and(|r| r.is_empty() || r.starts_with(':') || r.starts_with('/'))
        });
    if !(cfg.base_url.starts_with("https://") || loopback_http) {
        return Err(ConfigError::BaseUrl);
    }
    if cfg.api_key.expose().is_empty() {
        return Err(ConfigError::ApiKey);
    }
    Ok(())
}

/// What the handler produced for one JSON-RPC message (same shape as an MCP reply).
#[derive(Debug, Clone)]
pub struct HandlerOutput {
    /// HTTP-style status.
    pub status: u16,
    /// Response headers (filtered to the allowlist before sending).
    pub headers: Vec<(String, String)>,
    /// JSON-RPC response body; `None` for accepted notifications.
    pub body: Option<Value>,
}

/// The MCP side of the tunnel.
pub trait CommandHandler: Send + Sync + 'static {
    /// Executes one JSON-RPC request or notification.
    fn jsonrpc(&self, cmd: &Polled, message: Value) -> BoxFuture<HandlerOutput>;
    /// Ends the MCP session named by the command's `Mcp-Session-Id`; returns the HTTP-style status.
    fn terminate_session(&self, cmd: &Polled) -> BoxFuture<u16>;
}

/// Connection state shown to the user.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkState {
    /// Checking the credentials / tunnel.
    Connecting,
    /// Polling normally.
    Connected,
    /// Transient failure; backing off.
    Reconnecting,
    /// 401/403: stopped until the user fixes the credential.
    AuthFailed,
    /// Stopped by request.
    Stopped,
}

/// Sanitized health snapshot: counters and coarse error kinds only, never URLs, keys or payloads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Status {
    /// Current state.
    pub state: LinkState,
    /// Consecutive failures since the last success.
    pub failures: u32,
    /// Delay before the next attempt while reconnecting.
    pub next_retry_ms: Option<u64>,
    /// Commands currently executing.
    pub in_flight: usize,
    /// Calls received and waiting for a free slot: every slot is taken while this is above zero.
    pub queued: usize,
    /// Responses delivered (or acknowledged as already fulfilled).
    pub completed: u64,
    /// Commands dropped because their deadline had passed.
    pub expired: u64,
    /// Repeated request ids that were not executed again.
    pub duplicates: u64,
    /// Round-trip of the last successful poll.
    pub last_poll_ms: Option<u64>,
    /// Coarse kind of the last failure (`network`, `rate_limited`, `server_error`, `unexpected_status`, `malformed`).
    pub last_error: Option<&'static str>,
    /// HTTP status that stopped the tunnel (401/403).
    pub rejected_status: Option<u16>,
    /// Milliseconds since the Unix epoch of the last success (display only).
    pub last_success_unix_ms: Option<u64>,
}

impl Status {
    fn new() -> Self {
        Self {
            state: LinkState::Connecting,
            failures: 0,
            next_retry_ms: None,
            in_flight: 0,
            queued: 0,
            completed: 0,
            expired: 0,
            duplicates: 0,
            last_poll_ms: None,
            last_error: None,
            rejected_status: None,
            last_success_unix_ms: None,
        }
    }
}

/// Running tunnel.
pub struct TunnelHandle {
    /// Live status.
    pub status: watch::Receiver<Status>,
    cancel: CancellationToken,
    join: JoinHandle<()>,
}

impl TunnelHandle {
    /// Stops polling; commands already executing are cancelled.
    pub async fn stop(self) {
        self.cancel.cancel();
        let _ = self.join.await;
    }

    /// True once the loop has ended (stopped or authentication failed).
    pub fn is_finished(&self) -> bool {
        self.join.is_finished()
    }
}

#[derive(Debug, Default)]
struct Recent {
    in_flight: HashSet<String>,
    done: VecDeque<String>,
    done_set: HashSet<String>,
}

impl Recent {
    const CAP: usize = 4096;
    fn claim(&mut self, id: &str) -> bool {
        if self.in_flight.contains(id) || self.done_set.contains(id) {
            return false;
        }
        self.in_flight.insert(id.to_owned());
        true
    }
    fn finish(&mut self, id: &str) {
        self.in_flight.remove(id);
        if self.done_set.insert(id.to_owned()) {
            self.done.push_back(id.to_owned());
            if self.done.len() > Self::CAP
                && let Some(old) = self.done.pop_front()
            {
                self.done_set.remove(&old);
            }
        }
    }
}

struct Inner {
    cfg: TunnelConfig,
    http: reqwest::Client,
    handler: Arc<dyn CommandHandler>,
    status: watch::Sender<Status>,
    cancel: CancellationToken,
}

enum Fail {
    /// 401/403: stop.
    Auth(u16),
    /// Retry with backoff, honouring a minimum delay.
    Transient {
        kind: &'static str,
        min_delay: Duration,
    },
}

fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    rand::rng().fill(&mut b[..]);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0))
}

/// Starts the tunnel. Fails fast on an invalid configuration; everything else is reported through [`Status`].
pub fn spawn(
    cfg: TunnelConfig,
    handler: Arc<dyn CommandHandler>,
) -> Result<TunnelHandle, ConfigError> {
    validate(&cfg)?;
    let (tx, rx) = watch::channel(Status::new());
    let cancel = CancellationToken::new();
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ConfigError::BaseUrl)?;
    let inner = Arc::new(Inner {
        cfg,
        http,
        handler,
        status: tx,
        cancel: cancel.clone(),
    });
    let join = tokio::spawn(run(inner));
    Ok(TunnelHandle {
        status: rx,
        cancel,
        join,
    })
}

fn retry_after(h: &HeaderMap, cap: Duration) -> Duration {
    h.get(RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map_or(Duration::ZERO, |s| Duration::from_secs(s).min(cap))
}

fn classify(status: u16, h: &HeaderMap, cap: Duration) -> Fail {
    match status {
        401 | 403 => Fail::Auth(status),
        429 => Fail::Transient {
            kind: "rate_limited",
            min_delay: retry_after(h, cap),
        },
        500..=599 => Fail::Transient {
            kind: "server_error",
            min_delay: retry_after(h, cap),
        },
        _ => Fail::Transient {
            kind: "unexpected_status",
            min_delay: Duration::ZERO,
        },
    }
}

impl Inner {
    fn url(&self, suffix: &str) -> String {
        format!(
            "{}/v1/tunnels/{}{}",
            self.cfg.base_url.trim_end_matches('/'),
            self.cfg.tunnel_id,
            suffix
        )
    }

    fn headers(&self) -> HeaderMap {
        let mut h = HeaderMap::new();
        let mut auth = HeaderValue::from_str(&format!("Bearer {}", self.cfg.api_key.expose()))
            .unwrap_or_else(|_| HeaderValue::from_static("Bearer"));
        auth.set_sensitive(true);
        h.insert("authorization", auth);
        let mut put = |k: &'static str, v: &str| {
            if let Ok(v) = HeaderValue::from_str(v) {
                h.insert(k, v);
            }
        };
        put("x-tunnel-client-name", &self.cfg.client_name);
        put("x-tunnel-client-version", &self.cfg.client_version);
        put(
            "x-tunnel-client-wire-protocol-version",
            WIRE_PROTOCOL_VERSION,
        );
        put("x-tunnel-client-instance-id", &self.cfg.instance_id);
        put("x-tunnel-mcp-server-info", &server_info_header());
        // No optional capability is implemented yet, so none is advertised (wrong-cluster-v1 and trace-context-v1 are not).
        h
    }

    fn update(&self, f: impl FnOnce(&mut Status)) {
        self.status.send_modify(f);
    }

    async fn sleep(&self, d: Duration) -> bool {
        tokio::select! {
            () = tokio::time::sleep(d) => true,
            () = self.cancel.cancelled() => false,
        }
    }

    /// Records a failure, waits out the backoff and reports whether to continue.
    async fn backoff(&self, kind: &'static str, min_delay: Duration) -> bool {
        let mut failures = 0;
        self.update(|s| {
            s.failures += 1;
            failures = s.failures;
        });
        let d = self.cfg.backoff.delay(failures).max(min_delay);
        let ms = u64::try_from(d.as_millis()).unwrap_or(u64::MAX);
        self.update(|s| {
            s.state = LinkState::Reconnecting;
            s.last_error = Some(kind);
            s.next_retry_ms = Some(ms);
        });
        self.sleep(d).await
    }

    fn succeeded(&self) {
        self.update(|s| {
            s.state = LinkState::Connected;
            s.failures = 0;
            s.next_retry_ms = None;
            s.last_success_unix_ms = Some(now_unix_ms());
        });
    }

    fn auth_failed(&self, code: u16) {
        self.update(|s| {
            s.state = LinkState::AuthFailed;
            s.rejected_status = Some(code);
        });
        self.cancel.cancel();
    }

    async fn get_metadata(&self) -> Result<(), Fail> {
        let r = self
            .http
            .get(self.url(""))
            .headers(self.headers())
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|_| Fail::Transient {
                kind: "network",
                min_delay: Duration::ZERO,
            })?;
        if r.status().is_success() {
            return Ok(());
        }
        Err(classify(
            r.status().as_u16(),
            r.headers(),
            self.cfg.retry_after_cap,
        ))
    }

    async fn poll_once(
        self: &Arc<Self>,
        permits: &Arc<Semaphore>,
        waiting: &Arc<Semaphore>,
    ) -> Result<(), Fail> {
        let started = Instant::now();
        let limit = self.cfg.poll_limit.clamp(1, 25);
        let url = format!(
            "{}?limit={}&timeout_ms={}",
            self.url("/poll"),
            limit,
            self.cfg.poll_timeout.as_millis().max(1)
        );
        let resp = tokio::select! {
            r = self.http.get(url).headers(self.headers()).timeout(self.cfg.poll_timeout + Duration::from_secs(15)).send() => r.map_err(|_| Fail::Transient { kind: "network", min_delay: Duration::ZERO })?,
            () = self.cancel.cancelled() => return Ok(()),
        };
        // One monotonic receipt time for every command in this response, taken before the body is decoded.
        let receipt = Instant::now();
        let status = resp.status().as_u16();
        match status {
            204 => {
                self.update(|s| s.last_poll_ms = u64::try_from(started.elapsed().as_millis()).ok());
                self.succeeded();
                Ok(())
            }
            200 => {
                let body = resp.bytes().await.map_err(|_| Fail::Transient {
                    kind: "network",
                    min_delay: Duration::ZERO,
                })?;
                let decoded = decode_poll(&body).map_err(|_| Fail::Transient {
                    kind: "malformed",
                    min_delay: Duration::ZERO,
                })?;
                self.update(|s| s.last_poll_ms = u64::try_from(started.elapsed().as_millis()).ok());
                self.succeeded();
                for d in decoded {
                    let Decoded::Command(cmd) = d else { continue };
                    // Notifications (a cancellation above all) and session ends are what frees a busy slot, so
                    // they never wait for one.
                    let needs_slot = matches!(&cmd, Command::JsonRpc(_, m)
                        if m.get("method").is_none() || m.get("id").is_some());
                    // The calls waiting for a slot are bounded too: past that, polling waits.
                    let queued = if needs_slot {
                        let place = tokio::select! {
                            p = waiting.clone().acquire_owned() => p,
                            () = self.cancel.cancelled() => return Ok(()),
                        };
                        let Ok(place) = place else {
                            return Ok(());
                        };
                        self.update(|s| s.queued += 1);
                        Some(place)
                    } else {
                        None
                    };
                    let me = Arc::clone(self);
                    let permits = Arc::clone(permits);
                    tokio::spawn(async move {
                        let run = async {
                            let permit = match queued {
                                Some(place) => {
                                    let permit = permits.acquire_owned().await;
                                    me.update(|s| s.queued = s.queued.saturating_sub(1));
                                    drop(place);
                                    let Ok(permit) = permit else { return };
                                    Some(permit)
                                }
                                None => None,
                            };
                            me.update(|s| s.in_flight += 1);
                            me.process(cmd, receipt).await;
                            me.update(|s| s.in_flight = s.in_flight.saturating_sub(1));
                            drop(permit);
                        };
                        tokio::select! {
                            () = run => {}
                            () = me.cancel.cancelled() => {}
                        }
                    });
                }
                Ok(())
            }
            other => Err(classify(other, resp.headers(), self.cfg.retry_after_cap)),
        }
    }

    async fn process(&self, cmd: Command, receipt: Instant) {
        let (polled, message) = match cmd {
            Command::JsonRpc(p, m) => (p, Some(m)),
            Command::SessionTermination(p) => (p, None),
        };
        let deadline = polled.response_timeout.map(|d| receipt + d);
        let expired = || deadline.is_some_and(|d| d <= Instant::now());
        if expired() {
            self.update(|s| s.expired += 1);
            return;
        }
        let claimed = self
            .cfg
            .handled
            .0
            .lock()
            .is_ok_and(|mut r| r.claim(&polled.request_id));
        if !claimed {
            self.update(|s| s.duplicates += 1);
            return;
        }
        let payload = self.execute(&polled, message, deadline).await;
        if let Some(payload) = payload {
            self.post(&polled, &payload, deadline).await;
        } else {
            self.update(|s| s.expired += 1);
        }
        if let Ok(mut r) = self.cfg.handled.0.lock() {
            r.finish(&polled.request_id);
        }
    }

    async fn execute(
        &self,
        polled: &Polled,
        message: Option<Value>,
        deadline: Option<Instant>,
    ) -> Option<ResponsePayload> {
        let (fut, notification, session): (BoxFuture<HandlerOutput>, bool, bool) = match message {
            Some(m) => {
                let notification = m.get("method").is_some() && m.get("id").is_none();
                (self.handler.jsonrpc(polled, m), notification, false)
            }
            None => {
                let h = self.handler.terminate_session(polled);
                (
                    Box::pin(async move {
                        HandlerOutput {
                            status: h.await,
                            headers: Vec::new(),
                            body: None,
                        }
                    }),
                    false,
                    true,
                )
            }
        };
        let out = match deadline {
            Some(d) => tokio::time::timeout_at(d.into(), fut).await.ok()?,
            None => fut.await,
        };
        let resp_type = if session {
            RespType::SessionTerminationResponse
        } else if notification || out.body.is_none() && out.status < 300 {
            RespType::NotifyAck
        } else {
            RespType::JsonrpcResponse
        };
        let mut headers = out.headers;
        if out.body.is_some()
            && !headers
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        {
            headers.push(("Content-Type".to_owned(), "application/json".to_owned()));
        }
        Some(ResponsePayload {
            request_id: polled.request_id.clone(),
            channel: polled.channel.clone(),
            resp_json: out.body,
            resp_headers: filter_response_headers(&headers),
            resp_code: out.status,
            resp_type,
        })
    }

    /// Delivers the terminal response. A JSON-RPC result the service refuses as too large or invalid is replaced,
    /// once, by a small error for the same request, so the caller is not left waiting for nothing.
    async fn post(&self, polled: &Polled, payload: &ResponsePayload, deadline: Option<Instant>) {
        let refused = self.deliver(polled, payload, deadline).await;
        if !matches!(refused, Some(400 | 413)) || payload.resp_type != RespType::JsonrpcResponse {
            return;
        }
        let Some(id) = payload.resp_json.as_ref().and_then(|j| j.get("id")) else {
            return;
        };
        let error = ResponsePayload {
            resp_json: Some(serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": -32603,
                    "message": "the result could not be delivered; the call may have taken effect"
                }
            })),
            ..payload.clone()
        };
        self.deliver(polled, &error, deadline).await;
    }

    /// Posts one body, identical on every attempt, never past the deadline. Returns the status of a refusal that
    /// no retry can change.
    async fn deliver(
        &self,
        polled: &Polled,
        payload: &ResponsePayload,
        deadline: Option<Instant>,
    ) -> Option<u16> {
        let body = serde_json::to_vec(payload).ok()?;
        let client_request_id = random_hex(8);
        for attempt in 1..=self.cfg.post_attempts.max(1) {
            if deadline.is_some_and(|d| d <= Instant::now()) {
                return None;
            }
            let mut req = self
                .http
                .post(self.url("/response"))
                .headers(self.headers())
                .header("content-type", "application/json")
                .body(body.clone())
                .timeout(Duration::from_secs(30));
            if let Ok(v) = HeaderValue::from_str(&polled.shard_token) {
                let mut v = v;
                v.set_sensitive(true);
                req = req.header("x-tunnel-shard-token", v);
            }
            req = req.header("x-client-request-id", client_request_id.as_str());
            let sent = match deadline {
                Some(d) => tokio::time::timeout_at(d.into(), req.send()).await.ok(),
                None => Some(req.send().await),
            };
            let min_delay = match sent {
                None => return None, // deadline passed mid-flight: cancel, never synthesize a late response
                Some(Err(_)) => Duration::ZERO,
                Some(Ok(r)) => {
                    let st = r.status().as_u16();
                    match st {
                        200..=299 | 404 => {
                            // 404: already fulfilled or no longer pending: terminal, never replay the MCP work.
                            self.update(|s| s.completed += 1);
                            return None;
                        }
                        401 | 403 => {
                            self.auth_failed(st);
                            return None;
                        }
                        408 | 429 | 502 | 503 | 504 => {
                            retry_after(r.headers(), self.cfg.retry_after_cap)
                        }
                        _ => {
                            self.update(|s| s.last_error = Some("unexpected_status"));
                            return Some(st);
                        }
                    }
                }
            };
            if attempt == self.cfg.post_attempts.max(1) {
                self.update(|s| s.last_error = Some("network"));
                return None;
            }
            let mut d = self.cfg.backoff.delay(attempt).max(min_delay);
            if let Some(dl) = deadline {
                d = d.min(dl.saturating_duration_since(Instant::now()));
            }
            if !self.sleep(d).await {
                return None;
            }
        }
        None
    }
}

async fn run(inner: Arc<Inner>) {
    // Startup: validates the credential and the tunnel before polling.
    loop {
        if inner.cancel.is_cancelled() {
            break;
        }
        match inner.get_metadata().await {
            Ok(()) => {
                inner.succeeded();
                break;
            }
            Err(Fail::Auth(code)) => {
                inner.auth_failed(code);
                return;
            }
            Err(Fail::Transient { kind, min_delay }) => {
                if !inner.backoff(kind, min_delay).await {
                    break;
                }
            }
        }
    }
    let slots = inner.cfg.max_concurrency.max(1);
    let permits = Arc::new(Semaphore::new(slots));
    let waiting = Arc::new(Semaphore::new(slots * 8));
    while !inner.cancel.is_cancelled() {
        match inner.poll_once(&permits, &waiting).await {
            Ok(()) => {}
            Err(Fail::Auth(code)) => {
                inner.auth_failed(code);
                return;
            }
            Err(Fail::Transient { kind, min_delay }) => {
                if !inner.backoff(kind, min_delay).await {
                    break;
                }
            }
        }
    }
    if inner.status.borrow().state != LinkState::AuthFailed {
        inner.update(|s| s.state = LinkState::Stopped);
    }
}
