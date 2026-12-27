//! Runtime configuration: where coordination state lives and the timing knobs.

use codemcp_mcp::McpMode;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Gateway configuration. Environment overrides exist for CI and for isolating test runs.
#[derive(Debug, Clone)]
pub struct Config {
    /// Directory holding the owner lock, database and endpoint file. Local disk only.
    pub state_dir: PathBuf,
    /// How long a handoff waits for effectful operations before the lease is blocked.
    pub transfer_deadline: Duration,
    /// After a restart, how long a previous holder has to reconnect before it is considered gone.
    pub holder_grace: Duration,
    /// Loopback port of the local MCP endpoint (0 = pick a free port).
    pub mcp_port: u16,
    /// Start the optional local HTTP endpoint at startup (`CODEMCP_LOCAL_HTTP=1`; CI and tests). Product runs leave
    /// it off and the extension applies the owner's `codemcp.localHttp.enabled` setting after connecting.
    pub local_http_enabled: bool,
    /// Public MCP mode forced at startup (`CODEMCP_MCP_MODE=code|direct`; CI and tests). Product runs leave it unset:
    /// the saved choice applies, else code mode, and the extension pushes the owner's `codemcp.mcp.mode`.
    pub mcp_mode: Option<McpMode>,
    /// How long an approval prompt may stay unanswered before it counts as a denial.
    pub approval_timeout: Duration,
    /// How long a request waits for the person before it is answered with a ticket (see [`crate::pending`]).
    pub approval_inline: Duration,
    /// How long a prompt stays open for a caller that can wait for it with `approval_wait`.
    pub approval_ticket_ttl: Duration,
    /// OpenAI API origin used by the tunnel (override only for tests).
    pub openai_base_url: String,
    /// The host has no display (`CODEMCP_BROWSER_HEADLESS`; tests and servers): Camoufox windows open headless.
    pub browser_headless: bool,
    /// Test fixtures only: start with private-network destinations allowed. There is no environment variable for it; the
    /// owner turns it on through `browser.configure {allowPrivateNetwork}`.
    pub browser_allow_private: bool,
    /// How long the background Camoufox browser of the agent profile stays up after its last tab closed, so that the
    /// checks of every agent backend and the next agent share one start. Tests use zero: a browser that outlives the
    /// test would keep the test process's output open.
    pub browser_linger: Duration,
    /// How long a provider verification stays recent when no sign-in tab is open to renew it.
    pub account_ttl: Duration,
    /// Test-only: replaces a provider's origin and sign-in address with a local mock page (id -> (origin, login url)).
    /// Always empty outside tests.
    pub account_origins: std::collections::HashMap<String, (String, String)>,
    /// How soon a tunnel that ended on its own (rejected, refused, stopped) is started again. Tests shorten it.
    pub tunnel_redial: crate::redial::Redial,
}

/// How long a workspace handoff waits for running effectful calls unless `CODEMCP_TRANSFER_DEADLINE_MS` says otherwise.
pub const DEFAULT_TRANSFER_DEADLINE_MS: u64 = 120_000;

fn env_ms(key: &str, default_ms: u64) -> Duration {
    let ms = std::env::var(key)
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(default_ms);
    Duration::from_millis(ms.clamp(50, 600_000))
}

impl Config {
    /// Builds the configuration from `CODEMCP_STATE_DIR`, `CODEMCP_TRANSFER_DEADLINE_MS`, `CODEMCP_HOLDER_GRACE_MS`, `CODEMCP_MCP_PORT`, `CODEMCP_LOCAL_HTTP`, `CODEMCP_APPROVAL_TIMEOUT_MS`.
    pub fn from_env() -> std::io::Result<Self> {
        let state_dir = match std::env::var_os("CODEMCP_STATE_DIR") {
            Some(d) if !d.is_empty() => PathBuf::from(d),
            _ => default_state_dir()?,
        };
        Ok(Self {
            state_dir,
            transfer_deadline: env_ms("CODEMCP_TRANSFER_DEADLINE_MS", DEFAULT_TRANSFER_DEADLINE_MS),
            holder_grace: env_ms("CODEMCP_HOLDER_GRACE_MS", 15_000),
            mcp_port: std::env::var("CODEMCP_MCP_PORT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(0),
            local_http_enabled: matches!(
                std::env::var("CODEMCP_LOCAL_HTTP").as_deref(),
                Ok("1" | "true")
            ),
            mcp_mode: std::env::var("CODEMCP_MCP_MODE")
                .ok()
                .and_then(|v| McpMode::parse(&v)),
            approval_timeout: env_ms("CODEMCP_APPROVAL_TIMEOUT_MS", 120_000),
            approval_inline: env_ms("CODEMCP_APPROVAL_INLINE_MS", 20_000),
            approval_ticket_ttl: env_ms("CODEMCP_APPROVAL_TICKET_TTL_MS", 600_000),
            openai_base_url: std::env::var("CODEMCP_OPENAI_BASE_URL")
                .unwrap_or_else(|_| "https://api.openai.com".to_owned()),
            browser_headless: matches!(
                std::env::var("CODEMCP_BROWSER_HEADLESS").as_deref(),
                Ok("1" | "true")
            ),
            browser_allow_private: false,
            browser_linger: Duration::from_secs(90),
            account_ttl: Duration::from_millis(crate::accounts::DEFAULT_TTL_MS),
            account_origins: std::collections::HashMap::new(),
            tunnel_redial: crate::redial::Redial::default(),
        })
    }

    /// Creates the state directory (owner-only on Unix) if needed.
    pub fn ensure_state_dir(&self) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.state_dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.state_dir, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    /// Path of the OS owner lock.
    pub fn lock_path(&self) -> PathBuf {
        self.state_dir.join("owner.lock")
    }
    /// Path of the coordination database.
    pub fn db_path(&self) -> PathBuf {
        self.state_dir.join("coordinator.db")
    }
    /// Path of the saved public MCP mode.
    pub fn mcp_mode_path(&self) -> PathBuf {
        self.state_dir.join("mcp-mode")
    }
    /// The mode a starting gateway is in.
    pub fn initial_mcp_mode(&self) -> McpMode {
        self.mcp_mode
            .or_else(|| {
                std::fs::read_to_string(self.mcp_mode_path())
                    .ok()
                    .and_then(|s| McpMode::parse(s.trim()))
            })
            .unwrap_or_default()
    }
    /// Path of the managed bearer tokens (verifiers and metadata only; owner-readable).
    pub fn tokens_path(&self) -> PathBuf {
        self.state_dir.join("tokens.json")
    }
    /// Path of the local MCP endpoint description (URL and bearer token; owner-readable).
    pub fn mcp_endpoint_path(&self) -> PathBuf {
        self.state_dir.join("mcp-endpoint.json")
    }
    /// Path of the endpoint description file.
    pub fn endpoint_path(&self) -> PathBuf {
        self.state_dir.join("endpoint.json")
    }
}

fn default_state_dir() -> std::io::Result<PathBuf> {
    let missing = || {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "no per-user state directory available",
        )
    };
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA").ok_or_else(missing)?;
        Ok(Path::new(&base).join("CodeMCP").join("coordination"))
    }
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME").ok_or_else(missing)?;
        Ok(Path::new(&home).join("Library/Application Support/CodeMCP/coordination"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(x) = std::env::var_os("XDG_STATE_HOME").filter(|v| !v.is_empty()) {
            return Ok(Path::new(&x).join("codemcp"));
        }
        let home = std::env::var_os("HOME").ok_or_else(missing)?;
        Ok(Path::new(&home).join(".local/state/codemcp"))
    }
}
