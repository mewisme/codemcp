//! Gateway-owned Cloudflare tunnels: a Named Tunnel (production) and an optional Quick Tunnel (temporary address).
//!
//! Both run as embedded connectors (`codemcp-cf-tunnel`): there is no `cloudflared` process, no origin listener and
//! no port. Requests arrive from the Cloudflare Edge as in-memory HTTP and are served by routers that authenticate
//! each request themselves (Cloudflare Access assertion, the OAuth origin, or the Quick bearer token). The connector
//! token only authenticates the connector to Cloudflare and never authorizes an MCP caller. Credentials live in
//! memory only; status never contains them.

use crate::access::Ingress;
use crate::hub::Hub;
use crate::origin::{OriginAuth, OriginConfig, router};
use crate::redial::{Attempts, Redial};
use crate::tunnel_http::{HostRoutes, RouteSource};
use codemcp_cf_tunnel::{
    EdgeOverride, RouteService, SecretString, TunnelClient, TunnelConfig, TunnelHandle,
    TunnelHttpHandler, TunnelMode, TunnelState, TunnelStatus, WaitError, parse_token,
};
use codemcp_cloudflare::{AccessConfig, AccessVerifier, JwksSource};
use codemcp_mcp::{MAX_REQUEST_BYTES, McpServer};
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

/// How long configuring waits for the connector to register before it reports the (still connecting) status.
const DEFAULT_READY_WAIT: Duration = Duration::from_secs(10);
const QUICK_READY_WAIT: Duration = Duration::from_secs(20);

/// Test seams. Empty in production.
#[doc(hidden)]
#[derive(Default, Clone)]
pub struct CloudflareSeams {
    /// Dial this (mock) Edge instead of Cloudflare.
    pub edge: Option<EdgeOverride>,
    /// Quick Tunnel API base URL.
    pub quick_service: Option<String>,
    /// Access key source instead of the team's JWKS endpoint.
    pub jwks: Option<Arc<dyn Fn() -> Box<dyn JwksSource> + Send + Sync>>,
    /// Shorter wait for the first registration.
    pub ready_wait: Option<Duration>,
}

struct Slot {
    handle: TunnelHandle,
    detail: Value,
    /// Only the Named Tunnel is kept alive across an end of its own.
    redo: Option<Redo>,
}

/// What it takes to start a Named Tunnel's connector again. Held in memory only, like the token inside `config`.
struct Redo {
    config: TunnelConfig,
    handler: Arc<dyn TunnelHttpHandler>,
    /// Identifies this configuration; a watcher of an older one stops.
    generation: u64,
    /// How many times the connector was started again.
    restarts: u32,
    /// When the next redial is due, while one is pending.
    retry_at: Option<Instant>,
}

/// Owns the two (independent) Cloudflare tunnels.
pub struct CloudflareManager {
    mcp: Arc<McpServer>,
    hub: Weak<Hub>,
    seams: CloudflareSeams,
    redial: Redial,
    next_generation: AtomicU64,
    named: Arc<Mutex<Option<Slot>>>,
    /// Hostname and `authMode` of the Named Tunnel that is being connected. It counts as set up meanwhile, so OAuth does
    /// not move away from an address that is about to answer.
    connecting: std::sync::Mutex<Option<(String, String)>>,
    quick: Mutex<Option<Slot>>,
    /// The owner's Quick Tunnel was started or stopped in this process, so there is nothing left to resume.
    quick_settled: AtomicBool,
    /// The Quick Tunnel that publishes the OAuth origin when no Named Tunnel is set up (started on demand).
    oauth_quick: Mutex<Option<Slot>>,
    /// One start at a time per Quick Tunnel; held instead of the slot, which status and stop need.
    quick_start: Mutex<()>,
    oauth_quick_start: Mutex<()>,
    /// Stops so far, per tunnel: a start that sees a new one keeps nothing.
    named_stops: AtomicU64,
    quick_stops: AtomicU64,
    oauth_quick_stops: AtomicU64,
}

fn bad(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

fn text<'a>(p: &'a Value, k: &str, max: usize) -> Option<&'a str> {
    p.get(k)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty() && v.len() <= max)
}

fn list(p: &Value, k: &str) -> Result<Vec<String>, ProtocolError> {
    match p.get(k) {
        None => Ok(Vec::new()),
        Some(Value::Array(a)) if a.len() <= 64 => a
            .iter()
            .map(|v| {
                v.as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 256)
                    .map(str::to_owned)
                    .ok_or_else(|| bad("list entries must be non-empty strings"))
            })
            .collect(),
        Some(_) => Err(bad("expected a list of at most 64 strings")),
    }
}

fn scopes(p: &Value) -> Result<Vec<Category>, ProtocolError> {
    let names = list(p, "scopes")?;
    if names.is_empty() {
        return Ok(vec![Category::Read]);
    }
    names
        .iter()
        .map(|n| match n.as_str() {
            "read" => Ok(Category::Read),
            "write" => Ok(Category::Write),
            "execute" => Ok(Category::Execute),
            "network" => Ok(Category::Network),
            "control" => Ok(Category::Control),
            _ => Err(bad("unknown scope")),
        })
        .collect()
}

fn flag(p: &Value, k: &str) -> bool {
    p.get(k).and_then(Value::as_bool) == Some(true)
}

/// Identifies a Named Tunnel configuration in status, without the token and without naming a caller, so that a window
/// can tell whether the settings it wants are the ones in effect. Two configurations that decide every request alike
/// have one digest: the lists are sets and callers compare without ASCII case. `namedDigest` in the extension's
/// `cloudflare.ts` computes the same value; both sides test the same vector.
fn config_digest(
    mode: &str,
    hostname: &str,
    team: &str,
    audience: &str,
    [callers, scopes, origins]: [Vec<String>; 3],
) -> String {
    let set = |mut v: Vec<String>| {
        v.sort_unstable();
        v.dedup();
        v
    };
    let callers = callers.iter().map(|c| c.to_ascii_lowercase()).collect();
    let canonical = json!([
        "codemcp.cloudflare.named.v1",
        mode,
        hostname,
        team,
        audience,
        set(callers),
        set(scopes),
        set(origins),
    ]);
    Sha256::digest(canonical.to_string().as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn hostname_ok(h: &str) -> bool {
    h.len() <= 253
        && h.contains('.')
        && h.split('.').all(|l| {
            !l.is_empty()
                && l.len() <= 63
                && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && !l.starts_with('-')
                && !l.ends_with('-')
        })
}

fn tunnel_config(base: TunnelConfig, seams: &CloudflareSeams) -> TunnelConfig {
    let mut c = base;
    c.max_request_body = MAX_REQUEST_BYTES;
    c.edge.clone_from(&seams.edge);
    c.quick_service.clone_from(&seams.quick_service);
    c
}

fn stopped_while_starting() -> ProtocolError {
    ProtocolError::new(
        ErrorCode::Cancelled,
        "the tunnel was stopped while it was starting",
    )
}

fn start_error(e: &codemcp_cf_tunnel::TunnelError) -> ProtocolError {
    // Token and provisioning errors are already free of secrets and response bodies.
    ProtocolError::new(ErrorCode::InvalidRequest, e.to_string())
}

/// Starts a tunnel and waits briefly for the connector to register. A definitive failure (the Edge refused the
/// connector for good) is an error and leaves nothing running; a slow connection is reported through status.
async fn start_and_wait(
    config: TunnelConfig,
    handler: Arc<dyn TunnelHttpHandler>,
    wait: Duration,
) -> Result<TunnelHandle, ProtocolError> {
    let handle = TunnelClient::connect(config, handler)
        .await
        .map_err(|e| start_error(&e))?;
    match handle.wait_ready(wait).await {
        Ok(()) | Err(WaitError::Timeout) => Ok(handle),
        Err(WaitError::Ended(_)) => {
            let reason = handle
                .status()
                .last_error
                .unwrap_or_else(|| "the tunnel could not connect".to_owned());
            handle.shutdown().await;
            Err(ProtocolError::new(ErrorCode::InvalidRequest, reason))
        }
    }
}

/// A connector in one of these states does not connect again by itself.
fn ended(state: TunnelState) -> bool {
    matches!(
        state,
        TunnelState::Failed
            | TunnelState::Stopped
            | TunnelState::Stopping
            | TunnelState::AuthFailed
    )
}

fn lock<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Marks the Named Tunnel as being connected for as long as it lives.
struct Connecting<'a>(&'a std::sync::Mutex<Option<(String, String)>>);

impl<'a> Connecting<'a> {
    fn announce(
        slot: &'a std::sync::Mutex<Option<(String, String)>>,
        hostname: &str,
        mode: &str,
    ) -> Self {
        *lock(slot) = Some((hostname.to_owned(), mode.to_owned()));
        Self(slot)
    }
}

impl Drop for Connecting<'_> {
    fn drop(&mut self) {
        *lock(self.0) = None;
    }
}

fn status_json(handle: &TunnelHandle, detail: &Value, quick: bool) -> Value {
    let s: TunnelStatus = handle.status();
    let routes = handle.routes_snapshot();
    let mut v = json!({
        "configured": true,
        "state": s.state.as_str(),
        "edgeLocation": s.edge_location,
        "configVersion": s.config_version,
        "routesReady": routes.is_some() || quick,
        "consecutiveFailures": s.consecutive_failures,
        "sessions": s.sessions,
        "lastError": s.last_error,
        "counters": {
            "requests": s.requests,
            "answeredLocally": s.answered_locally,
            "rejectedUnsupported": s.rejected_unsupported,
            "rejectedMalformed": s.rejected_malformed,
            "abandoned": s.abandoned,
            "configsRejected": s.configs_rejected,
        },
        "detail": detail,
    });
    if !quick {
        v["tunnelId"] = handle
            .tunnel_id()
            .map_or(Value::Null, |id| json!(id.to_string()));
        v["routes"] = routes.map_or(Value::Null, |r| {
            json!(
                r.routes
                    .iter()
                    .map(|route| json!({
                        "hostname": route.hostname,
                        "path": route.path,
                        "service": match &route.service {
                            RouteService::Handler(_) => "in-memory".to_owned(),
                            RouteService::Status(c) => format!("http_status:{c}"),
                        },
                    }))
                    .collect::<Vec<_>>()
            )
        });
    }
    v
}

impl CloudflareManager {
    /// Creates a manager serving `mcp`; `hub` resolves the OAuth origin for OAuth-mode Named Tunnels.
    pub fn new(
        mcp: Arc<McpServer>,
        hub: Weak<Hub>,
        seams: CloudflareSeams,
        redial: Redial,
    ) -> Self {
        Self {
            mcp,
            hub,
            seams,
            redial,
            next_generation: AtomicU64::new(0),
            named: Arc::new(Mutex::new(None)),
            connecting: std::sync::Mutex::new(None),
            quick: Mutex::new(None),
            quick_settled: AtomicBool::new(false),
            oauth_quick: Mutex::new(None),
            quick_start: Mutex::new(()),
            oauth_quick_start: Mutex::new(()),
            named_stops: AtomicU64::new(0),
            quick_stops: AtomicU64::new(0),
            oauth_quick_stops: AtomicU64::new(0),
        }
    }

    /// How often the Named Tunnel was stopped. A start reads this before it waits for anything, so a stop that
    /// arrives in between wins.
    pub(crate) fn named_stops(&self) -> u64 {
        self.named_stops.load(Ordering::SeqCst)
    }

    /// The owner stopped a tunnel, or another one took its place: nothing its callers hold outlives it.
    fn ended(&self, ingress: Ingress) {
        if let Some(hub) = self.hub.upgrade() {
            hub.end_ingress(ingress);
        }
    }

    fn ready_wait(&self, default: Duration) -> Duration {
        self.seams.ready_wait.unwrap_or(default)
    }

    fn access_verifier(
        &self,
        team: &str,
        audience: &str,
        allowed: Vec<String>,
    ) -> Result<AccessVerifier, ProtocolError> {
        let cfg = AccessConfig::new(team, audience, allowed);
        match &self.seams.jwks {
            Some(make) => AccessVerifier::new(cfg, make()),
            None => AccessVerifier::with_http(cfg),
        }
        .map_err(|e| bad(&e.to_string()))
    }

    /// Starts (or replaces) the Named Tunnel.
    ///
    /// `authMode` selects who may call through it: `access` (default; a Cloudflare Access assertion, the allow-list
    /// and scopes below) or `oauth` (the gateway's OAuth origin is published on `hostname`, which must be its https
    /// public host; OAuth keeps its own consent, tokens and scopes). The two never fall back to each other.
    ///
    /// With `onlyIfChanged` a tunnel that already runs exactly this configuration is kept: every window pushes its
    /// settings when it attaches, and the first push is enough. `stops_seen` is [`Self::named_stops`] as the request
    /// arrived: a stop since then cancels it.
    pub(crate) async fn configure_named(
        &self,
        p: &Value,
        stops_seen: u64,
    ) -> Result<Value, ProtocolError> {
        let token = text(p, "token", 16 * 1024).ok_or_else(|| bad("tunnel token is required"))?;
        let info = parse_token(token).map_err(|e| bad(&e.to_string()))?;
        let hostname = text(p, "hostname", 253)
            .map(str::to_ascii_lowercase)
            .filter(|h| hostname_ok(h))
            .ok_or_else(|| {
                bad("hostname must be the tunnel's public DNS name (no scheme, port or path)")
            })?;
        let mode = p
            .get("authMode")
            .and_then(Value::as_str)
            .unwrap_or("access");
        let (source, detail) = match mode {
            "access" => {
                let team = text(p, "teamDomain", 253)
                    .ok_or_else(|| bad("Cloudflare Access team domain is required"))?;
                let audience = text(p, "audience", 128)
                    .ok_or_else(|| bad("Access application audience tag is required"))?;
                let allowed = list(p, "allowed")?;
                if allowed.is_empty() {
                    return Err(bad(
                        "at least one allowed caller (email or service-token client id) is required; Access alone is not authorization",
                    ));
                }
                let scopes = scopes(p)?;
                let scope_names: Vec<String> =
                    scopes.iter().map(|c| c.as_str().to_owned()).collect();
                let allowed_origins = list(p, "allowedOrigins")?;
                let verifier = self.access_verifier(team, audience, allowed.clone())?;
                let r = router(
                    Arc::clone(&self.mcp),
                    OriginConfig {
                        auth: OriginAuth::Access {
                            verifier: Arc::new(verifier),
                            hostname: hostname.clone(),
                        },
                        scopes,
                        allowed_origins: allowed_origins.clone(),
                        transport: "cloudflare-named",
                    },
                );
                (
                    RouteSource::Fixed(r),
                    json!({"hostname": hostname, "authMode": "access", "scopes": scope_names, "allowedCallers": allowed.len(),
                        "configDigest": config_digest("access", &hostname, team, audience, [allowed, scope_names.clone(), allowed_origins])}),
                )
            }
            "oauth" => {
                let hub = self
                    .hub
                    .upgrade()
                    .ok_or_else(|| bad("the gateway is shutting down"))?;
                // OAuth follows this tunnel on its own (see `OAuthManager`); only an owner-chosen public URL on another
                // host conflicts. While OAuth is off the route answers 403 and nothing is published.
                if hub
                    .oauth_manager()
                    .and_then(|o| o.manual_public_host())
                    .is_some_and(|h| h != hostname)
                {
                    return Err(bad(
                        "hostname must equal the OAuth public host: OAuth is published on exactly one name",
                    ));
                }
                let tokens = Arc::clone(&hub.tokens);
                let bearer = router(
                    Arc::clone(&self.mcp),
                    OriginConfig {
                        auth: OriginAuth::NamedToken {
                            tokens: Arc::clone(&tokens),
                            hostname: hostname.clone(),
                            hub: self.hub.clone(),
                        },
                        scopes: crate::tokens::ALL_SCOPES.to_vec(),
                        allowed_origins: Vec::new(),
                        transport: "cloudflare-named",
                    },
                );
                (
                    RouteSource::Named {
                        hub: self.hub.clone(),
                        tokens,
                        bearer,
                    },
                    json!({"hostname": hostname, "authMode": "oauth",
                        "configDigest": config_digest("oauth", &hostname, "", "", Default::default())}),
                )
            }
            _ => return Err(bad("authMode must be access or oauth")),
        };
        if flag(p, "onlyIfChanged") && self.named_runs(&detail["configDigest"], token).await {
            return Ok(self.status().await);
        }
        let _connecting = Connecting::announce(&self.connecting, &hostname, mode);
        let handler: Arc<dyn TunnelHttpHandler> =
            Arc::new(HostRoutes::new(vec![(hostname, source)]));
        let config = tunnel_config(TunnelConfig::managed(SecretString::new(token)), &self.seams);
        let redo_config = config.clone();
        let redo_handler = Arc::clone(&handler);
        let mut detail = detail;
        detail["accountTag"] = json!(info.account_id);
        // Bring the replacement up before retiring the old connector (the Edge load-balances connectors of one
        // tunnel), so a reconfiguration is not an outage. A failed replacement leaves the old one running.
        let new = start_and_wait(config, handler, self.ready_wait(DEFAULT_READY_WAIT)).await?;
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);
        let (digest, tunnel) = (detail["configDigest"].clone(), new.tunnel_id());
        let mut slot = self.named.lock().await;
        if self.named_stops() != stops_seen {
            drop(slot);
            new.shutdown().await;
            return Err(stopped_while_starting());
        }
        let old = slot.replace(Slot {
            handle: new,
            detail,
            redo: Some(Redo {
                config: redo_config,
                handler: redo_handler,
                generation,
                restarts: 0,
                retry_at: None,
            }),
        });
        drop(slot);
        if let Some(old) = old {
            // The same tunnel with the same rules is a reconnect; its callers keep what they hold.
            let same = old.detail["configDigest"] == digest && old.handle.tunnel_id() == tunnel;
            old.handle.shutdown().await;
            if !same {
                self.ended(Ingress::Named);
            }
        }
        tokio::spawn(watch_named(
            Arc::downgrade(&self.named),
            generation,
            self.redial,
        ));
        Ok(self.status().await)
    }

    async fn named_runs(&self, digest: &Value, token: &str) -> bool {
        self.named.lock().await.as_ref().is_some_and(|s| {
            s.detail["configDigest"] == *digest
                && s.redo.as_ref().is_some_and(|r| {
                    matches!(&r.config.mode, TunnelMode::Managed { token: t } if t.expose() == token)
                })
        })
    }

    /// Starts a Quick Tunnel after explicit acknowledgement. Returns the bearer token once (never part of status).
    ///
    /// `resume` brings back the one the owner had on in a gateway that is gone. Several windows may ask, so it starts
    /// nothing (`resumed` is false) once a Quick Tunnel was started or stopped in this process.
    pub async fn start_quick(&self, p: &Value) -> Result<Value, ProtocolError> {
        if !flag(p, "acknowledge") {
            return Err(bad(
                "Quick Tunnels are public to anyone with the URL; acknowledge is required",
            ));
        }
        let token = crate::endpoint::random_token()
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "entropy unavailable"))?;
        let hostname = Arc::new(OnceLock::new());
        let tokens = self
            .hub
            .upgrade()
            .map(|h| Arc::clone(&h.tokens))
            .ok_or_else(|| bad("the gateway is shutting down"))?;
        let r = router(
            Arc::clone(&self.mcp),
            OriginConfig {
                auth: OriginAuth::QuickToken {
                    token: Some(token.clone()),
                    tokens: Arc::clone(&tokens),
                    hostname: Arc::clone(&hostname),
                },
                // For the per-run system token only, which nobody granted scopes to: managed tokens carry their own.
                scopes: vec![Category::Read],
                allowed_origins: Vec::new(),
                transport: "cloudflare-quick",
            },
        );
        let handler: Arc<dyn TunnelHttpHandler> = Arc::new(HostRoutes::any(r));
        let config = tunnel_config(TunnelConfig::quick(), &self.seams);
        // One Quick Tunnel at a time: the previous one ends before a new URL is requested. The slot itself is only
        // held to swap the handle, so status and stop answer while a start is slow.
        let stops = self.quick_stops.load(Ordering::SeqCst);
        let _start = self.quick_start.lock().await;
        if flag(p, "resume") && self.quick_settled.load(Ordering::Relaxed) {
            let mut s = self.status().await;
            s["resumed"] = json!(false);
            return Ok(s);
        }
        let old = self.quick.lock().await.take();
        if let Some(old) = old {
            old.handle.shutdown().await;
            self.ended(Ingress::Quick);
        }
        let handle = TunnelClient::connect(config, handler)
            .await
            .map_err(|e| start_error(&e))?;
        if let Some(q) = handle.quick() {
            let _ = hostname.set(q.hostname.clone());
        }
        match handle.wait_ready(self.ready_wait(QUICK_READY_WAIT)).await {
            Ok(()) | Err(WaitError::Timeout) => {}
            Err(WaitError::Ended(_)) => {
                let reason = handle
                    .status()
                    .last_error
                    .unwrap_or_else(|| "the tunnel could not connect".to_owned());
                handle.shutdown().await;
                return Err(ProtocolError::new(ErrorCode::InvalidRequest, reason));
            }
        }
        let mut slot = self.quick.lock().await;
        if self.quick_stops.load(Ordering::SeqCst) != stops {
            drop(slot);
            handle.shutdown().await;
            return Err(stopped_while_starting());
        }
        *slot = Some(Slot {
            handle,
            detail: json!({"scopes": ["read"], "development": true}),
            redo: None,
        });
        self.quick_settled.store(true, Ordering::Relaxed);
        drop(slot);
        let mut s = self.status().await;
        if tokens.legacy_accepted() {
            s["quick"]["token"] = Value::String(token);
        }
        Ok(s)
    }

    /// Whether a Named Tunnel is being connected right now.
    pub fn named_connecting(&self) -> bool {
        lock(&self.connecting).is_some()
    }

    /// The Named Tunnel's hostname and `authMode`, when one is set up or being connected.
    pub async fn named_plan(&self) -> Option<(String, String)> {
        let connecting = lock(&self.connecting).clone();
        if connecting.is_some() {
            return connecting;
        }
        let g = self.named.lock().await;
        let d = &g.as_ref()?.detail;
        Some((
            d["hostname"].as_str()?.to_owned(),
            d["authMode"].as_str().unwrap_or("access").to_owned(),
        ))
    }

    /// Whether the Quick Tunnel of the OAuth origin was started and has ended for good.
    pub async fn oauth_quick_ended(&self) -> bool {
        self.oauth_quick
            .lock()
            .await
            .as_ref()
            .is_some_and(|s| ended(s.handle.status().state))
    }

    /// The URL of the Quick Tunnel that publishes the OAuth origin, started when it is not running. The route
    /// answers OAuth only, on the assigned name; nothing else is served through it.
    pub async fn ensure_oauth_quick(&self) -> Result<String, ProtocolError> {
        let stops = self.oauth_quick_stops.load(Ordering::SeqCst);
        let _start = self.oauth_quick_start.lock().await;
        {
            let slot = self.oauth_quick.lock().await;
            if let Some(s) = slot.as_ref()
                && let Some(q) = s.handle.quick()
                && !ended(s.handle.status().state)
            {
                return Ok(q.url.clone());
            }
        }
        let old = self.oauth_quick.lock().await.take();
        if let Some(old) = old {
            old.handle.shutdown().await;
        }
        // Like a Named Tunnel in OAuth mode, the address also takes managed tokens (those granted the remote
        // connection), never the system token.
        let tokens = self
            .hub
            .upgrade()
            .map(|h| Arc::clone(&h.tokens))
            .ok_or_else(|| bad("the gateway is shutting down"))?;
        let hostname = Arc::new(std::sync::OnceLock::new());
        let bearer = router(
            Arc::clone(&self.mcp),
            OriginConfig {
                auth: OriginAuth::QuickToken {
                    token: None,
                    tokens,
                    hostname: Arc::clone(&hostname),
                },
                scopes: crate::tokens::ALL_SCOPES.to_vec(),
                allowed_origins: Vec::new(),
                transport: "cloudflare-quick",
            },
        );
        let handler: Arc<dyn TunnelHttpHandler> =
            Arc::new(HostRoutes::oauth_any(self.hub.clone(), bearer));
        let config = tunnel_config(TunnelConfig::quick(), &self.seams);
        let handle = start_and_wait(config, handler, self.ready_wait(QUICK_READY_WAIT)).await?;
        let url = handle
            .quick()
            .map(|q| q.url.clone())
            .ok_or_else(|| bad("the Quick Tunnel was not assigned an address"))?;
        if let Some(q) = handle.quick() {
            let _ = hostname.set(q.hostname.clone());
        }
        let mut slot = self.oauth_quick.lock().await;
        if self.oauth_quick_stops.load(Ordering::SeqCst) != stops {
            drop(slot);
            handle.shutdown().await;
            return Err(stopped_while_starting());
        }
        *slot = Some(Slot {
            handle,
            detail: json!({"oauth": true, "development": true}),
            redo: None,
        });
        Ok(url)
    }

    /// Stops the OAuth Quick Tunnel, if any.
    pub async fn stop_oauth_quick(&self) {
        self.oauth_quick_stops.fetch_add(1, Ordering::SeqCst);
        let old = self.oauth_quick.lock().await.take();
        if let Some(old) = old {
            old.handle.shutdown().await;
        }
    }

    /// Stops one tunnel (`named` or `quick`).
    pub async fn stop(&self, which: &str) -> Result<Value, ProtocolError> {
        // Counted before the lock: a start that is under way, or a resume that comes later, must not undo this stop.
        let (slot, ingress) = match which {
            "named" => {
                self.named_stops.fetch_add(1, Ordering::SeqCst);
                (&*self.named, Ingress::Named)
            }
            "quick" => {
                self.quick_settled.store(true, Ordering::Relaxed);
                self.quick_stops.fetch_add(1, Ordering::SeqCst);
                (&self.quick, Ingress::Quick)
            }
            _ => return Err(bad("mode must be named or quick")),
        };
        let old = slot.lock().await.take();
        if let Some(old) = old {
            old.handle.shutdown().await;
            self.ended(ingress);
        }
        Ok(self.status().await)
    }

    /// Whether a Named Tunnel and the owner's Quick Tunnel are set up, connected or not. One that is being changed right
    /// now counts as set up.
    pub(crate) fn present(&self) -> (bool, bool) {
        let set = |s: &Mutex<Option<Slot>>| s.try_lock().map_or(true, |g| g.is_some());
        (set(&self.named), set(&self.quick))
    }

    /// Sanitized status of both tunnels.
    pub async fn status(&self) -> Value {
        async fn one(s: &Mutex<Option<Slot>>, quick: bool) -> Value {
            let g = s.lock().await;
            let Some(slot) = g.as_ref() else {
                return json!({"configured": false});
            };
            let mut v = status_json(&slot.handle, &slot.detail, quick);
            if let Some(redo) = &slot.redo {
                v["restarts"] = json!(redo.restarts);
                if let Some(at) = redo.retry_at {
                    v["nextRetryMs"] = json!(
                        u64::try_from(at.saturating_duration_since(Instant::now()).as_millis())
                            .unwrap_or(u64::MAX)
                    );
                    // A connector that stopped and is about to be started again is retrying, not finished.
                    if v["state"] == TunnelState::Stopped.as_str() {
                        v["state"] = json!(TunnelState::Retrying.as_str());
                    }
                }
            }
            if quick {
                v["url"] = slot
                    .handle
                    .quick()
                    .map_or(Value::Null, |q| Value::String(q.url.clone()));
            }
            v
        }
        json!({
            "named": one(&self.named, false).await,
            "quick": one(&self.quick, true).await,
            "oauthQuick": one(&self.oauth_quick, true).await,
        })
    }

    /// Stops everything (gateway shutdown).
    pub async fn shutdown(&self) {
        for stops in [
            &self.named_stops,
            &self.quick_stops,
            &self.oauth_quick_stops,
        ] {
            stops.fetch_add(1, Ordering::SeqCst);
        }
        for s in [&*self.named, &self.quick, &self.oauth_quick] {
            let old = s.lock().await.take();
            if let Some(old) = old {
                old.handle.shutdown().await;
            }
        }
    }
}

/// The Named Tunnel slot, when it still holds configuration number `generation`.
fn current_named(g: &mut Option<Slot>, generation: u64) -> Option<&mut Slot> {
    g.as_mut()
        .filter(|s| s.redo.as_ref().is_some_and(|r| r.generation == generation))
}

/// Keeps one Named Tunnel configuration's connector alive: when it ended on its own (the Edge refused it, it
/// stopped) it waits one step longer than the previous time and connects again with the stored settings. It ends
/// as soon as the slot is stopped, replaced or the gateway shuts down, so a user's stop is never undone.
async fn watch_named(slot: Weak<Mutex<Option<Slot>>>, generation: u64, redial: Redial) {
    let mut attempts = Attempts::default();
    loop {
        tokio::time::sleep(redial.poll()).await;
        let Some(strong) = slot.upgrade() else {
            return;
        };
        let wait = {
            let mut g = strong.lock().await;
            let Some(s) = current_named(&mut g, generation) else {
                return;
            };
            let state = s.handle.status().state;
            if !matches!(
                state,
                TunnelState::AuthFailed | TunnelState::Failed | TunnelState::Stopped
            ) {
                if state == TunnelState::Ready {
                    attempts.serving(Instant::now(), &redial);
                } else {
                    attempts.not_serving();
                }
                continue;
            }
            attempts.not_serving();
            let wait = attempts.next_delay(&redial);
            if let Some(redo) = s.redo.as_mut() {
                redo.retry_at = Some(Instant::now() + wait);
            }
            wait
        };
        drop(strong);
        let due = Instant::now() + wait;
        loop {
            let left = due.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            tokio::time::sleep(left.min(redial.poll())).await;
            let Some(strong) = slot.upgrade() else {
                return;
            };
            if current_named(&mut *strong.lock().await, generation).is_none() {
                return;
            }
        }
        let Some(strong) = slot.upgrade() else {
            return;
        };
        let (config, handler) = {
            let mut g = strong.lock().await;
            let Some(s) = current_named(&mut g, generation) else {
                return;
            };
            let Some(redo) = s.redo.as_mut() else {
                return;
            };
            redo.retry_at = None;
            (redo.config.clone(), Arc::clone(&redo.handler))
        };
        // Connect outside the lock: status and stop stay answerable meanwhile. A failed attempt leaves the ended
        // handle in place, so the next look finds it still ended and waits one step longer.
        let Ok(handle) = TunnelClient::connect(config, handler).await else {
            continue;
        };
        let old = {
            let mut g = strong.lock().await;
            match current_named(&mut g, generation) {
                Some(s) => {
                    if let Some(redo) = s.redo.as_mut() {
                        redo.restarts = redo.restarts.saturating_add(1);
                    }
                    Some(std::mem::replace(&mut s.handle, handle))
                }
                None => {
                    // Stopped or replaced while connecting: the new connector is not wanted.
                    drop(g);
                    handle.shutdown().await;
                    return;
                }
            }
        };
        if let Some(old) = old {
            old.shutdown().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::config_digest;

    fn list(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| (*s).to_owned()).collect()
    }

    /// The same vector as in `cloudflare.test.ts`: the extension computes this digest on its own.
    #[test]
    fn the_configuration_digest_matches_the_extension_and_ignores_what_decides_nothing() {
        let digest = |callers: &[&str], scopes: &[&str], origins: &[&str]| {
            config_digest(
                "access",
                "mcp.example.com",
                "acme.cloudflareaccess.com",
                "aud-xyz",
                [list(callers), list(scopes), list(origins)],
            )
        };
        let odd = "é\"\\\u{7f}\u{2028}\u{1}";
        let a = "https://a.example.com";
        let b = "https://b.example.com";
        let wanted = "f5b5a4c93b5ef9c2aab6fa8ef93cde1f52a894b2b38ceb2a5ef0c22693137154";
        assert_eq!(
            digest(
                &[
                    "Bob@example.com",
                    "alice@example.com",
                    "bob@example.com",
                    odd
                ],
                &["write", "read"],
                &[b, a]
            ),
            wanted
        );
        assert_eq!(
            digest(
                &[odd, "alice@example.com", "bob@example.com"],
                &["read", "write", "read"],
                &[a, b, a]
            ),
            wanted
        );
        assert_ne!(
            digest(
                &[odd, "alice@example.com", "carol@example.com"],
                &["read", "write"],
                &[a, b]
            ),
            wanted
        );
    }
}
