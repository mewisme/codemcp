//! Gateway-owned Cloudflare tunnels: a Named Tunnel (production, Access-authenticated) and an optional Quick Tunnel
//! (development only). Both forward to their own loopback origin listener and share the single MCP dispatcher.
//! Credentials live in memory and in the child's environment only; status never contains them.

use crate::origin::{Origin, OriginAuth, OriginConfig, serve};
use codemcp_cloudflare::{
    AccessConfig, AccessVerifier, Cloudflared, CloudflaredConfig, Mode, ProcessState,
};
use codemcp_mcp::McpServer;
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;

struct Slot {
    origin: Origin,
    process: Cloudflared,
    detail: Value,
}

/// Owns the two (independent) Cloudflare tunnels.
pub struct CloudflareManager {
    mcp: Arc<McpServer>,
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

fn binary(p: &Value) -> Result<(PathBuf, Option<String>), ProtocolError> {
    let b = text(p, "binary", 1024)
        .ok_or_else(|| bad("binary (absolute path to cloudflared) is required"))?;
    let sha = p
        .get("sha256")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if let Some(s) = &sha
        && !(s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(bad("sha256 must be 64 hex characters"));
    }
    Ok((PathBuf::from(b), sha))
}

fn process_err(e: &codemcp_cloudflare::ProcessError) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, e.to_string())
}

impl CloudflareManager {
    /// Creates a manager serving `mcp`.
    pub fn new(mcp: Arc<McpServer>) -> Self {
        Self {
            mcp,
            named: Mutex::new(None),
            quick: Mutex::new(None),
        }
    }

    /// Starts (or replaces) the Named Tunnel.
    pub async fn configure_named(&self, p: &Value) -> Result<Value, ProtocolError> {
        let token = text(p, "token", 4096).ok_or_else(|| bad("tunnel token is required"))?;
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
        drop(slot);
        Ok(self.status().await)
    }

    /// Starts a Quick Tunnel after explicit acknowledgement. Returns the bearer token once (never part of status).
    pub async fn start_quick(&self, p: &Value) -> Result<Value, ProtocolError> {
        if p.get("acknowledge").and_then(Value::as_bool) != Some(true) {
            return Err(bad(
                "Quick Tunnels are public to anyone with the URL; acknowledge is required",
            ));
        }
        let (bin, sha) = binary(p)?;
        let token = crate::endpoint::random_token()
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "entropy unavailable"))?;
        let mut slot = self.quick.lock().await;
        if let Some(old) = slot.take() {
            old.origin.stop();
            old.process.stop().await;
        }
        let origin = serve(
            Arc::clone(&self.mcp),
            OriginConfig {
                auth: OriginAuth::QuickToken(token.clone()),
                scopes: vec![Category::Read],
                allowed_origins: Vec::new(),
                transport: "cloudflare-quick",
            },
            0,
        )
        .await
        .map_err(|_| ProtocolError::new(ErrorCode::Internal, "cannot open origin listener"))?;
        let port = origin.addr.port();
        let process = match Cloudflared::start(CloudflaredConfig {
            binary: bin,
            origin_port: port,
            mode: Mode::Quick,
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
        if let Some(old) = slot.lock().await.take() {
            old.origin.stop();
            old.process.stop().await;
        }
        Ok(self.status().await)
    }

    /// Sanitized status of both tunnels.
    pub async fn status(&self) -> Value {
        async fn one(s: &Mutex<Option<Slot>>, with_url: bool) -> Value {
            let g = s.lock().await;
            let Some(slot) = g.as_ref() else {
                return json!({"configured": false});
            };
            let st = slot.process.status.borrow().clone();
            let state = match st.state {
                ProcessState::Starting => "starting",
                ProcessState::Running => "running",
                ProcessState::Restarting => "restarting",
                ProcessState::Stopped => "stopped",
            };
            let mut v = json!({"configured": true, "state": state, "restarts": st.restarts, "cloudflaredVersion": st.version, "detail": slot.detail});
            if with_url {
                v["url"] = st.url.map_or(Value::Null, Value::String);
            }
            v
        }
        json!({"named": one(&self.named, false).await, "quick": one(&self.quick, true).await})
    }

    /// Stops everything (gateway shutdown).
    pub async fn shutdown(&self) {
        for s in [&self.named, &self.quick] {
            if let Some(old) = s.lock().await.take() {
                old.origin.stop();
                old.process.stop().await;
            }
        }
    }
}
