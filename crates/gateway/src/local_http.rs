//! The optional local Streamable HTTP transport.
//!
//! It is **off by default**. While off there is no listening socket, no bearer token and no `mcp-endpoint.json`.
//! Enabling binds loopback only with a fresh random bearer token and publishes the private descriptor atomically;
//! disabling closes the listener, revokes the token and the sessions it authenticated, and deletes the descriptor.
//! Re-enabling always rotates the token. Gateway IPC, the OpenAI tunnel, the Cloudflare tunnels and the OAuth origin
//! are separate services and are never touched by a toggle.
//!
//! The listener also accepts managed bearer tokens ([`crate::tokens`]). Once the owner switches the rotating system
//! token off, the descriptor carries only the URL.
//!
//! The owner's preference is the machine-scoped editor setting `codemcp.localHttp.enabled`, which the extension
//! applies through `localhttp.configure` whenever it connects. The gateway itself starts disabled.

use crate::endpoint::{random_token, write_json_private};
use crate::http::{HttpIngress, LOCAL_NONE_PRINCIPAL, LOCAL_PRINCIPAL, serve};
use crate::tokens::TokenStore;
use codemcp_mcp::McpServer;
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

struct Live {
    ingress: HttpIngress,
    url: String,
    token: String,
}

#[derive(Default)]
struct State {
    live: Option<Live>,
    /// Sanitized reason the last enable attempt failed (cleared by the next attempt).
    error: Option<String>,
}

/// Owns the optional loopback listener and its descriptor file.
pub struct LocalHttpService {
    mcp: Arc<McpServer>,
    tokens: Arc<TokenStore>,
    descriptor: PathBuf,
    port: u16,
    no_auth: Arc<AtomicBool>,
    /// Serializes toggles so concurrent requests from several windows cannot interleave bind and teardown.
    gate: tokio::sync::Mutex<()>,
    st: Mutex<State>,
}

impl LocalHttpService {
    /// Creates the (stopped) service. `descriptor` is the `mcp-endpoint.json` path, `port` the loopback port to ask
    /// for (0 = any free port).
    pub fn new(
        mcp: Arc<McpServer>,
        tokens: Arc<TokenStore>,
        descriptor: PathBuf,
        port: u16,
        no_auth: Arc<AtomicBool>,
    ) -> Self {
        Self {
            mcp,
            tokens,
            descriptor,
            port,
            no_auth,
            gate: tokio::sync::Mutex::new(()),
            st: Mutex::new(State::default()),
        }
    }

    fn st(&self) -> MutexGuard<'_, State> {
        self.st.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// URL of the running endpoint, if any.
    pub fn url(&self) -> Option<String> {
        self.st().live.as_ref().map(|l| l.url.clone())
    }

    /// `host:port` the listener is bound to, if running.
    pub fn bind_address(&self) -> Option<String> {
        self.st().live.as_ref().map(|l| l.ingress.addr.to_string())
    }

    /// Whether the listener is actually running (not merely requested).
    pub fn is_enabled(&self) -> bool {
        self.st().live.is_some()
    }

    /// Actual state. Never contains the token.
    pub fn status(&self) -> Value {
        let st = self.st();
        json!({
            "enabled": st.live.is_some(),
            "url": st.live.as_ref().map(|l| l.url.clone()),
            "error": st.error,
        })
    }

    /// Applies the owner's preference. Idempotent: enabling a running listener changes nothing (the token only
    /// rotates across a disable); disabling a stopped one is a no-op.
    pub async fn set_enabled(&self, enabled: bool) -> Result<Value, ProtocolError> {
        let _gate = self.gate.lock().await;
        if enabled {
            if !self.is_enabled() {
                self.start().await?;
            }
        } else {
            self.stop().await;
            self.st().error = None;
        }
        Ok(self.status())
    }

    async fn start(&self) -> Result<(), ProtocolError> {
        let fail = |this: &Self, message: &str| {
            this.st().error = Some(message.to_owned());
            ProtocolError::new(ErrorCode::Internal, message)
        };
        // Nothing usable may exist from an earlier run while a new listener comes up.
        let _ = std::fs::remove_file(&self.descriptor);
        let token = random_token().map_err(|_| fail(self, "entropy unavailable"))?;
        let ingress = serve(
            Arc::clone(&self.mcp),
            token.clone(),
            Arc::clone(&self.tokens),
            self.port,
            Arc::clone(&self.no_auth),
        )
        .await
        .map_err(|_| fail(self, "the local MCP port could not be opened"))?;
        let url = ingress.url();
        if self.write_descriptor(&url, &token).is_err() {
            // No listener without its descriptor, and no descriptor without its listener.
            ingress.stop_and_wait().await;
            let _ = std::fs::remove_file(&self.descriptor);
            return Err(fail(
                self,
                "the local MCP endpoint file could not be written",
            ));
        }
        let mut st = self.st();
        st.error = None;
        st.live = Some(Live {
            ingress,
            url,
            token,
        });
        Ok(())
    }

    /// The system token is only ever published while it is accepted.
    fn write_descriptor(&self, url: &str, token: &str) -> std::io::Result<()> {
        let pid = std::process::id();
        let body = if self.tokens.legacy_accepted() {
            json!({"url": url, "token": token, "pid": pid})
        } else {
            json!({"url": url, "pid": pid})
        };
        write_json_private(&self.descriptor, &body)
    }

    /// Applies a change of whether the system token is accepted: rewrites the descriptor and, when it no longer is,
    /// ends the sessions it opened.
    pub async fn legacy_changed(&self) -> Result<(), ProtocolError> {
        let _gate = self.gate.lock().await;
        if !self.tokens.legacy_accepted() {
            self.mcp.end_sessions_for(LOCAL_PRINCIPAL);
        }
        let live = self
            .st()
            .live
            .as_ref()
            .map(|l| (l.url.clone(), l.token.clone()));
        let Some((url, token)) = live else {
            return Ok(());
        };
        self.write_descriptor(&url, &token).map_err(|_| {
            // A stale descriptor must not keep publishing a refused token.
            let _ = std::fs::remove_file(&self.descriptor);
            ProtocolError::new(
                ErrorCode::Internal,
                "the local MCP endpoint file could not be written",
            )
        })
    }

    async fn stop(&self) {
        let live = self.st().live.take();
        // The descriptor goes first: a reader that finds it can no longer be handed a token that is about to die.
        let _ = std::fs::remove_file(&self.descriptor);
        if let Some(live) = live {
            live.ingress.stop_and_wait().await;
        }
        // Sessions the revoked token opened must not survive into a later enable.
        self.mcp.end_sessions_for(LOCAL_PRINCIPAL);
        self.mcp.end_sessions_for(LOCAL_NONE_PRINCIPAL);
    }

    /// Stops the listener and removes the descriptor (gateway shutdown).
    pub async fn shutdown(&self) {
        let _gate = self.gate.lock().await;
        self.stop().await;
    }
}
