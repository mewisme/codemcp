//! Gateway startup: owner lock, database, listener, endpoint file.

use crate::backend::HubBackend;
use crate::config::Config;
use crate::conn::{accept_loop, bind};
use crate::endpoint::{EndpointFile, random_token, write_endpoint};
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
    /// Optional local loopback MCP listener (off unless enabled).
    pub local_http: Arc<crate::local_http::LocalHttpService>,
    /// Pipe name or socket path clients connect to.
    pub endpoint: String,
    /// Configuration in force.
    pub cfg: Config,
    accept: JoinHandle<()>,
    sweeper: JoinHandle<()>,
    link_watch: JoinHandle<()>,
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
    /// Seams of the native Cloudflare tunnels (a mock Edge, a fake Quick API, fixed Access keys).
    pub cloudflare: crate::cloudflare::CloudflareSeams,
    /// Seams of the Telegram integration (a fake Bot API, short timers).
    pub telegram: crate::telegram::TelegramSeams,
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
    // The managed agent backends: the settings of the single-backend layout move to ChatGPT Web once, then each
    // backend loads its own. A backend that is not registered here does not exist for the runtime.
    let managed_dir = cfg.state_dir.join("managed");
    let _ = std::fs::create_dir_all(&managed_dir);
    let _ =
        crate::managed::config::migrate_v1(&managed_dir, crate::managed::backends::web::CHATGPT_ID);
    let mut backends = crate::managed::backends::BackendRegistry::new();
    backends.register(crate::managed::backends::web::WebBackend::open(
        crate::managed::backends::web::SiteProfile::chatgpt(),
        Arc::downgrade(&hub),
        &managed_dir,
        options.managed.chatgpt,
    ));
    backends.register(crate::managed::backends::web::WebBackend::open(
        crate::managed::backends::web::SiteProfile::gemini(),
        Arc::downgrade(&hub),
        &managed_dir,
        crate::managed::backends::web::Seams::default(),
    ));
    backends.register(crate::managed::backends::native::NativeBackend::open(
        &managed_dir,
        options.managed.native,
    ));
    for extra in options.managed.extra {
        backends.register(extra);
    }
    let managed =
        crate::managed::ManagedRuntime::open(&cfg.state_dir, backends, options.managed.policy);
    hub.set_managed(Arc::clone(&managed));
    let ticker = managed.start();
    let accept = tokio::spawn(accept_loop(Arc::clone(&hub), listener));
    let link_watch = tokio::spawn(crate::product_telemetry::watch(
        Arc::downgrade(&hub),
        std::time::Duration::from_secs(5),
    ));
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
    let registry = Registry::new(tools::tools(), tools::resources())
        .and_then(|r| r.with_resource_templates(crate::resources::templates().collect()))
        .and_then(|r| r.with_prompts(tools::prompts()))
        .map_err(StartError::Storage)?;
    // One short sentence about the advisory fan-out tool, left out when the owner configured fan-out `off`.
    let instructions = if managed.config().fanout_mode == codemcp_agents::managed::FanoutMode::Off {
        "CodeMCP exposes the single active VS Code workspace. Tools fail with NotActive until the user activates a window in the editor. Tool descriptions are short; read resource codemcp://help/index (native resources/read or the resource_read tool) for detailed guides. At the start of a session call project_context (mode manifest, then include instructions and memory) for the project rules.".to_owned()
    } else {
        "CodeMCP exposes the single active VS Code workspace. Tools fail with NotActive until the user activates a window in the editor. Tool descriptions are short; read resource codemcp://help/index (native resources/read or the resource_read tool) for detailed guides. At the start of a session call project_context (mode manifest, then include instructions and memory) for the project rules. To split work across managed agents, agent_fanout gives advice and starts nothing.".to_owned()
    };
    let backend = Arc::new(HubBackend::new(Arc::clone(&hub)).map_err(StartError::Storage)?);
    hub.set_backend(Arc::downgrade(&backend));
    // Backends that run tools themselves use this very instance, so every call they make passes the same limiter,
    // review, approvals, audit and fencing as a call from any ingress.
    {
        let pipeline: Arc<dyn codemcp_mcp::Backend> = backend.clone();
        managed.attach(crate::managed::backends::BackendHost {
            runtime: Arc::downgrade(&managed),
            tools: Arc::downgrade(&pipeline),
            tool_defs: tools::tools().into(),
        });
    }
    let mcp = Arc::new(McpServer::new(
        registry,
        backend,
        "codemcp",
        crate::VERSION,
        &instructions,
    ));
    let tunnels = Arc::new(crate::tunnel::TunnelManager::new(
        Arc::clone(&mcp),
        cfg.openai_base_url.clone(),
        cfg.tunnel_redial,
    ));
    hub.set_tunnels(Arc::clone(&tunnels));
    hub.set_cloudflare(Arc::new(crate::cloudflare::CloudflareManager::new(
        Arc::clone(&mcp),
        Arc::downgrade(&hub),
        options.cloudflare,
        cfg.tunnel_redial,
    )));
    let oauth = Arc::new(crate::oauth_manager::OAuthManager::new(
        Arc::downgrade(&hub),
        Arc::clone(&mcp),
        &cfg.state_dir,
    ));
    hub.set_oauth(Arc::clone(&oauth));
    oauth.autostart().await;
    let telegram = crate::telegram::TelegramManager::open(Arc::downgrade(&hub), &cfg.state_dir, {
        let mut t = options.telegram;
        // Same rule as `CODEMCP_OPENAI_BASE_URL`: an override of the API origin for tests; the client only
        // accepts https or a loopback address.
        if t.base_url.is_none() {
            t.base_url = std::env::var("CODEMCP_TELEGRAM_BASE_URL")
                .ok()
                .filter(|v| !v.is_empty());
        }
        t
    });
    hub.set_telegram(Arc::clone(&telegram));
    telegram.start();
    // The local HTTP endpoint starts off: no socket, no token, no descriptor. A descriptor left behind by a crashed
    // gateway holds a dead token and is removed here (this process owns the state directory).
    let _ = std::fs::remove_file(cfg.mcp_endpoint_path());
    let local_http = Arc::new(crate::local_http::LocalHttpService::new(
        Arc::clone(&mcp),
        cfg.mcp_endpoint_path(),
        cfg.mcp_port,
        Arc::clone(&hub.local_none),
    ));
    hub.set_local_http(Arc::clone(&local_http));
    hub.set_info(serde_json::json!({
        "mcpVersions": mcp.supported_versions(),
        "toolCount": mcp.registry().tools().count(),
    }));
    if cfg.local_http_enabled {
        local_http
            .set_enabled(true)
            .await
            .map_err(|e| StartError::Io(std::io::Error::other(e.to_string())))?;
    }
    Ok(Running {
        hub,
        mcp,
        local_http,
        endpoint,
        cfg,
        accept,
        sweeper,
        link_watch,
        ticker,
        _lock: lock,
    })
}

impl Running {
    /// Stops accepting, removes the endpoint file (best effort) and releases the owner lock.
    pub async fn shutdown(self) {
        self.hub.telemetry.stopped().await;
        self.accept.abort();
        self.sweeper.abort();
        self.link_watch.abort();
        self.local_http.shutdown().await;
        if let Some(m) = self.hub.managed() {
            m.shutdown().await;
        }
        self.ticker.abort();
        self.hub.browser.shutdown().await;
        if let Some(t) = self.hub.tunnel_manager() {
            t.shutdown().await;
        }
        if let Some(c) = self.hub.cloudflare_manager() {
            c.shutdown().await;
        }
        if let Some(o) = self.hub.oauth_manager() {
            o.shutdown().await;
        }
        if let Some(t) = self.hub.telegram_manager() {
            t.shutdown().await;
        }
        let _ = std::fs::remove_file(self.cfg.endpoint_path());
        let _ = std::fs::remove_file(self.cfg.mcp_endpoint_path());
    }
}
