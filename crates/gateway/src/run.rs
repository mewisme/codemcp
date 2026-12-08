//! Gateway startup: owner lock, database, listener, endpoint file.

use crate::config::Config;
use crate::conn::{accept_loop, bind};
use crate::endpoint::{EndpointFile, random_token, write_endpoint};
use crate::hub::Hub;
use codemcp_coordinator::{CoordError, Coordinator, LockOutcome, OwnerLock, State, try_owner_lock};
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
    /// Pipe name or socket path clients connect to.
    pub endpoint: String,
    /// Configuration in force.
    pub cfg: Config,
    accept: JoinHandle<()>,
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

/// Becomes the owner and starts serving. Must run inside a Tokio runtime.
pub async fn start(cfg: Config) -> Result<Running, StartError> {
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
    let accept = tokio::spawn(accept_loop(Arc::clone(&hub), listener));
    Ok(Running {
        hub,
        endpoint,
        cfg,
        accept,
        _lock: lock,
    })
}

impl Running {
    /// Stops accepting, removes the endpoint file (best effort) and releases the owner lock.
    pub async fn shutdown(self) {
        self.accept.abort();
        let _ = std::fs::remove_file(self.cfg.endpoint_path());
    }
}
