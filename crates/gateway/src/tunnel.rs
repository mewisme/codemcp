//! Gateway-owned OpenAI tunnel: configured by windows over IPC, executed against the same MCP dispatcher as the
//! local listener. The API key lives only in this process's memory; it is never written to disk, logged or echoed.

use crate::redial::{Attempts, Redial};
use codemcp_mcp::{HeaderView, Ingress, McpServer};
use codemcp_openai_tunnel::{
    BoxFuture, CommandHandler, HandlerOutput, LinkState, Polled, SecretString, TunnelConfig,
    TunnelHandle, spawn,
};
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Instant;

/// Principal id for everything that arrives through the OpenAI tunnel.
pub const OPENAI_PRINCIPAL: &str = "openai-tunnel";

struct McpHandler {
    mcp: Arc<McpServer>,
}

impl CommandHandler for McpHandler {
    fn jsonrpc(&self, cmd: &Polled, message: Value) -> BoxFuture<HandlerOutput> {
        let mcp = Arc::clone(&self.mcp);
        let session = cmd.header("mcp-session-id").map(str::to_owned);
        let version = cmd.header("mcp-protocol-version").map(str::to_owned);
        let method = cmd.header("mcp-method").map(str::to_owned);
        let name = cmd.header("mcp-name").map(str::to_owned);
        Box::pin(async move {
            let raw = serde_json::to_vec(&message).unwrap_or_default();
            let ing = Ingress {
                caller: OPENAI_PRINCIPAL,
                transport: "openai-tunnel",
                session: session.as_deref(),
                headers: HeaderView {
                    protocol_version: version.as_deref(),
                    method: method.as_deref(),
                    name: name.as_deref(),
                },
                require_mirrored_headers: false,
                scopes: None,
            };
            let reply = mcp.handle(&ing, &raw).await;
            let mut headers = Vec::new();
            if let Some(sid) = reply.session_id {
                headers.push(("Mcp-Session-Id".to_owned(), sid));
            }
            HandlerOutput {
                status: reply.status,
                headers,
                body: reply.body,
            }
        })
    }

    fn terminate_session(&self, cmd: &Polled) -> BoxFuture<u16> {
        let ended = cmd
            .header("mcp-session-id")
            .is_some_and(|id| self.mcp.end_session(id, OPENAI_PRINCIPAL));
        Box::pin(async move { if ended { 204 } else { 404 } })
    }
}

/// The configured tunnel. A slot that is present is wanted: it is only ever removed by `clear`, a replacement or
/// shutdown, so a handle that ended on its own is started again by [`watch`] from the settings kept here (in
/// memory only, like the key).
struct Active {
    tunnel_id: String,
    /// SHA-256 of the key, to recognise the same configuration. Never part of status.
    key_digest: [u8; 32],
    cfg: TunnelConfig,
    handler: Arc<dyn CommandHandler>,
    handle: TunnelHandle,
    /// Identifies this configuration; a watcher of an older one stops.
    generation: u64,
    /// How many times the connection was started again.
    restarts: u32,
    /// When the next redial is due, while one is pending.
    retry_at: Option<Instant>,
}

#[derive(Default)]
struct Shared {
    active: Mutex<Option<Active>>,
    next_generation: AtomicU64,
}

fn lock(m: &Mutex<Option<Active>>) -> MutexGuard<'_, Option<Active>> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Owns at most one tunnel connection.
pub struct TunnelManager {
    mcp: Arc<McpServer>,
    base_url: String,
    redial: Redial,
    shared: Arc<Shared>,
}

impl TunnelManager {
    /// Creates a manager serving `mcp` against `base_url` (the OpenAI API origin). A tunnel that ends on its own is
    /// started again at the pace of `redial`.
    pub fn new(mcp: Arc<McpServer>, base_url: String, redial: Redial) -> Self {
        Self {
            mcp,
            base_url,
            redial,
            shared: Arc::new(Shared::default()),
        }
    }

    /// Replaces any running tunnel with one for `tunnel_id` using `api_key`. Returns whether that ended a tunnel with
    /// another id, which has then stopped serving.
    pub async fn configure(&self, tunnel_id: &str, api_key: &str) -> Result<bool, ProtocolError> {
        let cfg = TunnelConfig::new(
            self.base_url.clone(),
            tunnel_id,
            SecretString::new(api_key),
            crate::VERSION,
        );
        let handler: Arc<dyn CommandHandler> = Arc::new(McpHandler {
            mcp: Arc::clone(&self.mcp),
        });
        let handle = spawn(cfg.clone(), Arc::clone(&handler))
            .map_err(|e| ProtocolError::new(ErrorCode::InvalidRequest, e.to_string()))?;
        let generation = self.shared.next_generation.fetch_add(1, Ordering::Relaxed);
        let previous = lock(&self.shared.active).replace(Active {
            tunnel_id: tunnel_id.to_owned(),
            key_digest: Sha256::digest(api_key.as_bytes()).into(),
            cfg,
            handler,
            handle,
            generation,
            restarts: 0,
            retry_at: None,
        });
        tokio::spawn(watch(Arc::downgrade(&self.shared), generation, self.redial));
        let Some(old) = previous else {
            return Ok(false);
        };
        let other = old.tunnel_id != tunnel_id;
        if other {
            old.handle.stop().await;
        } else {
            tokio::spawn(old.handle.stop());
        }
        Ok(other)
    }

    /// Whether a tunnel with this id and key is configured: every window pushes its settings when it attaches, and the
    /// first push is enough.
    pub fn runs(&self, tunnel_id: &str, api_key: &str) -> bool {
        let key_digest: [u8; 32] = Sha256::digest(api_key.as_bytes()).into();
        lock(&self.shared.active)
            .as_ref()
            .is_some_and(|a| a.tunnel_id == tunnel_id && a.key_digest == key_digest)
    }

    /// Stops the tunnel and forgets the key. Returns whether there was one; it has then stopped serving.
    pub async fn clear(&self) -> bool {
        let previous = lock(&self.shared.active).take();
        let Some(old) = previous else {
            return false;
        };
        old.handle.stop().await;
        true
    }

    /// Sanitized status: no key, no URL, no payloads.
    pub fn status(&self) -> Value {
        let a = lock(&self.shared.active);
        let Some(active) = a.as_ref() else {
            return json!({"configured": false});
        };
        let s = active.handle.status.borrow().clone();
        // A rejected credential stays visible as such while the redial waits; a stopped connection that is about to
        // be started again is a reconnect, not a dead end.
        let state = match s.state {
            LinkState::Connecting => "connecting",
            LinkState::Connected => "connected",
            LinkState::Reconnecting => "reconnecting",
            LinkState::AuthFailed => "authFailed",
            LinkState::Stopped if active.retry_at.is_some() => "reconnecting",
            LinkState::Stopped => "stopped",
        };
        let next_retry_ms = match active.retry_at {
            Some(at) => Some(
                u64::try_from(at.saturating_duration_since(Instant::now()).as_millis())
                    .unwrap_or(u64::MAX),
            ),
            None => s.next_retry_ms,
        };
        json!({
            "configured": true,
            "tunnelId": active.tunnel_id,
            "state": state,
            "failures": s.failures,
            "nextRetryMs": next_retry_ms,
            "restarts": active.restarts,
            "inFlight": s.in_flight,
            "queued": s.queued,
            "completed": s.completed,
            "expired": s.expired,
            "duplicates": s.duplicates,
            "lastPollMs": s.last_poll_ms,
            "lastError": s.last_error,
            "rejectedStatus": s.rejected_status,
            "lastSuccessUnixMs": s.last_success_unix_ms,
        })
    }

    /// Stops any running tunnel (gateway shutdown).
    pub async fn shutdown(&self) {
        let previous = lock(&self.shared.active).take();
        if let Some(old) = previous {
            old.handle.stop().await;
        }
    }
}

/// Whether `generation` is still the configured tunnel.
fn current(shared: &Shared, generation: u64) -> bool {
    lock(&shared.active)
        .as_ref()
        .is_some_and(|a| a.generation == generation)
}

/// Keeps one configuration's tunnel alive: when the connection ended on its own (credential rejected, stopped, or
/// its task died) it waits one step longer than the previous time and starts it again from the stored settings. It
/// ends as soon as the slot is cleared or replaced, so a user's stop is never undone.
async fn watch(shared: Weak<Shared>, generation: u64, redial: Redial) {
    let mut attempts = Attempts::default();
    loop {
        tokio::time::sleep(redial.poll()).await;
        let Some(strong) = shared.upgrade() else {
            return;
        };
        let wait = {
            let mut g = lock(&strong.active);
            let Some(active) = g.as_mut().filter(|a| a.generation == generation) else {
                return;
            };
            let state = active.handle.status.borrow().state;
            let ended = active.handle.is_finished()
                || matches!(state, LinkState::AuthFailed | LinkState::Stopped);
            if !ended {
                if state == LinkState::Connected {
                    attempts.serving(Instant::now(), &redial);
                } else {
                    attempts.not_serving();
                }
                continue;
            }
            attempts.not_serving();
            let wait = attempts.next_delay(&redial);
            active.retry_at = Some(Instant::now() + wait);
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
            match shared.upgrade() {
                Some(s) if current(&s, generation) => {}
                _ => return,
            }
        }
        let Some(strong) = shared.upgrade() else {
            return;
        };
        let mut g = lock(&strong.active);
        let Some(active) = g.as_mut().filter(|a| a.generation == generation) else {
            return;
        };
        active.retry_at = None;
        // The settings were validated when they were configured, so this does not fail; if it ever did, the next
        // look finds the old handle still ended and waits again.
        if let Ok(handle) = spawn(active.cfg.clone(), Arc::clone(&active.handler)) {
            let old = std::mem::replace(&mut active.handle, handle);
            active.restarts = active.restarts.saturating_add(1);
            tokio::spawn(old.stop());
        }
    }
}
