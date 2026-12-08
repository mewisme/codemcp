//! Gateway-owned OpenAI tunnel: configured by windows over IPC, executed against the same MCP dispatcher as the
//! local listener. The API key lives only in this process's memory; it is never written to disk, logged or echoed.

use codemcp_mcp::{HeaderView, Ingress, McpServer};
use codemcp_openai_tunnel::{
    BoxFuture, CommandHandler, HandlerOutput, LinkState, Polled, SecretString, TunnelConfig,
    TunnelHandle, spawn,
};
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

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

struct Active {
    tunnel_id: String,
    handle: TunnelHandle,
}

/// Owns at most one tunnel connection.
pub struct TunnelManager {
    mcp: Arc<McpServer>,
    base_url: String,
    active: Mutex<Option<Active>>,
}

impl TunnelManager {
    /// Creates a manager serving `mcp` against `base_url` (the OpenAI API origin).
    pub fn new(mcp: Arc<McpServer>, base_url: String) -> Self {
        Self {
            mcp,
            base_url,
            active: Mutex::new(None),
        }
    }

    /// Replaces any running tunnel with one for `tunnel_id` using `api_key`.
    pub fn configure(&self, tunnel_id: &str, api_key: &str) -> Result<Value, ProtocolError> {
        let cfg = TunnelConfig::new(
            self.base_url.clone(),
            tunnel_id,
            SecretString::new(api_key),
            crate::VERSION,
        );
        let handle = spawn(
            cfg,
            Arc::new(McpHandler {
                mcp: Arc::clone(&self.mcp),
            }),
        )
        .map_err(|e| ProtocolError::new(ErrorCode::InvalidRequest, e.to_string()))?;
        let previous = self
            .active
            .lock()
            .map_err(|_| ProtocolError::new(ErrorCode::Internal, "tunnel state poisoned"))?
            .replace(Active {
                tunnel_id: tunnel_id.to_owned(),
                handle,
            });
        if let Some(old) = previous {
            tokio::spawn(old.handle.stop());
        }
        Ok(self.status())
    }

    /// Stops the tunnel and forgets the key.
    pub fn clear(&self) -> Value {
        let previous = self.active.lock().ok().and_then(|mut a| a.take());
        if let Some(old) = previous {
            tokio::spawn(old.handle.stop());
        }
        self.status()
    }

    /// Sanitized status: no key, no URL, no payloads.
    pub fn status(&self) -> Value {
        let Ok(a) = self.active.lock() else {
            return json!({"configured": false});
        };
        let Some(active) = a.as_ref() else {
            return json!({"configured": false});
        };
        let s = active.handle.status.borrow().clone();
        let state = match s.state {
            LinkState::Connecting => "connecting",
            LinkState::Connected => "connected",
            LinkState::Reconnecting => "reconnecting",
            LinkState::AuthFailed => "authFailed",
            LinkState::Stopped => "stopped",
        };
        json!({
            "configured": true,
            "tunnelId": active.tunnel_id,
            "state": state,
            "failures": s.failures,
            "nextRetryMs": s.next_retry_ms,
            "inFlight": s.in_flight,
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
        let previous = self.active.lock().ok().and_then(|mut a| a.take());
        if let Some(old) = previous {
            old.handle.stop().await;
        }
    }
}
