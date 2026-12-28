//! The tunnel supervisor: lifecycle, status, retry policy and the public handle.

use crate::edge::{self, EDGE_SERVER_NAME, Session, SessionEnd, SessionEvents};
use crate::handler::TunnelHttpHandler;
use crate::ingress::{RouteStore, RoutesSnapshot};
use crate::quick::{self, QuickProvisionError, QuickTunnelInfo};
use crate::stream::{Counters, Limits};
use crate::token::{Credentials, SecretString, TokenError, parse_credentials};
use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// Where connections go, for tests and diagnostics. Production leaves this unset: the Edge fleet is discovered
/// and the Cloudflare tunnel roots are the only trust anchors.
#[derive(Debug, Clone)]
pub struct EdgeOverride {
    /// Addresses to dial instead of discovery.
    pub addrs: Vec<SocketAddr>,
    /// TLS server name to present.
    pub server_name: String,
    /// PEM roots to trust instead of the Cloudflare roots.
    pub roots_pem: Vec<u8>,
}

/// Which kind of tunnel to run.
#[derive(Debug, Clone)]
pub enum TunnelMode {
    /// A remotely managed (Dashboard) tunnel identified by its connector token.
    Managed {
        /// The connector token. Authenticates this connector to the Edge only.
        token: SecretString,
    },
    /// A throw-away `*.trycloudflare.com` tunnel; every request goes to the handler.
    Quick,
}

/// Tunnel settings.
#[derive(Debug, Clone)]
pub struct TunnelConfig {
    /// Tunnel kind.
    pub mode: TunnelMode,
    /// Quick Tunnel API base URL (tests only; `None` = the public API).
    pub quick_service: Option<String>,
    /// Edge override (tests and diagnostics only).
    pub edge: Option<EdgeOverride>,
    /// Edge discovery never answers (tests only; an [`EdgeOverride`] skips discovery altogether).
    #[cfg(any(test, feature = "mock-edge"))]
    pub discovery_stalls: bool,
    /// Largest request body served.
    pub max_request_body: usize,
    /// Largest response body sent.
    pub max_response_body: usize,
    /// Longest a handler may take.
    pub request_timeout: Duration,
    /// QUIC handshake deadline.
    pub handshake_timeout: Duration,
    /// Registration deadline.
    pub register_timeout: Duration,
    /// How long shutdown waits for in-flight requests.
    pub shutdown_grace: Duration,
    /// First retry delay; doubles up to `backoff_max`.
    pub backoff_base: Duration,
    /// Longest retry delay.
    pub backoff_max: Duration,
    /// Consecutive failures after which the tunnel gives up (`Failed`). `None` retries forever.
    pub max_consecutive_failures: Option<u32>,
}

impl TunnelConfig {
    fn base(mode: TunnelMode, max_failures: Option<u32>) -> Self {
        Self {
            mode,
            quick_service: None,
            edge: None,
            #[cfg(any(test, feature = "mock-edge"))]
            discovery_stalls: false,
            max_request_body: 1 << 20,
            max_response_body: 16 << 20,
            request_timeout: Duration::from_secs(300),
            handshake_timeout: Duration::from_secs(10),
            register_timeout: Duration::from_secs(10),
            shutdown_grace: Duration::from_secs(5),
            backoff_base: Duration::from_secs(1),
            backoff_max: Duration::from_secs(60),
            max_consecutive_failures: max_failures,
        }
    }

    /// A managed tunnel; retries until stopped or permanently refused.
    pub fn managed(token: SecretString) -> Self {
        Self::base(TunnelMode::Managed { token }, None)
    }

    /// A Quick Tunnel; gives up after repeated failures because its address dies with the connection anyway.
    pub fn quick() -> Self {
        Self::base(TunnelMode::Quick, Some(8))
    }
}

/// Lifecycle state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TunnelState {
    /// Dialing or registering.
    Connecting,
    /// Registered with the Edge; waiting for the first valid remote configuration (requests get 503).
    WaitingForRemoteConfig,
    /// Registered and serving.
    Ready,
    /// Connection lost or failed; waiting to retry.
    Retrying,
    /// The Edge permanently refused the connector (revoked or invalid credentials).
    AuthFailed,
    /// Gave up after too many consecutive failures.
    Failed,
    /// Shutdown in progress.
    Stopping,
    /// Stopped; the handle is finished.
    Stopped,
}

impl TunnelState {
    /// Stable snake_case name.
    pub fn as_str(self) -> &'static str {
        match self {
            TunnelState::Connecting => "connecting",
            TunnelState::WaitingForRemoteConfig => "waiting_for_remote_config",
            TunnelState::Ready => "ready",
            TunnelState::Retrying => "retrying",
            TunnelState::AuthFailed => "auth_failed",
            TunnelState::Failed => "failed",
            TunnelState::Stopping => "stopping",
            TunnelState::Stopped => "stopped",
        }
    }

    fn terminal(self) -> bool {
        matches!(
            self,
            TunnelState::AuthFailed | TunnelState::Failed | TunnelState::Stopped
        )
    }
}

/// Sanitized, secret-free status.
#[derive(Debug, Clone)]
pub struct TunnelStatus {
    /// Lifecycle state.
    pub state: TunnelState,
    /// Edge data-center code (for example `FRA`), once registered.
    pub edge_location: Option<String>,
    /// Version of the applied remote configuration.
    pub config_version: Option<i32>,
    /// Consecutive failed attempts.
    pub consecutive_failures: u32,
    /// Registrations since start.
    pub sessions: u64,
    /// Sanitized reason of the last failure.
    pub last_error: Option<String>,
    /// Streams received.
    pub requests: u64,
    /// Requests answered by `http_status` rules or the pre-configuration 503.
    pub answered_locally: u64,
    /// Requests refused for being non-HTTP (WebSocket, TCP).
    pub rejected_unsupported: u64,
    /// Requests refused for being malformed.
    pub rejected_malformed: u64,
    /// Requests whose Edge side went away before the answer.
    pub abandoned: u64,
    /// Remote configurations refused.
    pub configs_rejected: u64,
}

/// Why waiting for a tunnel condition failed.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum WaitError {
    /// The deadline passed.
    #[error("timed out")]
    Timeout,
    /// The tunnel reached a terminal state first.
    #[error("tunnel ended: {0}")]
    Ended(&'static str),
}

/// Why a tunnel could not be started.
#[derive(Debug, thiserror::Error)]
pub enum TunnelError {
    /// Bad connector token.
    #[error(transparent)]
    Token(#[from] TokenError),
    /// Quick Tunnel provisioning failed.
    #[error(transparent)]
    Quick(#[from] QuickProvisionError),
    /// QUIC/TLS could not be set up.
    #[error("cannot set up the edge transport: {0}")]
    Transport(String),
}

struct Inner {
    status: watch::Sender<TunnelStatus>,
    routes: Arc<RouteStore>,
    counters: Arc<Counters>,
    cancel: CancellationToken,
    task: Mutex<Option<JoinHandle<()>>>,
    tunnel_id: Option<Uuid>,
    quick: Option<QuickTunnelInfo>,
}

impl Inner {
    fn overlay_counters(&self, s: &mut TunnelStatus) {
        s.requests = self.counters.requests.load(Ordering::Relaxed);
        s.answered_locally = self.counters.answered_locally.load(Ordering::Relaxed);
        s.rejected_unsupported = self.counters.rejected_unsupported.load(Ordering::Relaxed);
        s.rejected_malformed = self.counters.rejected_malformed.load(Ordering::Relaxed);
        s.abandoned = self.counters.abandoned.load(Ordering::Relaxed);
        s.configs_rejected = self.routes.rejected();
    }

    fn update(&self, f: impl FnOnce(&mut TunnelStatus)) {
        self.status.send_modify(|s| {
            f(s);
            self.overlay_counters(s);
        });
    }

    fn set_state(&self, state: TunnelState) {
        self.update(|s| {
            // Terminal states are final; Stopping may only be followed by Stopped.
            if s.state.terminal()
                || (s.state == TunnelState::Stopping && state != TunnelState::Stopped)
            {
                return;
            }
            s.state = state;
        });
    }
}

struct Events {
    inner: Arc<Inner>,
    managed: bool,
}

impl SessionEvents for Events {
    fn registered(&self, location: &str) {
        let configured = self.inner.routes.snapshot().map(|r| r.version);
        let ready = !self.managed || configured.is_some();
        self.inner.update(|s| {
            s.edge_location = Some(
                location
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric())
                    .take(8)
                    .collect(),
            );
            s.sessions += 1;
            s.consecutive_failures = 0;
            s.last_error = None;
            s.config_version = configured;
            if !s.state.terminal() && s.state != TunnelState::Stopping {
                s.state = if ready {
                    TunnelState::Ready
                } else {
                    TunnelState::WaitingForRemoteConfig
                };
            }
        });
    }
}

/// Handle to a running tunnel.
pub struct TunnelHandle {
    inner: Arc<Inner>,
}

/// Starts tunnels.
pub struct TunnelClient;

impl TunnelClient {
    /// Starts a tunnel and returns immediately; the connection is established in the background. A Quick Tunnel is
    /// provisioned before returning. Dropping the handle does not stop the tunnel: call [`TunnelHandle::shutdown`].
    pub async fn connect(
        config: TunnelConfig,
        handler: Arc<dyn TunnelHttpHandler>,
    ) -> Result<TunnelHandle, TunnelError> {
        let (creds, quick_info, managed) = match &config.mode {
            TunnelMode::Managed { token } => (parse_credentials(token.expose())?.0, None, true),
            TunnelMode::Quick => {
                let (c, i) = quick::provision(config.quick_service.as_deref()).await?;
                (c, Some(i), false)
            }
        };
        let roots = config.edge.as_ref().map(|e| e.roots_pem.as_slice());
        let quic = edge::client_config(roots).map_err(TunnelError::Transport)?;
        let routes = Arc::new(RouteStore::new(managed));
        let counters = Arc::new(Counters::default());
        let tunnel_id = managed.then_some(creds.tunnel_id);
        let (status, _) = watch::channel(TunnelStatus {
            state: TunnelState::Connecting,
            edge_location: None,
            config_version: None,
            consecutive_failures: 0,
            sessions: 0,
            last_error: None,
            requests: 0,
            answered_locally: 0,
            rejected_unsupported: 0,
            rejected_malformed: 0,
            abandoned: 0,
            configs_rejected: 0,
        });
        let inner = Arc::new(Inner {
            status,
            routes: Arc::clone(&routes),
            counters: Arc::clone(&counters),
            cancel: CancellationToken::new(),
            task: Mutex::new(None),
            tunnel_id,
            quick: quick_info,
        });
        let task = tokio::spawn(supervise(
            Arc::clone(&inner),
            config,
            creds,
            managed,
            handler,
            quic,
        ));
        *inner.task.lock().unwrap_or_else(PoisonError::into_inner) = Some(task);
        Ok(TunnelHandle { inner })
    }
}

impl TunnelHandle {
    /// Tunnel UUID (managed tunnels only).
    pub fn tunnel_id(&self) -> Option<Uuid> {
        self.inner.tunnel_id
    }

    /// Public identity of a Quick Tunnel.
    pub fn quick(&self) -> Option<&QuickTunnelInfo> {
        self.inner.quick.as_ref()
    }

    /// Current status.
    pub fn status(&self) -> TunnelStatus {
        let mut s = self.inner.status.borrow().clone();
        self.inner.overlay_counters(&mut s);
        s
    }

    /// Status updates.
    pub fn subscribe(&self) -> watch::Receiver<TunnelStatus> {
        self.inner.status.subscribe()
    }

    /// Applied ingress rules, once the Edge has sent a valid configuration.
    pub fn routes_snapshot(&self) -> Option<RoutesSnapshot> {
        self.inner.routes.snapshot()
    }

    async fn wait_for(
        &self,
        timeout: Duration,
        done: impl Fn(&TunnelStatus) -> bool,
    ) -> Result<(), WaitError> {
        let mut rx = self.subscribe();
        let wait = async {
            loop {
                {
                    let s = rx.borrow_and_update();
                    if done(&s) {
                        return Ok(());
                    }
                    if s.state.terminal() {
                        return Err(WaitError::Ended(s.state.as_str()));
                    }
                }
                if rx.changed().await.is_err() {
                    return Err(WaitError::Ended("stopped"));
                }
            }
        };
        tokio::time::timeout(timeout, wait)
            .await
            .map_err(|_| WaitError::Timeout)?
    }

    /// Waits until the connector is registered with the Edge (it may not have routes yet).
    pub async fn wait_ready(&self, timeout: Duration) -> Result<(), WaitError> {
        self.wait_for(timeout, |s| {
            matches!(
                s.state,
                TunnelState::WaitingForRemoteConfig | TunnelState::Ready
            )
        })
        .await
    }

    /// Waits until a valid remote configuration is applied and the tunnel serves requests.
    pub async fn wait_configured(&self, timeout: Duration) -> Result<(), WaitError> {
        self.wait_for(timeout, |s| s.state == TunnelState::Ready)
            .await
    }

    /// Stops the tunnel: unregisters from the Edge, lets in-flight requests finish briefly, closes the connection.
    /// Idempotent.
    pub async fn shutdown(&self) {
        self.inner.set_state(TunnelState::Stopping);
        self.inner.cancel.cancel();
        self.join().await;
    }

    /// Waits for the tunnel task to end.
    pub async fn wait(&self) {
        self.join().await;
    }

    async fn join(&self) {
        let task = self
            .inner
            .task
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(t) = task {
            let _ = t.await;
        } else {
            let mut rx = self.subscribe();
            let _ = rx.wait_for(|s| s.state.terminal()).await;
        }
    }
}

impl Drop for TunnelHandle {
    fn drop(&mut self) {
        // A dropped handle must not leave a live Edge connection behind.
        self.inner.cancel.cancel();
    }
}

fn jittered(base: Duration, max: Duration, failures: u32) -> Duration {
    let exp = base.saturating_mul(1u32 << failures.min(10));
    let d = exp.min(max);
    let half = d / 2;
    half + Duration::from_millis(
        rand::random::<u64>() % (u64::try_from(half.as_millis()).unwrap_or(0) + 1),
    )
}

async fn supervise(
    inner: Arc<Inner>,
    cfg: TunnelConfig,
    creds: Credentials,
    managed: bool,
    handler: Arc<dyn TunnelHttpHandler>,
    quic: quinn::ClientConfig,
) {
    // Applying a remote configuration after registration is what moves a managed tunnel to `Ready`.
    let watcher = {
        let inner = Arc::clone(&inner);
        let mut rx = inner.routes.subscribe();
        tokio::spawn(async move {
            while rx.changed().await.is_ok() {
                let v = *rx.borrow_and_update();
                inner.update(|s| {
                    s.config_version = v;
                    if v.is_some() && s.state == TunnelState::WaitingForRemoteConfig {
                        s.state = TunnelState::Ready;
                    }
                });
            }
        })
    };
    supervise_loop(Arc::clone(&inner), cfg, creds, managed, handler, quic).await;
    watcher.abort();
    inner.cancel.cancel();
}

async fn supervise_loop(
    inner: Arc<Inner>,
    cfg: TunnelConfig,
    creds: Credentials,
    managed: bool,
    handler: Arc<dyn TunnelHttpHandler>,
    quic: quinn::ClientConfig,
) {
    let connector_id: [u8; 16] = rand::random();
    let events = Events {
        inner: Arc::clone(&inner),
        managed,
    };
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok();
    let limits = Limits {
        max_request_body: cfg.max_request_body,
        max_response_body: cfg.max_response_body,
        handler_timeout: cfg.request_timeout,
        ..Limits::default()
    };
    let server_name = cfg
        .edge
        .as_ref()
        .map_or_else(|| EDGE_SERVER_NAME.to_owned(), |e| e.server_name.clone());
    let mut addrs: Vec<SocketAddr> = cfg
        .edge
        .as_ref()
        .map(|e| e.addrs.clone())
        .unwrap_or_default();
    let mut next_addr = 0usize;
    let mut failures = 0u32;
    let mut session_no = 0u64;
    loop {
        if inner.cancel.is_cancelled() {
            break;
        }
        inner.set_state(TunnelState::Connecting);
        if addrs.is_empty() || (cfg.edge.is_none() && next_addr >= addrs.len()) {
            let found = async {
                #[cfg(any(test, feature = "mock-edge"))]
                if cfg.discovery_stalls {
                    std::future::pending::<()>().await;
                }
                match &http {
                    Some(h) if cfg.edge.is_none() => edge::discover(h).await,
                    _ => cfg
                        .edge
                        .as_ref()
                        .map(|e| e.addrs.clone())
                        .unwrap_or_default(),
                }
            };
            // DNS lookups have no deadline of their own; a stop must not wait for them.
            addrs = tokio::select! {
                () = inner.cancel.cancelled() => break,
                a = found => a,
            };
            next_addr = 0;
        }
        let end = if let Some(addr) = addrs.get(next_addr % addrs.len().max(1)).copied() {
            session_no += 1;
            Session {
                creds: &creds,
                connector_id,
                managed,
                tunnel_id: inner.tunnel_id,
                session: session_no,
                routes: Arc::clone(&inner.routes),
                handler: Arc::clone(&handler),
                counters: Arc::clone(&inner.counters),
                limits: limits.clone(),
                cfg: &cfg,
                quic: quic.clone(),
                server_name: server_name.clone(),
                addr,
                previous_attempts: u8::try_from(failures.min(255)).unwrap_or(255),
                events: &events,
                cancel: inner.cancel.clone(),
            }
            .run()
            .await
        } else {
            SessionEnd::Closed {
                registered: false,
                reason: "no Edge address could be resolved".to_owned(),
                retry_after: None,
                lived: Duration::ZERO,
            }
        };
        match end {
            SessionEnd::Cancelled => break,
            SessionEnd::Refused { reason } => {
                inner.update(|s| {
                    s.last_error = Some(reason);
                    s.state = TunnelState::AuthFailed;
                });
                return;
            }
            SessionEnd::Closed {
                registered,
                reason,
                retry_after,
                lived,
            } => {
                if registered && lived >= Duration::from_secs(30) {
                    failures = 0;
                } else {
                    failures += 1;
                }
                next_addr += 1;
                if cfg.max_consecutive_failures.is_some_and(|m| failures >= m) {
                    inner.update(|s| {
                        s.consecutive_failures = failures;
                        s.last_error = Some(reason);
                        s.state = TunnelState::Failed;
                    });
                    return;
                }
                inner.update(|s| {
                    s.consecutive_failures = failures;
                    s.last_error = Some(reason);
                    if !s.state.terminal() && s.state != TunnelState::Stopping {
                        s.state = TunnelState::Retrying;
                    }
                });
                let delay = jittered(
                    cfg.backoff_base,
                    cfg.backoff_max,
                    failures.saturating_sub(1),
                )
                .max(
                    retry_after
                        .unwrap_or_default()
                        .min(Duration::from_secs(300)),
                );
                tokio::select! {
                    () = inner.cancel.cancelled() => break,
                    () = tokio::time::sleep(delay) => {}
                }
            }
        }
    }
    inner.update(|s| {
        if !s.state.terminal() {
            s.state = TunnelState::Stopped;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_and_stays_bounded() {
        let (b, m) = (Duration::from_secs(1), Duration::from_secs(60));
        for _ in 0..50 {
            let d0 = jittered(b, m, 0);
            assert!(d0 >= Duration::from_millis(500) && d0 <= Duration::from_secs(1));
            let d3 = jittered(b, m, 3);
            assert!(d3 >= Duration::from_secs(4) && d3 <= Duration::from_secs(8));
            assert!(jittered(b, m, 40) <= m);
        }
    }

    #[test]
    fn terminal_states_are_final() {
        let (tx, _rx) = watch::channel(TunnelStatus {
            state: TunnelState::Connecting,
            edge_location: None,
            config_version: None,
            consecutive_failures: 0,
            sessions: 0,
            last_error: None,
            requests: 0,
            answered_locally: 0,
            rejected_unsupported: 0,
            rejected_malformed: 0,
            abandoned: 0,
            configs_rejected: 0,
        });
        let inner = Inner {
            status: tx,
            routes: Arc::new(RouteStore::new(true)),
            counters: Arc::new(Counters::default()),
            cancel: CancellationToken::new(),
            task: Mutex::new(None),
            tunnel_id: None,
            quick: None,
        };
        inner.set_state(TunnelState::Stopping);
        inner.set_state(TunnelState::Ready);
        assert_eq!(inner.status.borrow().state, TunnelState::Stopping);
        inner.set_state(TunnelState::Stopped);
        inner.set_state(TunnelState::Connecting);
        assert_eq!(inner.status.borrow().state, TunnelState::Stopped);
    }
}
