//! Gateway startup: owner lock, database, listener, endpoint file.

use crate::backend::HubBackend;
use crate::config::Config;
use crate::conn::{accept_loop, bind};
use crate::endpoint::{EndpointFile, random_token, write_endpoint, write_json_private};
use crate::http::{HttpIngress, serve as serve_http};
use crate::hub::Hub;
use crate::tools;
use codemcp_coordinator::{CoordError, Coordinator, LockOutcome, OwnerLock, State, try_owner_lock};
use codemcp_mcp::{McpServer, Registry};
use std::sync::Arc;
use tokio::task::JoinHandle;

/// Why the gateway could not start.
#[derive(Debug)]
pub enum StartError {
    /// Another live gateway owns this state directory.
    Busy,
    /// I/O failure (message sanitized by the caller).
    Io(std::io::Error),
    /// Coordination database could not be opened.
    Storage(String),
}

impl From<std::io::Error> for StartError {
    fn from(e: std::io::Error) -> Self {
        StartError::Io(e)
    }
}

/// A running gateway.
pub struct Running {
    /// Shared state (also the entry point for the MCP layer's `execute`).
    pub hub: Arc<Hub>,
    /// The MCP dispatcher shared by every ingress.
    pub mcp: Arc<McpServer>,
    /// Local loopback MCP listener.
    pub http: HttpIngress,
    /// Pipe name or socket path clients connect to.
    pub endpoint: String,
    /// Configuration in force.
    pub cfg: Config,
    accept: JoinHandle<()>,
    sweeper: JoinHandle<()>,
    ticker: JoinHandle<()>,
    _lock: OwnerLock,
}

fn unix_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(0))
}

fn open_db(cfg: &Config) -> Result<(Coordinator, bool), StartError> {
    match Coordinator::open(&cfg.db_path()) {
        Ok(c) => Ok((c, false)),
        Err(CoordError::Storage(m)) if m == "NotADatabase" || m == "DatabaseCorrupt" => {
            // Quarantine the damaged file, then start a database whose generations are above anything issued before.
            let stamp = unix_secs();
            let quarantine = cfg
                .state_dir
                .join(format!("coordinator.db.corrupt-{stamp}"));
            std::fs::rename(cfg.db_path(), quarantine)?;
            for ext in ["-wal", "-shm"] {
                let _ = std::fs::remove_file(cfg.state_dir.join(format!("coordinator.db{ext}")));
            }
            let fresh = Coordinator::open_fresh(&cfg.db_path(), stamp)
                .map_err(|e| StartError::Storage(e.to_string()))?;
            Ok((fresh, true))
        }
        Err(e) => Err(StartError::Storage(e.to_string())),
    }
}

/// Test hooks for [`start_with`]. Empty in production.
#[doc(hidden)]
#[derive(Default, Clone)]
pub struct StartOptions {
    /// Seams of the managed agent runtime.
    pub managed: crate::managed::Seams,
}

/// Becomes the owner and starts serving. Must run inside a Tokio runtime.
pub async fn start(cfg: Config) -> Result<Running, StartError> {
    start_with(cfg, StartOptions::default()).await
}

/// [`start`] with test hooks.
#[doc(hidden)]
pub async fn start_with(cfg: Config, options: StartOptions) -> Result<Running, StartError> {
    cfg.ensure_state_dir()?;
    let lock = match try_owner_lock(&cfg.lock_path())? {
        LockOutcome::Acquired(l) => l,
        LockOutcome::Busy => return Err(StartError::Busy),
    };
    let (mut coord, recovered) = open_db(&cfg)?;
    let held = coord
        .lease()
        .map(|l| matches!(l.state, State::Active | State::Transferring))
        .unwrap_or(false);
    let token = random_token()?;
    let hub = Hub::new(coord, cfg.clone(), token.clone(), recovered);
    let (listener, endpoint) = bind(&cfg)?;
    write_endpoint(
        &cfg.endpoint_path(),
        &EndpointFile {
            endpoint: endpoint.clone(),
            pid: std::process::id(),
            version: crate::VERSION.to_owned(),
            protocol_version: codemcp_protocol::PROTOCOL_VERSION,
            token,
        },
    )?;
    if held {
        hub.start_holder_grace();
    }
    let managed =
        crate::managed::ManagedRuntime::open(Arc::downgrade(&hub), &cfg.state_dir, options.managed);
    hub.set_managed(Arc::clone(&managed));
    let ticker = managed.start();
    let accept = tokio::spawn(accept_loop(Arc::clone(&hub), listener));
    // Browser sessions belong to one workspace generation: when the lease changes or ends they are closed.
    let sweeper = {
        let hub = Arc::clone(&hub);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                let current = hub
                    .lease()
                    .ok()
                    .filter(|l| l.state == State::Active)
                    .and_then(|l| u64::try_from(l.generation).ok());
                if let Some(m) = hub.managed() {
                    m.fence_workspace(current.and_then(|g| i64::try_from(g).ok()));
                }
                hub.browser.fence(current).await;
            }
        })
    };
    let registry =
        Registry::new(tools::tools(), tools::resources()).map_err(StartError::Storage)?;
    // One short sentence about the advisory fan-out tool, left out when the owner configured fan-out `off`.
    let instructions = if managed.config().fanout_mode == codemcp_agents::managed::FanoutMode::Off {
        "CodeMCP exposes the single active VS Code workspace. Tools fail with NotActive until the user activates a window in the editor.".to_owned()
    } else {
        "CodeMCP exposes the single active VS Code workspace. Tools fail with NotActive until the user activates a window in the editor. To split work across managed agents, agent_fanout gives advice and starts nothing.".to_owned()
    };
    let mcp = Arc::new(McpServer::new(
        registry,
        Arc::new(HubBackend::new(Arc::clone(&hub))),
        "codemcp",
        crate::VERSION,
        &instructions,
    ));
    let tunnels = Arc::new(crate::tunnel::TunnelManager::new(
        Arc::clone(&mcp),
        cfg.openai_base_url.clone(),
    ));
    hub.set_tunnels(Arc::clone(&tunnels));
    hub.set_cloudflare(Arc::new(crate::cloudflare::CloudflareManager::new(
        Arc::clone(&mcp),
    )));
    let oauth = Arc::new(crate::oauth_manager::OAuthManager::new(
        Arc::downgrade(&hub),
        Arc::clone(&mcp),
        &cfg.state_dir,
    ));
    hub.set_oauth(Arc::clone(&oauth));
    oauth.autostart().await;
    let mcp_token = random_token()?;
    let http = serve_http(
        Arc::clone(&mcp),
        mcp_token.clone(),
        cfg.mcp_port,
        Arc::clone(&hub.local_none),
    )
    .await?;
    hub.set_info(serde_json::json!({
        "mcpVersions": mcp.supported_versions(),
        "transports": ["streamable-http (loopback)"],
        "bindAddress": http.url().trim_start_matches("http://").split('/').next().unwrap_or(""),
        "toolCount": mcp.registry().tools().count(),
    }));
    write_json_private(
        &cfg.mcp_endpoint_path(),
        &serde_json::json!({"url": http.url(), "token": mcp_token, "pid": std::process::id()}),
    )?;
    Ok(Running {
        hub,
        mcp,
        http,
        endpoint,
        cfg,
        accept,
        sweeper,
        ticker,
        _lock: lock,
    })
}

impl Running {
    /// Stops accepting, removes the endpoint file (best effort) and releases the owner lock.
    pub async fn shutdown(self) {
        self.accept.abort();
        self.sweeper.abort();
        self.http.stop();
        if let Some(m) = self.hub.managed() {
            m.shutdown().await;
        }
        self.ticker.abort();
        self.hub.browser.shutdown().await;
        self.hub.browser.stop_shared().await;
        if let Some(t) = self.hub.tunnel_manager() {
            t.shutdown().await;
        }
        if let Some(c) = self.hub.cloudflare_manager() {
            c.shutdown().await;
        }
        if let Some(o) = self.hub.oauth_manager() {
            o.shutdown().await;
        }
        let _ = std::fs::remove_file(self.cfg.endpoint_path());
        let _ = std::fs::remove_file(self.cfg.mcp_endpoint_path());
    }
}
