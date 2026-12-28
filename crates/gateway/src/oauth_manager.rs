//! Gateway-owned OAuth: persisted (non-secret) settings, the grant database, the loopback origin, the owner-consent
//! pump and the public-URL self test. Secrets (tokens, decision tokens) never appear in settings, status or logs.

use crate::endpoint::write_json_private;
use crate::hub::Hub;
use crate::oauth_origin::{Bindings, BusyPort, OAuthOrigin, OriginParams, serve};
use crate::redial::{Attempts, Redial};
use codemcp_mcp::McpServer;
use codemcp_oauth::{
    ClientIdentity, Decision, GrantStatus, GrantView, HttpClientResolver, IssuedFor, IssuerConfig,
    OAuthServer, Page, PendingConsent, PendingView, Store, StoreError, SystemClock,
    WorkspaceBinding,
};
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;
use url::{Host, Url};

/// Category scopes an owner may offer over OAuth.
const ALLOWED_SCOPES: [&str; 5] = ["read", "write", "execute", "network", "control"];
/// Largest self-test response body.
const MAX_TEST_BODY: usize = 64 * 1024;
/// Pages of grants walked when counting (200 per page).
const MAX_GRANT_PAGES: usize = 50;
/// How long the owner has to answer a request to move a grant to the active workspace.
/// After a request that was denied, unanswered or failed, the same grant is not asked about again for this long.
const REBIND_QUIET_MS: i64 = 60_000;
/// Requests to move grants that may wait for an answer at once (other grants are refused until one settles).
const MAX_PENDING_REBINDS: usize = 8;

fn bad(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// Settings persisted in `oauth/config.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Persisted {
    enabled: bool,
    public_url: Option<String>,
    port: u16,
    dev_loopback: bool,
    scopes: Vec<String>,
    /// Which tunnel carries an automatically published origin when both are possible: `named` or `quick`
    /// (`None`: the Named Tunnel when it is in OAuth mode, otherwise a Quick Tunnel).
    prefer: Option<String>,
}

impl Default for Persisted {
    fn default() -> Self {
        Self {
            enabled: false,
            public_url: None,
            port: 0,
            dev_loopback: false,
            scopes: ALLOWED_SCOPES.iter().map(|s| (*s).to_owned()).collect(),
            prefer: None,
        }
    }
}

/// Whether `host` is a Quick Tunnel name: it dies with its tunnel.
fn is_temporary(host: &str) -> bool {
    host.to_ascii_lowercase().ends_with(".trycloudflare.com")
}

fn temporary_url(url: &str) -> bool {
    Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(is_temporary))
        .unwrap_or(false)
}

/// Who answers for the grants of the previous address when the address changes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum AddressChange {
    /// The owner accepted that they end.
    Confirmed,
    /// The owner is changing settings and can still be asked.
    Ask,
    /// CodeMCP follows its tunnels by itself; there is nobody to ask.
    Unattended,
}

impl AddressChange {
    /// Whether moving to `next` (`None`: a Quick Tunnel address not assigned yet) would end grants nobody gave up. The
    /// grants of a Quick Tunnel address are lost with that address, so replacing it takes nothing more away.
    fn needs_owner(self, issued: &IssuedFor, next: Option<&str>) -> bool {
        if self == Self::Confirmed || issued.active == 0 || next == Some(issued.issuer.as_str()) {
            return false;
        }
        let follows = self == Self::Unattended || next.is_none_or(temporary_url);
        !(follows && temporary_url(&issued.issuer))
    }
}

/// Why the origin is not running: a stable code and an English sentence.
type Failure = (&'static str, String);

/// The Named Tunnel whose address the clients were approved for is not there. Nothing is published until it returns.
const NAMED_UNAVAILABLE: &str = "named_unavailable";
/// The address CodeMCP would use is not the one the clients were approved for.
const ADDRESS_CHANGED: &str = "address_changed";
const START_FAILED: &str = "start_failed";
const ROLLBACK_FAILED: &str = "rollback_failed";

fn start_failed(m: impl Into<String>) -> Failure {
    (START_FAILED, m.into())
}

/// The URLs derived from the settings.
struct Urls {
    issuer: String,
    resource: String,
    host: String,
    port: Option<u16>,
    secure: bool,
}

fn dns_name_ok(h: &str) -> bool {
    h.len() <= 253
        && h.contains('.')
        && h.split('.').all(|l| {
            !l.is_empty()
                && l.len() <= 63
                && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && !l.starts_with('-')
                && !l.ends_with('-')
        })
        && !h
            .rsplit('.')
            .next()
            .is_some_and(|t| t.bytes().all(|b| b.is_ascii_digit()))
}

/// Validates the public URL: an https origin on a DNS name (optionally spelled with `/mcp`), or, in development
/// loopback mode, `http://127.0.0.1:<port>` / `http://localhost:<port>`.
fn resolve(cfg: &Persisted) -> Result<Urls, String> {
    let raw = match (&cfg.public_url, cfg.dev_loopback) {
        (Some(u), _) => u.clone(),
        (None, true) if cfg.port != 0 => format!("http://127.0.0.1:{}", cfg.port),
        (None, true) => return Err("a port is required for a loopback origin".to_owned()),
        (None, false) => return Err("publicUrl is required".to_owned()),
    };
    let mut s = raw.trim();
    s = s.strip_suffix('/').unwrap_or(s);
    s = s.strip_suffix("/mcp").unwrap_or(s);
    s = s.strip_suffix('/').unwrap_or(s);
    let u = Url::parse(s).map_err(|_| "publicUrl is not a valid URL".to_owned())?;
    if !u.username().is_empty() || u.password().is_some() {
        return Err("publicUrl must not contain credentials".to_owned());
    }
    if u.query().is_some() || u.fragment().is_some() || u.path() != "/" {
        return Err(
            "publicUrl must be an origin (scheme and host), optionally ending in /mcp".to_owned(),
        );
    }
    let host = u.host().ok_or("publicUrl needs a host")?;
    let secure = match u.scheme() {
        "https" => {
            let Host::Domain(d) = &host else {
                return Err("publicUrl must use a DNS name, not an IP address".to_owned());
            };
            if !dns_name_ok(d) {
                return Err("publicUrl must use a public DNS name".to_owned());
            }
            true
        }
        "http" => {
            if !cfg.dev_loopback {
                return Err("publicUrl must be https".to_owned());
            }
            let loopback = match &host {
                Host::Ipv4(a) => a.octets() == [127, 0, 0, 1],
                Host::Domain(d) => d.eq_ignore_ascii_case("localhost"),
                Host::Ipv6(_) => false,
            };
            if !loopback {
                return Err(
                    "http is only allowed for 127.0.0.1 or localhost in development loopback mode"
                        .to_owned(),
                );
            }
            let Some(port) = u.port() else {
                return Err("a loopback publicUrl needs an explicit port".to_owned());
            };
            if cfg.port != 0 && cfg.port != port {
                return Err(
                    "the port of a loopback publicUrl must equal the origin port".to_owned(),
                );
            }
            false
        }
        _ => return Err("publicUrl must be https".to_owned()),
    };
    let issuer = u.origin().ascii_serialization();
    Ok(Urls {
        resource: format!("{issuer}/mcp"),
        host: u.host_str().unwrap_or("").to_ascii_lowercase(),
        port: u.port(),
        secure,
        issuer,
    })
}

/// Where the OAuth origin is published.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Ingress {
    /// The owner's own https URL; they route a tunnel or proxy to the local origin themselves.
    Manual,
    /// The Named Tunnel's hostname, served in memory.
    Named,
    /// A Quick Tunnel started for it (development; the address changes on every start).
    Quick,
}

impl Ingress {
    fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Named => "named",
            Self::Quick => "quick",
        }
    }
}

struct Live {
    ingress: Ingress,
    server: Arc<OAuthServer>,
    origin: OAuthOrigin,
    sweeper: JoinHandle<()>,
    urls: Urls,
    storage_reset: bool,
    /// The address differs from the one the grants were issued for. Their revocation is committed together with the
    /// new settings (`OAuthManager::adopt`), never before the replacement is known to be viable.
    adopt_pending: bool,
}

impl Live {
    async fn stop(self) {
        self.sweeper.abort();
        self.origin.stop().await;
    }
}

#[derive(Default)]
struct Mstate {
    cfg: Persisted,
    live: Option<Live>,
    /// The grants opened from the database alone while no origin runs.
    kept: Option<Arc<OAuthServer>>,
    starting: bool,
    error: Option<(String, String)>,
    self_test: Option<(i64, bool)>,
    /// The address was replaced without the owner's doing; clients have to be given the new one.
    moved: bool,
}

/// Grants whose move to the active workspace is waiting for the owner, and grants asked recently without an approval.
#[derive(Default)]
struct Rebinds {
    pending: std::collections::HashSet<String>,
    quiet: std::collections::HashMap<String, i64>,
}

/// Owns the OAuth origin and its database.
pub struct OAuthManager {
    hub: Weak<Hub>,
    mcp: Arc<McpServer>,
    dir: PathBuf,
    bindings: Bindings,
    rebinds: Mutex<Rebinds>,
    gate: tokio::sync::Mutex<()>,
    st: Mutex<Mstate>,
    watcher: Mutex<Option<JoinHandle<()>>>,
}

fn open_store(dir: &Path) -> Result<(Store, bool), String> {
    let path = dir.join("oauth.db");
    match Store::open(&path) {
        Ok(s) => Ok((s, false)),
        Err(StoreError::Corrupt) => {
            let stamp = now_ms();
            std::fs::rename(&path, dir.join(format!("oauth.db.corrupt-{stamp}"))).map_err(
                |_| "the OAuth database is damaged and could not be set aside".to_owned(),
            )?;
            for ext in ["-wal", "-shm"] {
                let _ = std::fs::remove_file(dir.join(format!("oauth.db{ext}")));
            }
            Store::open(&path)
                .map(|s| (s, true))
                .map_err(|_| "the OAuth database could not be recreated".to_owned())
        }
        Err(StoreError::TooNew { .. }) => {
            Err("the OAuth database was written by a newer version".to_owned())
        }
        Err(_) => Err("the OAuth database could not be opened".to_owned()),
    }
}

fn free_port() -> std::io::Result<u16> {
    Ok(std::net::TcpListener::bind(("127.0.0.1", 0))?
        .local_addr()?
        .port())
}

const PORT_TAKEN: &str =
    "the origin port is not available; choose another port and update the tunnel's service URL";

/// Runs `start` on the port of `cfg`. A port that was only `chosen` now, by probing, can have been taken since:
/// then another one is picked. A port the owner already has is never replaced here.
async fn on_chosen_port<T, F: Future<Output = Result<T, Failure>>>(
    cfg: &mut Persisted,
    chosen: bool,
    mut pick: impl FnMut() -> std::io::Result<u16>,
    mut start: impl FnMut(Persisted) -> F,
) -> Result<T, Failure> {
    let mut result = start(cfg.clone()).await;
    for _ in 0..2 {
        if !chosen || !matches!(&result, Err((_, m)) if m == PORT_TAKEN) {
            break;
        }
        let Ok(port) = pick() else {
            break;
        };
        cfg.port = port;
        result = start(cfg.clone()).await;
    }
    result
}

fn all_grants(server: &OAuthServer) -> Vec<GrantView> {
    let mut out = Vec::new();
    for page in 0..MAX_GRANT_PAGES {
        let rows = server.list_grants(Page {
            offset: page * 200,
            limit: 200,
        });
        let n = rows.len();
        out.extend(rows);
        if n < 200 {
            break;
        }
    }
    out
}

fn address_changed(i: &IssuedFor) -> Failure {
    (
        ADDRESS_CHANGED,
        format!(
            "the public URL changed: {} authorized clients were approved for the previous issuer {} and would stop working. Repeat the change with confirmIssuerChange to revoke them and continue",
            i.active, i.issuer
        ),
    )
}

/// What to report when the database did not record a revocation.
fn not_recorded(_: StoreError) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::Internal,
        "storage: the revocation is in force now but could not be saved; until it is saved, restarting the gateway would undo it",
    )
}

impl OAuthManager {
    /// Creates a manager; settings are read from `<state_dir>/oauth/config.json`.
    pub fn new(hub: Weak<Hub>, mcp: Arc<McpServer>, state_dir: &Path) -> Self {
        let dir = state_dir.join("oauth");
        let cfg = std::fs::read(dir.join("config.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Persisted>(&b).ok())
            .unwrap_or_default();
        // A throwaway trycloudflare.com address saved by hand is never kept as an owner-chosen URL: those die
        // with their tunnel, and CodeMCP now publishes OAuth itself.
        let mut cfg = cfg;
        if cfg
            .public_url
            .as_deref()
            .and_then(|u| Url::parse(u).ok())
            .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
            .is_some_and(|h| is_temporary(&h))
        {
            cfg.public_url = None;
        }
        Self {
            hub,
            mcp,
            dir,
            bindings: Bindings::default(),
            rebinds: Mutex::new(Rebinds::default()),
            gate: tokio::sync::Mutex::new(()),
            st: Mutex::new(Mstate {
                cfg,
                ..Mstate::default()
            }),
            watcher: Mutex::new(None),
        }
    }

    fn st(&self) -> MutexGuard<'_, Mstate> {
        self.st
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// True when the owner enabled OAuth (whether or not the origin is currently up).
    pub fn enabled(&self) -> bool {
        self.st().cfg.enabled
    }

    /// The live origin as an in-memory route for the native tunnel: `(public host, router)`. `None` while OAuth is
    /// off or its origin is not running, so a tunnel never serves OAuth routes the owner has not enabled. Only an
    /// https public URL is eligible: a plain-http loopback issuer is never published through a tunnel.
    pub fn tunnel_route(&self) -> Option<(String, axum::Router)> {
        let st = self.st();
        let live = st.live.as_ref()?;
        live.urls
            .secure
            .then(|| (live.urls.host.clone(), live.origin.router()))
    }

    /// The public host the origin serves to tunnels, while it runs.
    pub fn tunnel_host(&self) -> Option<String> {
        let st = self.st();
        let live = st.live.as_ref()?;
        live.urls.secure.then(|| live.urls.host.clone())
    }

    /// Where a client discovers OAuth for `host`, while the origin serves exactly that host.
    pub fn resource_metadata_url(&self, host: &str) -> Option<String> {
        let st = self.st();
        let live = st.live.as_ref()?;
        (live.urls.secure && live.urls.host.eq_ignore_ascii_case(host))
            .then(|| live.server.prm_url())
    }

    /// Whether CodeMCP chooses the public address itself (Named Tunnel or Quick Tunnel).
    pub fn automatic_address(&self) -> bool {
        Self::automatic(&self.st().cfg)
    }

    /// Workspace identity the grant behind `principal` was approved for.
    pub fn grant_workspace(&self, principal: &str) -> Option<String> {
        self.bindings.get(principal)
    }

    /// A client whose grant is bound to another workspace just called a tool. Asks the owner, in the window that holds
    /// the active workspace, whether the grant may follow the owner there. Never blocks the caller (which is refused
    /// either way); one request per grant at a time, and a denied or unanswered one is not repeated for a while.
    pub fn request_rebind(self: &Arc<Self>, principal: &str) {
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        {
            let mut r = self
                .rebinds
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let now = now_ms();
            r.quiet.retain(|_, until| *until > now);
            if r.pending.contains(principal)
                || r.quiet.contains_key(principal)
                || r.pending.len() >= MAX_PENDING_REBINDS
            {
                return;
            }
            r.pending.insert(principal.to_owned());
        }
        let Some(hub) = self.hub.upgrade() else {
            return;
        };
        let ttl = hub.cfg.approval_ticket_ttl;
        let ticket = hub.tickets.create(crate::pending::NewTicket {
            owner: crate::pending::Owner {
                principal: principal.to_owned(),
                agent: None,
            },
            transport: "oauth".to_owned(),
            kind: crate::pending::Kind::Rebind,
            tool: crate::operations::MOVE_CONNECTION,
            key: None,
            session: None,
            request_id: String::new(),
            expires_ms: crate::hub::now_ms() + u64::try_from(ttl.as_millis()).unwrap_or(0),
        });
        hub.tickets.detach(&ticket, true);
        let me = Arc::clone(self);
        let principal = principal.to_owned();
        rt.spawn(async move {
            let answer = me.run_rebind(&hub, &principal, &ticket, ttl).await;
            let approved = answer.is_ok();
            ticket.finish(answer.map(|workspace| {
                let text = format!(
                    "The owner moved this connection to the workspace {workspace:?}. Read again what you rely on, then make your call again."
                );
                json!({"content": [{"type": "text", "text": text}], "structuredContent": {"workspace": workspace}})
            }));
            let mut r = me
                .rebinds
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            r.pending.remove(&principal);
            if !approved {
                if r.quiet.len() >= 256 {
                    r.quiet.clear();
                }
                r.quiet.insert(principal, now_ms() + REBIND_QUIET_MS);
            }
        });
    }

    /// Moves every active grant to the workspace the owner just switched to.
    pub(crate) fn move_grants(&self, identity: &str, generation: i64) {
        let Ok(server) = self.server() else {
            return;
        };
        let binding = WorkspaceBinding {
            identity: identity.to_owned(),
            generation: u64::try_from(generation).unwrap_or(0),
        };
        for g in all_grants(&server) {
            if g.status == GrantStatus::Active && server.rebind_grant(&g.id, &binding) {
                self.bindings
                    .set(&server.principal_id(&g.client_id, &g.id), Some(identity));
            }
        }
    }

    /// The prompt itself, in the window and in front of the Telegram accounts that decide approvals; the first answer
    /// wins. Returns the workspace name only when the owner approved this exact activation and the grant was moved.
    async fn run_rebind(
        &self,
        hub: &Arc<Hub>,
        principal: &str,
        ticket: &crate::pending::Ticket,
        ttl: Duration,
    ) -> Result<String, ProtocolError> {
        let moot = |m: &str| ProtocolError::new(ErrorCode::WorkspaceChanged, m);
        let denied = |m: &str| ProtocolError::new(ErrorCode::ApprovalDenied, m);
        let server = self.server()?;
        let active = |hub: &Hub| {
            let lease = hub.lease().ok()?;
            match (lease.state, lease.window_id, lease.workspace_identity) {
                (codemcp_coordinator::State::Active, Some(w), Some(i)) => {
                    Some((w, i, lease.generation))
                }
                _ => None,
            }
        };
        let Some((window, identity, generation)) = active(hub) else {
            return Err(moot("no workspace is active any more"));
        };
        let find = || {
            all_grants(&server).into_iter().find(|g| {
                g.status == GrantStatus::Active
                    && server.principal_id(&g.client_id, &g.id) == principal
            })
        };
        let Some(grant) = find() else {
            return Err(denied("this connection is no longer authorized"));
        };
        if grant
            .workspace
            .as_ref()
            .is_some_and(|w| w.identity == identity)
        {
            return Err(moot(
                "the connection already belongs to the active workspace; make your call again",
            ));
        }
        let label = hub
            .open_windows()
            .into_iter()
            .find(|w| w.id == window)
            .map_or_else(|| "workspace".to_owned(), |w| w.label);
        let (Ok(request_id), Ok(token)) = (
            crate::endpoint::random_token(),
            crate::endpoint::random_token(),
        ) else {
            return Err(denied("the request could not be prepared"));
        };
        let expires = now_ms() + i64::try_from(ttl.as_millis()).unwrap_or(0);
        let expires_u = u64::try_from(expires).unwrap_or(0);
        let (identity_kind, host) = match &grant.identity {
            ClientIdentity::CimdVerifiedDocument { host } => ("cimd", Some(host.clone())),
            ClientIdentity::DynamicUnverified => ("dynamic", None),
            ClientIdentity::Known(_) => ("known", None),
        };
        let payload = json!({
            "requestId": request_id,
            "decisionToken": token,
            "client": {"display": grant.client_display, "id": grant.client_id, "identity": identity_kind, "host": host},
            "scopes": grant.scopes,
            "fromWorkspace": grant.workspace.as_ref().map(|w| w.identity.clone()),
            "workspaceIdentity": identity,
            "generation": generation,
            "expiresAtUnixMs": expires,
        });
        let mut offer = hub.telegram_manager().and_then(|m| {
            m.offer_approval(crate::telegram::ApprovalNotice {
                approval_id: ticket.id.clone(),
                tool: crate::operations::MOVE_CONNECTION.to_owned(),
                category: "control".to_owned(),
                principal: grant.client_display.clone(),
                run: None,
                transport: "oauth".to_owned(),
                summary: Vec::new(),
                preview: None,
                has_subject: false,
                session_label: None,
                expires_ms: expires,
                rebind: Some(crate::telegram::RebindNotice {
                    client: grant.client_display.clone(),
                    scopes: grant.scopes.iter().map(ToString::to_string).collect(),
                    from: grant
                        .workspace
                        .as_ref()
                        .map(|w| crate::operations::short_workspace(&w.identity)),
                    to: label.clone(),
                }),
            })
        });
        let _pending = hub.ops.pending(
            &ticket.id,
            crate::operations::PendingApproval {
                tool: crate::operations::MOVE_CONNECTION.to_owned(),
                principal: principal.to_owned(),
                agent_id: None,
                ingress: "oauth".to_owned(),
                created_ms: crate::hub::now_ms(),
                expires_ms: expires_u,
            },
        );
        let _attention = hub
            .attention
            .watch(&window, crate::attention::Need::Consent);
        let _waiting = ticket.waiting(expires_u);
        let ask = hub.request_window(&window, "ui.oauth.rebind", payload, ttl);
        let window_says = |a: Value| {
            a["requestId"] == json!(request_id)
                && a["decisionToken"] == json!(token)
                && a["approve"] == json!(true)
        };
        let approved = match offer.as_mut() {
            Some(o) => {
                tokio::select! {
                    r = ask => r.map(window_says),
                    Ok(d) = &mut o.rx => {
                        // The page is still open in the window; an answer to it could not do anything any more.
                        let (hub, window, id) = (Arc::clone(hub), window.clone(), request_id.clone());
                        tokio::spawn(async move {
                            let _ = hub
                                .request_window(
                                    &window,
                                    "ui.oauth.rebind.withdraw",
                                    json!({"requestId": id}),
                                    Duration::from_secs(5),
                                )
                                .await;
                        });
                        Ok(d != crate::governance::Decision::Deny)
                    }
                }
            }
            None => ask.await.map(window_says),
        };
        drop(offer);
        match approved {
            Ok(true) => {}
            Ok(false) if now_ms() < expires => {
                return Err(denied("the owner did not move this connection"));
            }
            Err(e) if e.code != ErrorCode::DeadlineExceeded => {
                return Err(denied("no approval UI is available in the active window"));
            }
            _ => {
                ticket.expired();
                return Err(denied("the request timed out"));
            }
        }
        // The owner approved one exact activation and one exact grant: if either moved on while the prompt was open,
        // the answer is for something that no longer exists. Nothing can switch the workspace from here to the end.
        let _gate = hub.switches.binding();
        if active(hub) != Some((window, identity.clone(), generation)) {
            return Err(moot(
                "the active workspace changed meanwhile; make your call again",
            ));
        }
        let current = find().ok_or_else(|| denied("this connection is no longer authorized"))?;
        if current.workspace != grant.workspace || current.scopes != grant.scopes {
            return Err(moot(
                "the connection changed meanwhile; make your call again",
            ));
        }
        let binding = WorkspaceBinding {
            identity: identity.clone(),
            generation: u64::try_from(generation).unwrap_or(0),
        };
        if !server.rebind_grant(&grant.id, &binding) {
            return Err(denied("this connection is no longer authorized"));
        }
        self.bindings.set(principal, Some(&identity));
        Ok(label)
    }

    /// True when the public address is chosen by CodeMCP (the Named Tunnel, else a Quick Tunnel) rather than typed in.
    /// The Named Tunnel hostname the origin would be published on if it started now, without starting anything.
    pub(crate) async fn planned_named_host(&self) -> Option<String> {
        let mut cfg = self.st().cfg.clone();
        // A preference only chooses between the automatic addresses.
        if !Self::automatic(&cfg) {
            cfg.prefer = None;
        }
        self.named_host(&cfg).await
    }

    fn automatic(cfg: &Persisted) -> bool {
        cfg.public_url.is_none() && !cfg.dev_loopback
    }

    /// The host of an owner-chosen public URL while the origin runs on it.
    pub fn manual_public_host(&self) -> Option<String> {
        let st = self.st();
        let live = st.live.as_ref()?;
        (live.ingress == Ingress::Manual).then(|| live.urls.host.clone())
    }

    /// Starts the origin when the persisted settings enable it and the owner chose the address. A failure is reported
    /// through the status. An automatic address waits for [`Self::ensure`]: the editor pushes the Named Tunnel
    /// settings after the gateway starts, and starting a Quick Tunnel first would only be torn down again.
    pub async fn autostart(&self) {
        let cfg = self.st().cfg.clone();
        if cfg.enabled && !Self::automatic(&cfg) {
            self.ensure().await;
        }
    }

    /// Starts the origin when OAuth is enabled and it is not running, and replaces a Quick Tunnel that ended.
    pub async fn ensure(&self) {
        let _gate = self.gate.lock().await;
        let cfg = self.st().cfg.clone();
        if !cfg.enabled || (self.st().live.is_some() && !self.quick_ended().await) {
            return;
        }
        self.st().starting = true;
        self.publish(&cfg).await;
    }

    /// Re-chooses the automatic address after the Named Tunnel was set up, changed or stopped: a Named Tunnel in
    /// OAuth mode wins, otherwise a Quick Tunnel carries OAuth. The address is not changed when it is already right.
    pub async fn refresh_ingress(&self) {
        let _gate = self.gate.lock().await;
        let cfg = self.st().cfg.clone();
        if !cfg.enabled || !Self::automatic(&cfg) {
            return;
        }
        self.publish(&cfg).await;
    }

    /// Whether the Quick Tunnel that carries the running origin has given up. It cannot come back on its address.
    async fn quick_ended(&self) -> bool {
        let quick = self
            .st()
            .live
            .as_ref()
            .is_some_and(|l| l.ingress == Ingress::Quick);
        let cf = self
            .hub
            .upgrade()
            .and_then(|h| h.cloudflare_manager().cloned());
        match cf {
            Some(cf) if quick => cf.oauth_quick_ended().await,
            _ => false,
        }
    }

    /// Whether [`Self::ensure`] has something to repair: an automatic address whose Quick Tunnel ended, or whose start
    /// failed for a reason that may pass. An address that waits for the owner or for the Named Tunnel is not retried.
    async fn needs_repair(&self) -> bool {
        let failed = {
            let st = self.st();
            if !st.cfg.enabled || st.starting || !Self::automatic(&st.cfg) {
                return false;
            }
            st.live.is_none()
                && st.error.as_ref().is_some_and(|(code, _)| {
                    matches!(code.as_str(), START_FAILED | ROLLBACK_FAILED)
                })
        };
        failed || self.quick_ended().await
    }

    /// Repairs an automatic address in the background, waiting longer after each attempt. Ends with the gateway.
    pub fn watch(self: &Arc<Self>, redial: Redial) {
        let me = Arc::downgrade(self);
        let task = tokio::spawn(async move {
            let mut attempts = Attempts::default();
            let mut due: Option<Instant> = None;
            loop {
                tokio::time::sleep(redial.poll()).await;
                let Some(me) = me.upgrade() else {
                    return;
                };
                if !me.needs_repair().await {
                    due = None;
                    attempts.serving(Instant::now(), &redial);
                    continue;
                }
                attempts.not_serving();
                let at = *due.get_or_insert_with(|| Instant::now() + attempts.next_delay(&redial));
                if Instant::now() >= at {
                    due = None;
                    me.ensure().await;
                }
            }
        });
        let old = self
            .watcher
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .replace(task);
        if let Some(old) = old {
            old.abort();
        }
    }

    /// Brings the origin to the address the settings call for. The caller holds the gate.
    async fn publish(&self, cfg: &Persisted) {
        let planned = self.plan(cfg, AddressChange::Unattended).await;
        let same = match &planned {
            Ok((eff, ingress)) => {
                let want = resolve(eff).ok().map(|u| u.issuer);
                let st = self.st();
                st.live
                    .as_ref()
                    .is_some_and(|l| l.ingress == *ingress && Some(&l.urls.issuer) == want.as_ref())
            }
            Err(_) => false,
        };
        if same {
            self.st().starting = false;
            return;
        }
        let previous = {
            let mut st = self.st();
            st.starting = true;
            st.error = None;
            st.live.take()
        };
        if let Some(live) = previous {
            live.stop().await;
        }
        let r = match planned {
            Ok((eff, ingress)) => {
                self.start_live(&eff, ingress, AddressChange::Unattended)
                    .await
            }
            Err(e) => Err(e),
        };
        match r {
            Ok(mut live) => {
                let moved = live.adopt_pending;
                self.adopt(&mut live).await;
                let mut st = self.st();
                st.starting = false;
                st.self_test = None;
                st.moved |= moved;
                st.live = Some(live);
            }
            Err((code, m)) => {
                let mut st = self.st();
                st.starting = false;
                st.self_test = None;
                st.error = Some((code.to_owned(), m));
            }
        }
    }

    /// The Named Tunnel's hostname when an automatic address uses it. A Named Tunnel in Access mode is never reused:
    /// its hostname is protected by Access, which OAuth clients cannot satisfy.
    async fn named_host(&self, cfg: &Persisted) -> Option<String> {
        if cfg.prefer.as_deref() == Some("quick") {
            return None;
        }
        let hub = self.hub.upgrade()?;
        let (host, mode) = hub.cloudflare_manager()?.named_plan().await?;
        (mode == "oauth").then_some(host)
    }

    /// What the stored grants were issued for; `None` without a readable database (starting reports a damaged one).
    fn issued_for(&self) -> Option<IssuedFor> {
        let running = self.st().live.as_ref().map(|l| l.server.store().clone());
        let store = match running {
            Some(s) => s,
            None => {
                let path = self.dir.join("oauth.db");
                if !path.exists() {
                    return None;
                }
                Store::open(&path).ok()?
            }
        };
        store.issued_for(now_ms()).ok()?
    }

    /// How many working grants turning OAuth on would end, because the address it would use is not theirs.
    pub async fn grants_lost_by_enabling(&self) -> usize {
        let cfg = self.st().cfg.clone();
        let next = if Self::automatic(&cfg) {
            self.named_host(&cfg).await.map(|h| format!("https://{h}"))
        } else {
            match resolve(&cfg) {
                Ok(u) => Some(u.issuer),
                Err(_) => return 0,
            }
        };
        self.issued_for()
            .filter(|i| AddressChange::Ask.needs_owner(i, next.as_deref()))
            .map_or(0, |i| i.active)
    }

    /// Chooses where the origin is published. An owner-chosen URL (or development loopback) is left alone. Otherwise
    /// the Named Tunnel carries OAuth when one is set up in OAuth mode, and a Quick Tunnel is started when none is,
    /// unless clients were approved for a lasting address: they would lose access for good, so OAuth waits instead.
    async fn plan(
        &self,
        cfg: &Persisted,
        change: AddressChange,
    ) -> Result<(Persisted, Ingress), Failure> {
        if !Self::automatic(cfg) {
            return Ok((cfg.clone(), Ingress::Manual));
        }
        let cf = self
            .hub
            .upgrade()
            .and_then(|h| h.cloudflare_manager().cloned())
            .ok_or_else(|| start_failed("Cloudflare tunnels are not available"))?;
        let mut eff = cfg.clone();
        if let Some(host) = self.named_host(cfg).await {
            eff.public_url = Some(format!("https://{host}"));
            return Ok((eff, Ingress::Named));
        }
        if let Some(i) = self.issued_for().filter(|i| change.needs_owner(i, None)) {
            return Err(if change == AddressChange::Ask {
                address_changed(&i)
            } else {
                (
                    NAMED_UNAVAILABLE,
                    format!(
                        "OAuth waits for {}: {} authorized clients were approved for that address and would lose access at another one",
                        i.issuer, i.active
                    ),
                )
            });
        }
        let url = cf
            .ensure_oauth_quick()
            .await
            .map_err(|e| start_failed(e.message))?;
        eff.public_url = Some(url);
        Ok((eff, Ingress::Quick))
    }

    /// Plans the address and starts the origin on it.
    async fn start_planned(&self, cfg: &Persisted, change: AddressChange) -> Result<Live, Failure> {
        let (eff, ingress) = self.plan(cfg, change).await?;
        self.start_live(&eff, ingress, change).await
    }

    async fn start_live(
        &self,
        cfg: &Persisted,
        ingress: Ingress,
        change: AddressChange,
    ) -> Result<Live, Failure> {
        let urls = resolve(cfg).map_err(start_failed)?;
        let mut icfg = IssuerConfig::new(&urls.issuer, &urls.resource);
        icfg.scopes_supported.clone_from(&cfg.scopes);
        icfg.allow_loopback_http = !urls.secure;
        icfg.validate().map_err(|e| start_failed(e.to_string()))?;
        std::fs::create_dir_all(&self.dir)
            .map_err(|_| start_failed("the OAuth state directory could not be created"))?;
        // A damaged database is set aside below, which an open handle would prevent.
        self.st().kept = None;
        let (store, storage_reset) = open_store(&self.dir).map_err(start_failed)?;
        let clock = Arc::new(SystemClock);
        let resolver = Arc::new(HttpClientResolver::new(&icfg, clock.clone()));
        let issued = store
            .issued_for(now_ms())
            .map_err(|_| start_failed("the OAuth database could not be read"))?;
        // Grants of another issuer are refused by validation, so they stay unusable until the change is committed.
        if let Some(i) = issued.filter(|i| change.needs_owner(i, Some(&urls.issuer))) {
            return Err(address_changed(&i));
        }
        let server = Arc::new(
            OAuthServer::new(icfg, store, clock, resolver)
                .map_err(|e| start_failed(e.to_string()))?,
        );
        {
            // The server revokes a grant itself when it sees a replayed code or refresh token.
            let (hub, bindings) = (self.hub.clone(), self.bindings.clone());
            server.on_grant_revoked(move |g| {
                bindings.forget(&g.principal);
                if let Some(hub) = hub.upgrade() {
                    hub.on_principal_revoked(&g.principal);
                }
            });
        }
        let adopt_pending = server.store().issuer_changed();
        let origin = serve(
            OriginParams {
                server: Arc::clone(&server),
                mcp: Arc::clone(&self.mcp),
                hub: self.hub.clone(),
                public_host: urls.host.clone(),
                public_port: urls.port,
                dev_loopback: cfg.dev_loopback,
                secure: urls.secure,
                bindings: self.bindings.clone(),
            },
            cfg.port,
            // Only the owner's own proxy is pointed at the port; a tunnel hands requests over in memory.
            if ingress == Ingress::Manual {
                BusyPort::Fail
            } else {
                BusyPort::PickAnother
            },
        )
        .await
        .map_err(|_| start_failed(PORT_TAKEN))?;
        let sweeper = {
            let s = Arc::clone(&server);
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(Duration::from_secs(60));
                loop {
                    tick.tick().await;
                    s.sweep();
                }
            })
        };
        Ok(Live {
            ingress,
            server,
            origin,
            sweeper,
            urls,
            storage_reset,
            adopt_pending,
        })
    }

    /// Commits an issuer change once the new origin is the one in force and its settings are saved: revokes every grant
    /// of the previous issuer. Also ends a Quick Tunnel that the chosen address no longer uses.
    async fn adopt(&self, live: &mut Live) {
        if live.adopt_pending {
            live.adopt_pending = false;
            let revoked = live.server.invalidate_all_for_issuer_change();
            self.bindings.clear();
            if let Some(hub) = self.hub.upgrade() {
                for g in &revoked {
                    hub.on_principal_revoked(&g.principal);
                }
            }
        }
        if live.ingress != Ingress::Quick
            && let Some(cf) = self
                .hub
                .upgrade()
                .and_then(|h| h.cloudflare_manager().cloned())
        {
            cf.stop_oauth_quick().await;
        }
    }

    fn persist(&self, cfg: &Persisted) -> Result<(), ProtocolError> {
        std::fs::create_dir_all(&self.dir)
            .and_then(|()| write_json_private(&self.dir.join("config.json"), cfg))
            .map_err(|_| {
                ProtocolError::new(ErrorCode::Internal, "OAuth settings could not be saved")
            })
    }

    /// `oauth.configure`.
    pub async fn configure(&self, p: &Value) -> Result<Value, ProtocolError> {
        let _gate = self.gate.lock().await;
        let enabled = p
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or_else(|| bad("enabled is required"))?;
        let confirm = p.get("confirmIssuerChange").and_then(Value::as_bool) == Some(true);
        let old = self.st().cfg.clone();
        let mut new = Persisted {
            enabled,
            ..old.clone()
        };
        match p.get("publicUrl") {
            None => {}
            Some(Value::Null) => new.public_url = None,
            Some(Value::String(s)) if s.len() <= 512 => new.public_url = Some(s.trim().to_owned()),
            Some(_) => return Err(bad("publicUrl must be a string")),
        }
        if let Some(v) = p.get("port") {
            new.port = v
                .as_u64()
                .and_then(|v| u16::try_from(v).ok())
                .filter(|v| *v >= 1024)
                .ok_or_else(|| bad("port must be 1024-65535"))?;
        }
        if let Some(v) = p.get("devLoopback") {
            new.dev_loopback = v
                .as_bool()
                .ok_or_else(|| bad("devLoopback must be true or false"))?;
        }
        if let Some(v) = p.get("scopes") {
            new.scopes = parse_scopes(v)?;
        }
        match p.get("ingress").and_then(Value::as_str) {
            None => {}
            Some("auto") => new.prefer = None,
            Some(i @ ("named" | "quick")) => new.prefer = Some(i.to_owned()),
            Some(_) => return Err(bad("ingress must be auto, named or quick")),
        }
        let mut chosen = false;
        if enabled {
            if new.port == 0 {
                let url_port = new
                    .public_url
                    .as_deref()
                    .filter(|u| u.starts_with("http://"))
                    .and_then(|u| Url::parse(u).ok())
                    .and_then(|u| u.port());
                chosen = url_port.is_none();
                new.port = url_port
                    .map_or_else(free_port, Ok)
                    .map_err(|_| ProtocolError::new(ErrorCode::Internal, "no free port"))?;
            }
            if !Self::automatic(&new) {
                let urls = resolve(&new).map_err(|m| bad(&m))?;
                if is_temporary(&urls.host) {
                    return Err(bad(
                        "publicUrl must not be a trycloudflare.com address: it belongs to a Quick Tunnel and ends with it",
                    ));
                }
                if new.public_url.is_some() {
                    new.public_url = Some(urls.issuer);
                }
            }
        }
        if !enabled {
            // Saved first: when that fails nothing was stopped and the answer says so.
            self.persist(&new)?;
            let previous = {
                let mut st = self.st();
                st.cfg = new.clone();
                st.starting = false;
                st.error = None;
                st.self_test = None;
                st.moved = false;
                st.live.take()
            };
            if let Some(live) = previous {
                live.stop().await;
            }
            if let Some(cf) = self
                .hub
                .upgrade()
                .and_then(|h| h.cloudflare_manager().cloned())
            {
                cf.stop_oauth_quick().await;
            }
            return Ok(self.status());
        }
        // A replacement on another port can be started while the running origin keeps serving; on the same port the
        // running origin has to go first and is restored if the replacement cannot start.
        let overlap = self
            .st()
            .live
            .as_ref()
            .is_some_and(|l| l.origin.addr.port() != new.port);
        let mut previous = {
            let mut st = self.st();
            st.starting = true;
            st.error = None;
            if overlap { None } else { st.live.take() }
        };
        if let Some(live) = previous.take() {
            live.stop().await;
        }
        let change = if confirm {
            AddressChange::Confirmed
        } else {
            AddressChange::Ask
        };
        let this = self;
        let started = on_chosen_port(&mut new, chosen, free_port, |cfg| async move {
            this.start_planned(&cfg, change).await
        })
        .await;
        let failure = match started {
            Ok(mut live) => match self.persist(&new) {
                Ok(()) => {
                    self.adopt(&mut live).await;
                    let displaced = {
                        let mut st = self.st();
                        st.cfg = new.clone();
                        st.starting = false;
                        st.self_test = None;
                        st.moved = false;
                        st.live.replace(live)
                    };
                    if let Some(old_live) = displaced {
                        old_live.stop().await;
                    }
                    return Ok(self.status());
                }
                Err(e) => {
                    // Not saved: a restart would come back with the old settings, so the new origin must not stay.
                    live.stop().await;
                    e.message
                }
            },
            Err((_, m)) => m,
        };
        // Back to what was acknowledged before: the running origin (kept when it overlapped) or a restored one.
        let mut error = None;
        let needs_restore = self.st().live.is_none() && old.enabled;
        let restored = if needs_restore {
            match self.start_planned(&old, AddressChange::Unattended).await {
                Ok(mut live) => {
                    self.adopt(&mut live).await;
                    Some(live)
                }
                Err((code, m)) => {
                    error = Some(if code == START_FAILED {
                        (
                            ROLLBACK_FAILED.to_owned(),
                            format!("the previous address could not be restored: {m}"),
                        )
                    } else {
                        // It was waiting for its address before, and still is.
                        (code.to_owned(), m)
                    });
                    None
                }
            }
        } else {
            None
        };
        let mut st = self.st();
        if let Some(live) = restored {
            st.live = Some(live);
        }
        st.starting = false;
        st.error = error;
        Err(bad(&failure))
    }

    /// `oauth.status`: never contains a secret.
    pub fn status(&self) -> Value {
        let keeper = self.keeper().ok();
        let st = self.st();
        let cfg = &st.cfg;
        let derived = resolve(cfg).ok();
        let urls = st.live.as_ref().map(|l| &l.urls).or(derived.as_ref());
        let pending = st.live.as_ref().map_or(0, |l| l.server.pending().len());
        let (active, total) = keeper.map_or((0, 0), |s| {
            let g = all_grants(&s);
            (
                g.iter().filter(|g| g.status == GrantStatus::Active).count(),
                g.len(),
            )
        });
        let mut error = st.error.clone();
        if error.is_none() && st.live.as_ref().is_some_and(|l| l.storage_reset) {
            error = Some((
                "storage_reset".to_owned(),
                "The OAuth database was damaged and has been replaced; earlier grants were lost."
                    .to_owned(),
            ));
        }
        let state = if !cfg.enabled {
            "not_configured"
        } else if st.starting {
            "starting"
        } else if st.live.is_none() {
            if st.error.is_none() && Self::automatic(cfg) {
                "starting"
            } else {
                "error"
            }
        } else if pending > 0 {
            "awaiting_approval"
        } else if st.self_test.is_some_and(|(_, ok)| !ok) {
            "unreachable"
        } else {
            "ready"
        };
        let local_port = st
            .live
            .as_ref()
            .map(|l| l.origin.addr.port())
            .or_else(|| (cfg.port != 0).then_some(cfg.port));
        json!({
            "enabled": cfg.enabled,
            "state": state,
            "issuer": urls.map(|u| u.issuer.clone()),
            "mcpUrl": urls.map(|u| u.resource.clone()),
            "publicHost": urls.map(|u| match u.port {
                Some(p) => format!("{}:{p}", u.host),
                None => u.host.clone(),
            }),
            "localOriginUrl": local_port.map(|p| format!("http://127.0.0.1:{p}")),
            "port": local_port,
            "devLoopback": cfg.dev_loopback,
            "ingress": st.live.as_ref().map_or_else(
                || if Self::automatic(cfg) { "auto" } else { "manual" },
                |l| l.ingress.as_str(),
            ),
            "prefer": cfg.prefer,
            "scopesOffered": cfg.scopes,
            "pendingConsents": pending,
            "grants": {"active": active, "total": total},
            // Said until the first client is approved at the new address.
            "issuerChanged": st.live.as_ref().is_some_and(|l| l.server.store().issuer_changed()) || (st.moved && active == 0),
            "error": error.map(|(code, message)| json!({"code": code, "message": message})),
            "lastSelfTest": st.self_test.map(|(at, ok)| json!({"at": at, "ok": ok})),
        })
    }

    /// Display names of the OAuth clients by principal id (`oauth:` + 16 hex), for labelling calls in
    /// the history. Empty while OAuth is not running; a grant deleted from history has no name.
    pub fn client_names(&self) -> std::collections::HashMap<String, String> {
        let Ok(server) = self.server() else {
            return std::collections::HashMap::new();
        };
        all_grants(&server)
            .into_iter()
            .map(|g| (server.principal_id(&g.client_id, &g.id), g.client_display))
            .collect()
    }

    /// Principal, client display name and whether the grant is still usable, for every grant. Empty while OAuth is not
    /// running.
    pub(crate) fn grant_clients(&self) -> Vec<(String, String, bool)> {
        let Ok(server) = self.server() else {
            return Vec::new();
        };
        all_grants(&server)
            .into_iter()
            .map(|g| {
                let principal = server.principal_id(&g.client_id, &g.id);
                (principal, g.client_display, g.status == GrantStatus::Active)
            })
            .collect()
    }

    fn server(&self) -> Result<Arc<OAuthServer>, ProtocolError> {
        self.st()
            .live
            .as_ref()
            .map(|l| Arc::clone(&l.server))
            .ok_or_else(|| {
                ProtocolError::new(ErrorCode::UnsupportedCapability, "OAuth is not running")
            })
    }

    /// The server that holds the grants: the running one, else one opened on the database alone, so that access can
    /// be seen and taken away while OAuth is off or cannot start.
    fn keeper(&self) -> Result<Arc<OAuthServer>, ProtocolError> {
        if let Ok(server) = self.server() {
            return Ok(server);
        }
        let mut st = self.st();
        if st.kept.is_none() {
            st.kept = self.open_kept();
        }
        st.kept.clone().ok_or_else(|| {
            ProtocolError::new(ErrorCode::UnsupportedCapability, "OAuth is not running")
        })
    }

    /// `None` without a readable database that ever issued anything. It is bound to the issuer it already has, so
    /// opening it changes nothing.
    fn open_kept(&self) -> Option<Arc<OAuthServer>> {
        let path = self.dir.join("oauth.db");
        if !path.exists() {
            return None;
        }
        let store = Store::open(&path).ok()?;
        let issuer = store.issued_for(now_ms()).ok()??.issuer;
        let mut icfg = IssuerConfig::new(&issuer, format!("{issuer}/mcp"));
        icfg.allow_loopback_http = issuer.starts_with("http://");
        let clock = Arc::new(SystemClock);
        let resolver = Arc::new(HttpClientResolver::new(&icfg, clock.clone()));
        OAuthServer::new(icfg, store, clock, resolver)
            .ok()
            .map(Arc::new)
    }

    /// `oauth.grants`.
    pub fn grants(&self, p: &Value) -> Result<Value, ProtocolError> {
        let server = self.keeper()?;
        let n = |k: &str| {
            p.get(k)
                .and_then(Value::as_u64)
                .map(|v| usize::try_from(v).unwrap_or(usize::MAX))
        };
        let all = all_grants(&server);
        let offset = n("offset").unwrap_or(0);
        let limit = n("limit").unwrap_or(50).min(200);
        // The editor reads `identity` as a plain kind string ("cimd" | "dynamic" | "known").
        let grants: Vec<Value> = all
            .iter()
            .skip(offset)
            .take(limit)
            .map(|g| {
                let mut v = serde_json::to_value(g).unwrap_or(Value::Null);
                let kind = match &g.identity {
                    ClientIdentity::CimdVerifiedDocument { .. } => "cimd",
                    ClientIdentity::DynamicUnverified => "dynamic",
                    ClientIdentity::Known(_) => "known",
                };
                if let Some(o) = v.as_object_mut() {
                    o.insert("identity".to_owned(), json!(kind));
                }
                v
            })
            .collect();
        Ok(json!({"grants": grants, "total": all.len()}))
    }

    /// `oauth.revoke`.
    pub fn revoke(&self, p: &Value) -> Result<Value, ProtocolError> {
        let server = self.keeper()?;
        let id = p
            .get("grantId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or_else(|| bad("grantId is required"))?;
        let principal = all_grants(&server)
            .into_iter()
            .find(|g| g.id == id)
            .map(|g| server.principal_id(&g.client_id, &g.id));
        // Forget the cached workspace binding BEFORE the database revoke: a request that was verified just before
        // the revoke can then no longer re-populate a binding that outlives the grant.
        if let Some(principal) = &principal {
            self.bindings.forget(principal);
        }
        let revoked = server.revoke_grant(id);
        // A revocation that could not be saved is in force as well.
        if *revoked.as_ref().unwrap_or(&true)
            && let Some(principal) = principal
        {
            self.bindings.forget(&principal);
            if let Some(hub) = self.hub.upgrade() {
                hub.on_principal_revoked(&principal);
            }
        }
        Ok(json!({"revoked": revoked.map_err(not_recorded)?}))
    }

    /// `oauth.deleteRevoked`: forget only an already revoked grant. The
    /// revocation fence has already fired; no principal is reactivated.
    pub fn delete_revoked(&self, p: &Value) -> Result<Value, ProtocolError> {
        let id = p
            .get("grantId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or_else(|| bad("grantId is required"))?;
        let deleted = self.keeper()?.delete_revoked_grant(id);
        Ok(json!({"deleted": deleted}))
    }

    /// `oauth.clients`: owner-created clients (never their secrets).
    pub fn clients(&self) -> Result<Value, ProtocolError> {
        let server = self.keeper()?;
        Ok(json!({"clients": server.list_static_clients()}))
    }

    /// `oauth.clientCreate`: creates a client for connectors that cannot register themselves. The secret is in
    /// this response only.
    pub fn client_create(&self, p: &Value) -> Result<Value, ProtocolError> {
        let server = self.server()?;
        let name = p.get("name").and_then(Value::as_str).unwrap_or("");
        if name.len() > 200 {
            return Err(bad("name is too long"));
        }
        let uris: Vec<String> = p
            .get("redirectUris")
            .and_then(Value::as_array)
            .filter(|a| a.len() <= 10)
            .ok_or_else(|| bad("redirectUris is required"))?
            .iter()
            .map(|u| u.as_str().map(str::to_owned))
            .collect::<Option<_>>()
            .ok_or_else(|| bad("redirectUris must be strings"))?;
        let created = server
            .create_static_client(name, &uris)
            .map_err(|e| bad(&e.to_string()))?;
        Ok(json!({"client": created.client, "clientSecret": created.client_secret}))
    }

    /// `oauth.clientDelete`: removes the client and revokes every grant it holds.
    pub fn client_delete(&self, p: &Value) -> Result<Value, ProtocolError> {
        let server = self.keeper()?;
        let id = p
            .get("clientId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or_else(|| bad("clientId is required"))?;
        let principals: Vec<String> = all_grants(&server)
            .iter()
            .filter(|g| g.client_id == id)
            .map(|g| server.principal_id(&g.client_id, &g.id))
            .collect();
        let revoked = match server.delete_static_client(id) {
            Ok(Some(revoked)) => revoked,
            Ok(None) => return Ok(json!({"deleted": false, "revoked": 0})),
            Err(e) => {
                for p in &principals {
                    self.bindings.forget(p);
                    if let Some(hub) = self.hub.upgrade() {
                        hub.on_principal_revoked(p);
                    }
                }
                return Err(not_recorded(e));
            }
        };
        for g in &revoked {
            self.bindings.forget(&g.principal);
        }
        if let Some(hub) = self.hub.upgrade() {
            for g in &revoked {
                hub.on_principal_revoked(&g.principal);
            }
        }
        Ok(json!({"deleted": true, "revoked": revoked.len()}))
    }

    /// `oauth.revokeAll`.
    pub fn revoke_all(&self) -> Result<Value, ProtocolError> {
        let server = self.keeper()?;
        let revoked = server.revoke_all();
        self.bindings.clear();
        if let Some(hub) = self.hub.upgrade() {
            hub.on_principal_revoked("oauth:");
        }
        Ok(json!({"revoked": revoked.map_err(not_recorded)?}))
    }

    /// `oauth.test`: checks the public URL from this machine the way a remote client would.
    pub async fn test(&self) -> Result<Value, ProtocolError> {
        let (server, issuer, mcp_url, dev) = {
            let st = self.st();
            let live = st.live.as_ref().ok_or_else(|| {
                ProtocolError::new(ErrorCode::UnsupportedCapability, "OAuth is not running")
            })?;
            (
                Arc::clone(&live.server),
                live.urls.issuer.clone(),
                live.urls.resource.clone(),
                st.cfg.dev_loopback,
            )
        };
        let mut checks: Vec<Value> = Vec::new();
        // `key` is the code the extension words (with `error` as its value where there is one); `detail` stays the
        // English sentence for clients that do not know the code.
        let mut add = |id: &str, ok: bool, key: &str, detail: &str| {
            let params = if key.ends_with("_error") {
                json!({"error": detail})
            } else {
                json!({})
            };
            checks
                .push(json!({"id": id, "ok": ok, "key": key, "params": params, "detail": detail}));
            ok
        };
        if !issuer.starts_with("https://") && !dev {
            add(
                "https",
                false,
                "oauth.https_required",
                "the public URL is not https",
            );
        } else {
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(5))
                .build()
                .map_err(|_| ProtocolError::new(ErrorCode::Internal, "http client unavailable"))?;
            let prm_url = format!("{issuer}{}", server.prm_paths().remove(0));
            let as_url = format!("{issuer}{}", server.as_metadata_paths().remove(0));
            let prm = fetch_json(client.get(&prm_url)).await;
            let reachable = add(
                "reachable",
                prm.is_ok(),
                if prm.is_ok() {
                    "oauth.reachable_ok"
                } else {
                    "oauth.reachable_error"
                },
                prm.as_ref()
                    .err()
                    .map_or("protected resource metadata fetched", String::as_str),
            );
            if let Ok(prm) = &prm {
                add(
                    "resource",
                    prm["resource"] == json!(mcp_url),
                    "oauth.resource",
                    "resource equals the MCP URL",
                );
                add(
                    "authorizationServer",
                    prm["authorization_servers"][0] == json!(issuer),
                    "oauth.authorization_server",
                    "authorization_servers[0] equals the issuer",
                );
            }
            if reachable {
                let meta = fetch_json(client.get(&as_url)).await;
                match &meta {
                    Ok(m) => {
                        add(
                            "issuer",
                            m["issuer"] == json!(issuer),
                            "oauth.issuer",
                            "metadata issuer equals the issuer",
                        );
                        add(
                            "pkce",
                            m["code_challenge_methods_supported"]
                                .as_array()
                                .is_some_and(|a| a.iter().any(|v| v == "S256")),
                            "oauth.pkce",
                            "S256 is advertised",
                        );
                    }
                    Err(e) => {
                        add("issuer", false, "oauth.issuer_error", e);
                    }
                }
                let r = client
                    .post(&mcp_url)
                    .header("content-type", "application/json")
                    .body("{}")
                    .send()
                    .await;
                match r {
                    Ok(r) => {
                        let challenge = r
                            .headers()
                            .get("www-authenticate")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        let ok = r.status().as_u16() == 401
                            && challenge
                                .contains(&format!("resource_metadata=\"{}\"", server.prm_url()));
                        add(
                            "unauthenticated",
                            ok,
                            "oauth.unauthenticated",
                            "/mcp without a token answers 401 with the resource metadata challenge",
                        );
                    }
                    Err(_) => {
                        add(
                            "unauthenticated",
                            false,
                            "oauth.connection_failed",
                            "connection failed",
                        );
                    }
                }
            }
        }
        let ok = checks.iter().all(|c| c["ok"] == json!(true));
        self.st().self_test = Some((now_ms(), ok));
        Ok(json!({"ok": ok, "checks": checks}))
    }

    /// Stops the origin (gateway shutdown).
    pub async fn shutdown(&self) {
        let watcher = self
            .watcher
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(w) = watcher {
            w.abort();
        }
        let _gate = self.gate.lock().await;
        let live = self.st().live.take();
        if let Some(l) = live {
            l.stop().await;
        }
    }
}

fn parse_scopes(v: &Value) -> Result<Vec<String>, ProtocolError> {
    let arr = v.as_array().ok_or_else(|| bad("scopes must be a list"))?;
    let mut out: Vec<String> = Vec::new();
    for s in arr {
        let s = s
            .as_str()
            .filter(|s| ALLOWED_SCOPES.contains(s))
            .ok_or_else(|| bad("unknown scope"))?;
        if !out.iter().any(|x| x == s) {
            out.push(s.to_owned());
        }
    }
    if out.is_empty() {
        return Err(bad("at least one scope must be offered"));
    }
    Ok(out)
}

async fn fetch_json(req: reqwest::RequestBuilder) -> Result<Value, String> {
    let mut r = req
        .send()
        .await
        .map_err(|_| "connection failed".to_owned())?;
    let status = r.status().as_u16();
    let mut body: Vec<u8> = Vec::new();
    while let Some(c) = r
        .chunk()
        .await
        .map_err(|_| "connection failed".to_owned())?
    {
        if body.len() + c.len() > MAX_TEST_BODY {
            return Err("response too large".to_owned());
        }
        body.extend_from_slice(&c);
    }
    if status != 200 {
        return Err(format!("HTTP {status}"));
    }
    serde_json::from_slice(&body).map_err(|_| "response is not JSON".to_owned())
}

// ---- owner consent -------------------------------------------------------------------------------------------

/// Hands a pending consent to the owner through the active window. Every failure path ends in a denial.
pub(crate) fn spawn_consent(hub: Weak<Hub>, server: Arc<OAuthServer>, pending: PendingConsent) {
    tokio::spawn(async move {
        let deny = |server: &OAuthServer| {
            let _ = server.decide(
                &pending.id,
                &pending.decision_token,
                Decision {
                    approve: false,
                    scopes_granted: Vec::new(),
                    workspace: None,
                },
            );
        };
        if !consent(&hub, &server, &pending).await {
            deny(&server);
        }
    });
}

fn client_json(v: &PendingView) -> Value {
    let (identity, host) = match &v.identity {
        ClientIdentity::CimdVerifiedDocument { host } => ("cimd", Some(host.clone())),
        ClientIdentity::DynamicUnverified => ("dynamic", None),
        ClientIdentity::Known(_) => ("known", None),
    };
    json!({"display": v.client_display, "id": v.client_id, "identity": identity, "host": host})
}

/// Returns true once a decision (approval) was recorded; false means "deny".
async fn consent(hub: &Weak<Hub>, server: &OAuthServer, p: &PendingConsent) -> bool {
    let Some(hub) = hub.upgrade() else {
        return false;
    };
    let Some(view) = server.pending().into_iter().find(|v| v.id == p.id) else {
        return false;
    };
    let active = |hub: &Hub| {
        let lease = hub.lease().ok()?;
        match (lease.state, lease.window_id, lease.workspace_identity) {
            (codemcp_coordinator::State::Active, Some(w), Some(i)) => {
                Some((w, i, lease.generation))
            }
            _ => None,
        }
    };
    let Some((window, identity, generation)) = active(&hub) else {
        return false;
    };
    let ttl_ms = (p.expires_ms - now_ms()).clamp(1, 600_000);
    let payload = json!({
        "consentId": p.id,
        "decisionToken": p.decision_token,
        "code": view.code,
        "requestOrigin": view.request_origin,
        "startedAtUnixMs": view.created_ms,
        "client": client_json(&view),
        "redirectUri": view.redirect_uri,
        "redirectHost": view.redirect_host,
        "redirectLoopback": view.redirect_loopback,
        "scopesRequested": view.scopes_requested,
        "scopesAllowed": view.scopes_allowed,
        "resource": view.resource,
        "issuer": view.issuer,
        "workspaceIdentity": identity,
        "generation": generation,
        "expiresAtUnixMs": p.expires_ms,
    });
    let _attention = hub
        .attention
        .watch(&window, crate::attention::Need::Consent);
    let Ok(answer) = hub
        .request_window(
            &window,
            "ui.oauth.consent",
            payload,
            Duration::from_millis(u64::try_from(ttl_ms).unwrap_or(1)),
        )
        .await
    else {
        return false;
    };
    let ids_match =
        answer["consentId"] == json!(p.id) && answer["decisionToken"] == json!(p.decision_token);
    if !ids_match || answer["approve"] != json!(true) {
        return false;
    }
    let scopes: Vec<String> = answer["scopes"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|s| s.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    // The approval was given for one exact activation: this window, this workspace and this generation. If the
    // owner handed the workspace to another window, switched workspaces, or deactivated and reactivated the same
    // one (a new generation) while the prompt was open, the answer is for something that no longer exists.
    if active(&hub) != Some((window, identity.clone(), generation)) {
        return false;
    }
    server
        .decide(
            &p.id,
            &p.decision_token,
            Decision {
                approve: true,
                scopes_granted: scopes,
                workspace: Some(WorkspaceBinding {
                    identity,
                    generation: u64::try_from(generation).unwrap_or(0),
                }),
            },
        )
        .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_port_taken_since_it_was_picked_is_replaced_but_the_owners_port_is_not() {
        let taken = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("a port");
        let port = taken.local_addr().expect("an address").port();
        let start = |cfg: Persisted| async move {
            std::net::TcpListener::bind(("127.0.0.1", cfg.port))
                .map(|_| cfg.port)
                .map_err(|_| start_failed(PORT_TAKEN))
        };
        let mut cfg = Persisted {
            port,
            ..Persisted::default()
        };
        assert!(
            on_chosen_port(&mut cfg, false, free_port, start)
                .await
                .is_err()
        );
        assert_eq!(cfg.port, port);
        let got = on_chosen_port(&mut cfg, true, free_port, start)
            .await
            .expect("another port");
        assert!(got != port && got == cfg.port);
    }
}
