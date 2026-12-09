//! Gateway-owned Cloudflare tunnels: a Named Tunnel (production) and an optional Quick Tunnel (development only).
//!
//! Both run as embedded connectors (`codemcp-cf-tunnel`): there is no `cloudflared` process, no origin listener and
//! no port. Requests arrive from the Cloudflare Edge as in-memory HTTP and are served by routers that authenticate
//! each request themselves (Cloudflare Access assertion, the OAuth origin, or the Quick bearer token). The connector
//! token only authenticates the connector to Cloudflare and never authorizes an MCP caller. Credentials live in
//! memory only; status never contains them.

use crate::origin::{Origin, OriginAuth, OriginConfig, serve};
use codemcp_cloudflare::{
    AccessConfig, AccessVerifier, Cloudflared, CloudflaredConfig, Mode, ProcessState,
};
use codemcp_cloudflare::{AccessConfig, AccessVerifier, JwksSource};
use codemcp_mcp::{MAX_REQUEST_BYTES, McpServer};
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;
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
}

/// Owns the two (independent) Cloudflare tunnels.
pub struct CloudflareManager {
    mcp: Arc<McpServer>,
    hub: Weak<Hub>,
    seams: CloudflareSeams,
    named: Mutex<Option<Slot>>,
    quick: Mutex<Option<Slot>>,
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

fn start_error(e: &codemcp_cf_tunnel::TunnelError) -> ProtocolError {
    // Token and provisioning errors are already free of secrets and response bodies.
    ProtocolError::new(ErrorCode::InvalidRequest, e.to_string())
}

impl CloudflareManager {
    /// Creates a manager serving `mcp`; `hub` resolves the OAuth origin for OAuth-mode Named Tunnels.
    pub fn new(mcp: Arc<McpServer>, hub: Weak<Hub>, seams: CloudflareSeams) -> Self {
        Self {
            mcp,
            hub,
            seams,
            named: Mutex::new(None),
            quick: Mutex::new(None),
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
    pub async fn configure_named(&self, p: &Value) -> Result<Value, ProtocolError> {
        let token = text(p, "token", 16 * 1024).ok_or_else(|| bad("tunnel token is required"))?;
        let info = parse_token(token).map_err(|e| bad(&e.to_string()))?;
        let hostname = text(p, "hostname", 253)
            .map(str::to_ascii_lowercase)
            .filter(|h| hostname_ok(h))
            .ok_or_else(|| {
                bad("hostname must be the tunnel's public DNS name (no scheme, port or path)")
            })?;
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
        let port = p
            .get("originPort")
            .and_then(Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
            .filter(|v| *v >= 1024)
            .ok_or_else(|| {
                bad("originPort (1024-65535) is required: the tunnel route must point at it")
            })?;
        let (bin, sha) = binary(p)?;
        let scopes = scopes(p)?;
        let verifier =
            AccessVerifier::with_http(AccessConfig::new(team, audience, allowed.clone()))
                .map_err(|e| bad(&e.to_string()))?;

        let mut slot = self.named.lock().await;
        if let Some(old) = slot.take() {
            old.origin.stop();
            old.process.stop().await;
        }
        let origin = serve(
            Arc::clone(&self.mcp),
            OriginConfig { auth: OriginAuth::Access { verifier: Arc::new(verifier), hostname: hostname.clone() }, scopes: scopes.clone(), allowed_origins: list(p, "allowedOrigins")?, transport: "cloudflare-named" },
            port,
        )
        .await
        .map_err(|_| bad("origin port is not available; choose another port and update the tunnel's service URL"))?;
        let process = match Cloudflared::start(CloudflaredConfig {
            binary: bin,
            origin_port: port,
            mode: Mode::Named {
                token: token.to_owned(),
            },
            expected_sha256: sha,
        })
        .await
        {
            Ok(p) => p,
            Err(e) => {
                origin.stop();
                return Err(process_err(&e));
            }
        };
        *slot = Some(Slot {
            origin,
            process,
            detail: json!({"hostname": hostname, "originPort": port, "scopes": scopes.iter().map(|c| c.as_str()).collect::<Vec<_>>(), "allowedCallers": allowed.len()}),
        });
        if let Some(old) = old {
            old.handle.shutdown().await;
        }
        Ok(self.status().await)
    }

    /// Starts a Quick Tunnel after explicit acknowledgement. Returns the bearer token once (never part of status).
    pub async fn start_quick(&self, p: &Value) -> Result<Value, ProtocolError> {
        if p.get("acknowledge").and_then(Value::as_bool) != Some(true) {
            return Err(bad(
                "Quick Tunnels are public to anyone with the URL; acknowledge is required",
            ));
        }
        let token = crate::endpoint::random_token()
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "entropy unavailable"))?;
        let hostname = Arc::new(OnceLock::new());
        let r = router(
            Arc::clone(&self.mcp),
            OriginConfig {
                auth: OriginAuth::QuickToken {
                    token: token.clone(),
                    hostname: Arc::clone(&hostname),
                },
                scopes: vec![Category::Read],
                allowed_origins: Vec::new(),
                transport: "cloudflare-quick",
            },
        );
        let handler: Arc<dyn TunnelHttpHandler> = Arc::new(HostRoutes::any(r));
        let config = tunnel_config(TunnelConfig::quick(), &self.seams);
        // One Quick Tunnel at a time: the previous one ends before a new URL is requested.
        let mut slot = self.quick.lock().await;
        if let Some(old) = slot.take() {
            old.handle.shutdown().await;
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
        *slot = Some(Slot {
            handle,
            detail: json!({"scopes": ["read"], "development": true}),
        });
        drop(slot);
        let mut s = self.status().await;
        s["quick"]["token"] = Value::String(token);
        Ok(s)
    }

    /// Stops one tunnel (`named` or `quick`).
    pub async fn stop(&self, which: &str) -> Result<Value, ProtocolError> {
        let slot = match which {
            "named" => &self.named,
            "quick" => &self.quick,
            _ => return Err(bad("mode must be named or quick")),
        };
        let old = slot.lock().await.take();
        if let Some(old) = old {
            old.handle.shutdown().await;
        }
        Ok(self.status().await)
    }

    /// Sanitized status of both tunnels.
    pub async fn status(&self) -> Value {
        async fn one(s: &Mutex<Option<Slot>>, quick: bool) -> Value {
            let g = s.lock().await;
            let Some(slot) = g.as_ref() else {
                return json!({"configured": false});
            };
            let mut v = status_json(&slot.handle, &slot.detail, quick);
            if quick {
                v["url"] = slot
                    .handle
                    .quick()
                    .map_or(Value::Null, |q| Value::String(q.url.clone()));
            }
            v
        }
        json!({"named": one(&self.named, false).await, "quick": one(&self.quick, true).await})
    }

    /// Stops everything (gateway shutdown).
    pub async fn shutdown(&self) {
        for s in [&self.named, &self.quick] {
            let old = s.lock().await.take();
            if let Some(old) = old {
                old.handle.shutdown().await;
            }
        }
    }
}
