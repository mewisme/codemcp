//! Gateway startup: owner lock, database, listener, endpoint file.

use crate::backend::HubBackend;
use crate::config::Config;
use crate::conn::{Closing, accept_loop, bind};
use crate::endpoint::{EndpointFile, random_token, write_endpoint};
use crate::hub::Hub;
use crate::tools;
use codemcp_coordinator::{CoordError, Coordinator, LockOutcome, OwnerLock, try_owner_lock};
use codemcp_mcp::{CodeMode, McpServer, Registry, RegistryHandle};
use std::sync::Arc;
use std::time::Duration;
use tokio::task::JoinHandle;

/// How long the gateway may take to end once the window that started it is gone: the extension kills it after two seconds.
pub const PARENT_GONE: Duration = Duration::from_millis(1700);
/// How long it may take when it was asked to end and nobody kills it (the extension waits 20 s for a restart).
const ASKED: Duration = Duration::from_secs(10);
/// Of that: how long running calls may still finish.
const CALLS: Duration = Duration::from_millis(500);
/// Of that: what is kept for the last telemetry event.
const LAST: Duration = Duration::from_millis(300);

/// Why the gateway could not start.
#[derive(Debug)]
pub enum StartError {
    /// Another live gateway owns this state directory.
    Busy,
    /// The state directory cannot be created or written.
    StateDir(std::io::Error),
    /// Editor windows cannot be listened for.
    Bind(std::io::Error),
    /// The coordination database was written by a newer version.
    SchemaNewer,
    /// Coordination database could not be opened.
    Storage(String),
    /// Any other failure (message sanitized by the caller).
    Io(std::io::Error),
}

impl StartError {
    /// The code of the `start_failed` event, which the extension turns into a sentence.
    pub fn code(&self) -> &'static str {
        match self {
            StartError::Busy => "owner_busy",
            StartError::StateDir(_) => "state_dir",
            StartError::Bind(_) => "bind",
            StartError::SchemaNewer => "schema_newer",
            StartError::Storage(_) => "storage",
            StartError::Io(_) => "other",
        }
    }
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
    closing: Arc<Closing>,
    sweeper: JoinHandle<()>,
    link_watch: JoinHandle<()>,
    _lock: OwnerLock,
}

fn unix_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(0))
}

/// Whether an earlier gateway left anything in the state directory: then generations were issued before.
fn used_before(cfg: &Config) -> bool {
    std::fs::read_dir(&cfg.state_dir)
        .is_ok_and(|mut entries| entries.any(|e| e.is_ok_and(|e| e.path() != cfg.lock_path())))
}

fn open_db(cfg: &Config) -> Result<(Coordinator, bool), StartError> {
    let path = cfg.db_path();
    let opened = if !path.exists() && used_before(cfg) {
        // Only the database is gone: start above every generation the other files may still name.
        Coordinator::open_fresh(&path, unix_secs())
    } else {
        Coordinator::open(&path)
    };
    match opened {
        Ok(c) => Ok((c, false)),
        Err(CoordError::Storage(m)) if m == "NotADatabase" || m == "DatabaseCorrupt" => {
            // Quarantine the damaged file, then start a database whose generations are above anything issued before.
            let stamp = unix_secs();
            let quarantine = cfg
                .state_dir
                .join(format!("coordinator.db.corrupt-{stamp}"));
            std::fs::rename(&path, quarantine).map_err(StartError::StateDir)?;
            for ext in ["-wal", "-shm"] {
                let _ = std::fs::remove_file(cfg.state_dir.join(format!("coordinator.db{ext}")));
            }
            let fresh = Coordinator::open_fresh(&path, stamp)
                .map_err(|e| StartError::Storage(e.to_string()))?;
            Ok((fresh, true))
        }
        Err(CoordError::SchemaNewer(_)) => Err(StartError::SchemaNewer),
        Err(e) => Err(StartError::Storage(e.to_string())),
    }
}

/// Test hooks for [`start_with`]. Empty in production.
#[doc(hidden)]
#[derive(Default, Clone)]
pub struct StartOptions {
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
    cfg.ensure_state_dir().map_err(StartError::StateDir)?;
    let lock = match try_owner_lock(&cfg.lock_path()).map_err(StartError::StateDir)? {
        LockOutcome::Acquired(l) => l,
        LockOutcome::Busy => return Err(StartError::Busy),
    };
    let (mut coord, recovered) = open_db(&cfg)?;
    let held = coord.lease().is_ok_and(|l| l.state.is_held());
    let token = random_token()?;
    let hub = Hub::new(coord, cfg.clone(), token.clone(), recovered);
    let (listener, endpoint) = bind(&cfg).map_err(StartError::Bind)?;
    write_endpoint(
        &cfg.endpoint_path(),
        &EndpointFile {
            endpoint: endpoint.clone(),
            pid: std::process::id(),
            version: crate::VERSION.to_owned(),
            protocol_version: codemcp_protocol::PROTOCOL_VERSION,
            token,
        },
    )
    .map_err(StartError::StateDir)?;
    if held {
        hub.start_holder_grace();
        // A handoff that was waiting when the last gateway ended waits for calls nobody will finish any more.
        hub.schedule_deadline();
    }
    let closing = Arc::new(Closing::default());
    let accept = tokio::spawn(accept_loop(
        Arc::clone(&hub),
        listener,
        Arc::clone(&closing),
    ));
    let link_watch = tokio::spawn(crate::product_telemetry::watch(
        Arc::downgrade(&hub),
        std::time::Duration::from_secs(5),
    ));
    // Browser sessions and subagent runs belong to one workspace generation: when it is no longer held they end.
    let sweeper = {
        let hub = Arc::clone(&hub);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                for principal in hub.tokens.newly_expired() {
                    hub.end_token_access(&principal);
                }
                let held = hub.held_generation();
                hub.subagents.fence(held);
                hub.browser
                    .fence(held.and_then(|g| u64::try_from(g).ok()))
                    .await;
            }
        })
    };
    let registry = Registry::new(tools::tools(), tools::resources())
        .and_then(|r| r.with_resource_templates(crate::resources::templates().collect()))
        .and_then(|r| r.with_prompts(tools::prompts()))
        .map_err(|e| StartError::Io(std::io::Error::other(e)))?;
    // One catalogue for the server, the pipeline and the subagents.
    let registry = RegistryHandle::from(registry);
    hub.capabilities.install(&hub, registry.clone());
    let backend = Arc::new(HubBackend::new(Arc::clone(&hub), registry.clone()));
    hub.set_backend(Arc::downgrade(&backend));
    // Subagents use this very instance, so every call they make passes the same limiter, review, approvals, audit and
    // fencing as a call from any ingress.
    let pipeline: Arc<dyn codemcp_mcp::Backend> = backend.clone();
    hub.subagents.attach(
        Arc::downgrade(&hub),
        Arc::downgrade(&pipeline),
        registry.clone(),
    );
    drop(pipeline);
    let mcp = Arc::new(
        McpServer::new(
            registry,
            backend,
            "codemcp",
            crate::VERSION,
            &codemcp_prompts::instructions(false),
        )
        .with_hints(tools::adjust_hints)
        .with_code_mode(CodeMode {
            mode: cfg.initial_mcp_mode(),
            instructions: codemcp_prompts::instructions(true),
            search_description: tools::search_description(),
            prompt_note: codemcp_prompts::code_mode_note(),
        })
        .map_err(|e| StartError::Io(std::io::Error::other(e)))?,
    );
    hub.set_mcp(&mcp);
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
    oauth.watch(cfg.tunnel_redial);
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
        Arc::clone(&hub.tokens),
        cfg.mcp_endpoint_path(),
        cfg.mcp_port,
        Arc::clone(&hub.local_none),
    ));
    hub.set_local_http(Arc::clone(&local_http));
    // An activation the last gateway did not live to tell the clients about.
    hub.move_lease(|_| ());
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
        closing,
        sweeper,
        link_watch,
        _lock: lock,
    })
}

/// Runs `work` and then `last`, together never longer than `limit`: `last` always gets its share.
async fn within(limit: Duration, work: impl Future<Output = ()>, last: impl Future<Output = ()>) {
    let end = tokio::time::Instant::now() + limit;
    let _ = tokio::time::timeout_at(end - LAST, work).await;
    let _ = tokio::time::timeout_at(end, last).await;
}

impl Running {
    /// Ends the gateway and releases the owner lock.
    pub async fn shutdown(self) {
        self.shutdown_within(ASKED).await;
    }

    /// [`Self::shutdown`] in at most `limit`. New work is refused first; the endpoint files go next, so no window looks
    /// for a gateway that is ending. What did not stop in time ends with the process.
    pub async fn shutdown_within(self, limit: Duration) {
        let hub = &self.hub;
        hub.ops.close();
        let _ = std::fs::remove_file(self.cfg.endpoint_path());
        let _ = std::fs::remove_file(self.cfg.mcp_endpoint_path());
        self.closing.accepting.notify_one();
        self.sweeper.abort();
        self.link_watch.abort();
        let work = async {
            // While the ingresses still work, so that a call that ends now is answered.
            let _ = tokio::time::timeout(CALLS, async {
                while hub
                    .lease()
                    .is_ok_and(|l| hub.open_effectful(l.generation) > 0)
                {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await;
            let (tunnels, cloudflare) = (hub.tunnel_manager(), hub.cloudflare_manager());
            let (oauth, telegram) = (hub.oauth_manager(), hub.telegram_manager());
            tokio::join!(
                self.local_http.shutdown(),
                hub.subagents.shutdown(),
                hub.capabilities.shutdown(),
                hub.browser.shutdown(),
                async {
                    if let Some(t) = tunnels {
                        t.shutdown().await;
                    }
                },
                async {
                    if let Some(c) = cloudflare {
                        c.shutdown().await;
                    }
                },
                async {
                    if let Some(o) = oauth {
                        o.shutdown().await;
                    }
                },
                async {
                    if let Some(t) = telegram {
                        t.shutdown().await;
                    }
                },
            );
        };
        within(limit, work, hub.telemetry.stopped()).await;
        // Before the owner lock is released: a connection that ends later would tell the next gateway's database so.
        self.closing.serving.notify_one();
        let _ = self.accept.await;
        // The local endpoint may have written its file again meanwhile.
        let _ = std::fs::remove_file(self.cfg.mcp_endpoint_path());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn ending_takes_no_longer_than_allowed_whatever_hangs() {
        let begun = tokio::time::Instant::now();
        let finished = std::cell::Cell::new(false);
        within(PARENT_GONE, std::future::pending(), async {
            // Needs time of its own: being polled once after the limit is not a share.
            tokio::time::sleep(LAST / 2).await;
            finished.set(true);
            std::future::pending::<()>().await;
        })
        .await;
        assert!(finished.get(), "the last step had no time left");
        let took = begun.elapsed();
        assert!(
            (PARENT_GONE..Duration::from_secs(2)).contains(&took),
            "{took:?}"
        );
    }
}
