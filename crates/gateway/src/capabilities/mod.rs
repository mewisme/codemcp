//! Capabilities defined by files (MCP servers for now): the gateway keeps what each window sent, projects the
//! definitions of the lease holder's window (and the global ones it carries), connects the servers the owner trusts and
//! publishes their tools into the one registry. Nothing outlives the lease it was published under.
//!
//! Lock order: the state lock is taken before the hub's lock, never the other way around.

mod ipc;
mod route;
mod trust;

pub(crate) use route::{Failure, Route};

use crate::hub::{Hub, now_ms};
use codemcp_capability_config::{
    Auth, LockStatus, Lockfile, Resolution, ResolvedServer, Scope, Selectable, ServerState,
    Severity, SourceFile, ToolCategory, Transport, canonical_json, exposed_tool_name,
    sha256_digest,
};
use codemcp_coordinator::State as LeaseState;
use codemcp_mcp::{RegistryHandle, ToolDef};
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use codemcp_upstream::{Connection, Limits, Secretish, ToolDesc, TransportSpec, UpstreamError};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::Duration;
use tokio::sync::{Semaphore, watch};
use trust::{Trust, TrustStore};

/// Most servers connected at once.
const MAX_CONNECTED: usize = 32;
/// Most calls one server runs at once.
const MAX_CALLS_PER_SERVER: usize = 8;
/// Longest tool description passed on to models, in characters.
const MAX_DESCRIPTION: usize = 2000;

#[derive(Debug, Clone, Deserialize)]
struct Root {
    index: u32,
    #[serde(default)]
    path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct Problem {
    #[serde(default)]
    path: String,
    #[serde(default)]
    code: String,
    #[serde(default)]
    message: String,
}

#[derive(Deserialize)]
struct SyncPayload {
    seq: u64,
    trusted: bool,
    #[serde(default)]
    roots: Vec<Root>,
    #[serde(default)]
    files: Vec<SourceFile>,
    #[serde(default)]
    problems: Vec<Problem>,
}

/// What one window last sent.
struct WindowSnapshot {
    seq: u64,
    trusted: bool,
    roots: Vec<Root>,
    resolution: Resolution,
    /// Lockfiles by root (`None` for global); `None` as a value is a file that could not be read.
    locks: Vec<(Option<u32>, Option<Lockfile>)>,
    problems: Vec<Problem>,
    /// A settings or server file is unreadable or invalid: nothing upstream may be offered.
    broken: bool,
}

/// The lease the runtime serves.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Active {
    window: String,
    workspace: String,
    generation: u64,
}

struct Credential {
    alias: String,
    origin: String,
    kind: String,
    secret: String,
    /// Changes whenever the value does.
    id: u64,
}

/// A new connection with its tools and the number of its resources and prompts.
type Opened = Result<
    (
        Arc<Connection>,
        watch::Receiver<u64>,
        Vec<ToolDesc>,
        usize,
        usize,
    ),
    UpstreamError,
>;

/// What a connection was opened for; any difference closes it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Identity {
    definition: String,
    credential: u64,
    cwd: Option<PathBuf>,
}

/// Everything needed to open a connection.
struct Launch {
    spec: TransportSpec,
    identity: Identity,
    destination: String,
    secret: Option<String>,
    timeout_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Health {
    Stopped,
    Connecting,
    Ready,
    Degraded,
    AuthRequired,
    Incompatible,
    Failed,
}

impl Health {
    fn as_str(self) -> &'static str {
        match self {
            Health::Stopped => "stopped",
            Health::Connecting => "connecting",
            Health::Ready => "ready",
            Health::Degraded => "degraded",
            Health::AuthRequired => "authRequired",
            Health::Incompatible => "incompatible",
            Health::Failed => "failed",
        }
    }
}

/// A server the owner asked to connect.
struct Server {
    generation: u64,
    health: Health,
    reason: Option<String>,
    checked_ms: u64,
    identity: Identity,
    destination: String,
    secret: Option<String>,
    timeout_ms: u64,
    conn: Option<Arc<Connection>>,
    watcher: Option<tokio::task::AbortHandle>,
    tools: Vec<ToolDesc>,
    resources: usize,
    prompts: usize,
    slots: Arc<Semaphore>,
}

impl Drop for Server {
    fn drop(&mut self) {
        if let Some(w) = self.watcher.take() {
            w.abort();
        }
        if let Some(conn) = self.conn.take()
            && let Ok(rt) = tokio::runtime::Handle::try_current()
        {
            rt.spawn(async move { conn.close().await });
        }
    }
}

#[derive(Default)]
struct Inner {
    windows: HashMap<String, WindowSnapshot>,
    /// (window, credential reference).
    credentials: HashMap<(String, String), Credential>,
    /// Profile chosen for a window's session.
    profiles: HashMap<String, String>,
    active: Option<Active>,
    /// By server alias.
    servers: BTreeMap<String, Server>,
    /// By exposed tool name.
    routes: HashMap<String, Arc<Route>>,
    /// Tool names the registry refused, by server alias.
    rejected: HashMap<String, usize>,
    /// Source of connection generations and credential ids.
    seq: u64,
    revision: u64,
}

impl Inner {
    fn next(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    fn active_snapshot(&self) -> Option<&WindowSnapshot> {
        self.windows.get(&self.active.as_ref()?.window)
    }
}

pub(crate) struct Capabilities {
    inner: Mutex<Inner>,
    trust: TrustStore,
    registry: OnceLock<RegistryHandle>,
}

fn invalid(m: impl Into<String>) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn find<'a>(resolution: &'a Resolution, alias: &str) -> Option<&'a ResolvedServer> {
    resolution.servers.iter().find(|s| s.alias == alias)
}

fn root_path(roots: &[Root], index: u32) -> Option<&str> {
    roots.iter().find(|r| r.index == index)?.path.as_deref()
}

fn trust_key(snap: &WindowSnapshot, workspace: &str, server: &ResolvedServer) -> String {
    let root = server
        .root
        .and_then(|r| root_path(&snap.roots, r))
        .unwrap_or("");
    trust::key(server.source.scope, workspace, root, &server.alias)
}

/// Whether a lockfile pins something else than the current definition.
fn lock_blocks(snap: &WindowSnapshot, server: &ResolvedServer) -> bool {
    snap.locks
        .iter()
        .filter(|(root, _)| root.is_none() || *root == server.root)
        .any(|(_, lock)| match lock {
            None => true,
            Some(lock) => lock
                .entries
                .get(&Lockfile::server_key(&server.id))
                .is_some_and(|e| {
                    e.source == server.source.scope && lock.verify(server) == LockStatus::Mismatch
                }),
        })
}

fn category(server: &ResolvedServer, tool: &str) -> Category {
    let Some(wanted) = server
        .spec
        .as_ref()
        .and_then(|s| s.tool_categories.get(tool))
    else {
        return Category::Network;
    };
    // Only the owner's global configuration may make a tool less restricted than the default (ADR-6); `network` is the
    // most restrictive category a definition can name.
    if server.source.scope != Scope::Global {
        return Category::Network;
    }
    match wanted {
        ToolCategory::Read => Category::Read,
        ToolCategory::Write => Category::Write,
        ToolCategory::Execute => Category::Execute,
        ToolCategory::Network => Category::Network,
    }
}

/// The canonical directory `cwd` of a stdio server, which may not leave `root`.
fn working_directory(root: &str, cwd: Option<&str>) -> Result<PathBuf, String> {
    let root = std::fs::canonicalize(root).map_err(|_| "the workspace folder is not readable")?;
    let dir = std::fs::canonicalize(root.join(cwd.unwrap_or(".")))
        .map_err(|_| "the working directory does not exist")?;
    if !dir.starts_with(&root) {
        return Err("the working directory is outside the workspace folder".into());
    }
    // Some programs (cmd.exe among them) cannot start in a verbatim `\\?\C:\` path.
    let text = dir.to_string_lossy();
    Ok(match text.strip_prefix(r"\\?\") {
        Some(plain) if !plain.starts_with("UNC\\") => PathBuf::from(plain),
        _ => dir,
    })
}

fn command_line(command: &str, args: &[String]) -> String {
    std::iter::once(command)
        .chain(args.iter().map(String::as_str))
        .map(|a| {
            if a.is_empty() || a.contains([' ', '"', '\t']) {
                Value::from(a).to_string()
            } else {
                a.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn destination(server: &ResolvedServer) -> (&'static str, String) {
    match server.spec.as_ref().map(|s| &s.transport) {
        Some(Transport::Stdio { command, args, .. }) => ("stdio", command_line(command, args)),
        Some(Transport::StreamableHttp { url }) => ("streamableHttp", url.clone()),
        None => ("stdio", String::new()),
    }
}

/// What a credential of this server is bound to: the URL's origin, or the definition digest of a command.
fn origin_of(server: &ResolvedServer) -> Option<String> {
    match &server.spec.as_ref()?.transport {
        Transport::Stdio { .. } => Some(server.digest.clone()),
        Transport::StreamableHttp { url } => url::Url::parse(url)
            .ok()
            .map(|u| u.origin().ascii_serialization()),
    }
}

fn auth_ref(auth: &Auth) -> Option<(&'static str, &str)> {
    match auth {
        Auth::None => None,
        Auth::Bearer { credential_ref } => Some(("bearer", credential_ref)),
        Auth::Header { credential_ref, .. } => Some(("header", credential_ref)),
        Auth::Env { credential_ref, .. } => Some(("env", credential_ref)),
        Auth::Oauth { credential_ref, .. } => Some(("oauth", credential_ref)),
    }
}

/// The credential a server of `window` uses, when the one held was typed for this very server.
fn credential<'a>(
    inner: &'a Inner,
    window: &str,
    server: &ResolvedServer,
) -> Option<&'a Credential> {
    let (kind, reference) = auth_ref(&server.spec.as_ref()?.auth)?;
    let held = inner
        .credentials
        .get(&(window.to_owned(), reference.to_owned()))?;
    (held.alias == server.alias
        && held.kind == kind
        && Some(&held.origin) == origin_of(server).as_ref())
    .then_some(held)
}

/// Whether `server` may be launched now, and how.
fn launch(
    inner: &Inner,
    trust: &TrustStore,
    server: &ResolvedServer,
) -> Result<Launch, (Health, String)> {
    let no = |m: &str| (Health::Stopped, m.to_owned());
    let (Some(active), Some(snap)) = (&inner.active, inner.active_snapshot()) else {
        return Err(no("no workspace is active"));
    };
    let Some(spec) = server
        .spec
        .as_ref()
        .filter(|_| server.state == ServerState::Effective)
    else {
        return Err(no("the definition is disabled or invalid"));
    };
    if snap.broken {
        return Err(no(
            "a configuration file is unreadable or invalid; see the diagnostics",
        ));
    }
    if !snap.trusted {
        return Err(no("the workspace is not trusted"));
    }
    if trust.status(&trust_key(snap, &active.workspace, server), &server.digest) != Trust::Trusted {
        return Err(no("the owner has not trusted this definition"));
    }
    if lock_blocks(snap, server) {
        return Err((
            Health::Failed,
            "the definition does not match the lockfile".into(),
        ));
    }
    let held = match auth_ref(&spec.auth) {
        None => None,
        Some(_) => Some(credential(inner, &active.window, server).ok_or_else(|| {
            (
                Health::AuthRequired,
                "no credential is stored for this server".to_owned(),
            )
        })?),
    };
    let secret = held.map(|c| c.secret.clone());
    let (_, target) = destination(server);
    let (transport, cwd) = match &spec.transport {
        Transport::Stdio {
            command,
            args,
            env,
            cwd,
        } => {
            let root = root_path(&snap.roots, server.root.unwrap_or(0))
                .ok_or_else(|| no("the server needs a local workspace folder"))?;
            let dir = working_directory(root, cwd.as_deref()).map_err(|m| (Health::Failed, m))?;
            let mut env: Vec<(String, Secretish)> = env
                .iter()
                .map(|(k, v)| (k.clone(), Secretish::new(v.clone())))
                .collect();
            if let (Auth::Env { variable, .. }, Some(s)) = (&spec.auth, &secret) {
                env.retain(|(k, _)| k != variable);
                env.push((variable.clone(), Secretish::new(s.clone())));
            }
            (
                TransportSpec::Stdio {
                    command: command.clone(),
                    args: args.clone(),
                    env,
                    cwd: dir.clone(),
                },
                Some(dir),
            )
        }
        Transport::StreamableHttp { url } => {
            let headers = match (&spec.auth, &secret) {
                (Auth::Bearer { .. } | Auth::Oauth { .. }, Some(s)) => vec![(
                    "Authorization".to_owned(),
                    Secretish::new(format!("Bearer {s}")),
                )],
                (Auth::Header { name, .. }, Some(s)) => {
                    vec![(name.clone(), Secretish::new(s.clone()))]
                }
                _ => Vec::new(),
            };
            let loopback = url::Url::parse(url).is_ok_and(|u| match u.host() {
                Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
                Some(url::Host::Ipv4(a)) => a.is_loopback(),
                Some(url::Host::Ipv6(a)) => a.is_loopback(),
                None => false,
            });
            (
                TransportSpec::Http {
                    url: url.clone(),
                    headers,
                    allow_loopback_http: loopback,
                    allow_private_network: false,
                },
                None,
            )
        }
    };
    Ok(Launch {
        spec: transport,
        identity: Identity {
            definition: server.digest.clone(),
            credential: held.map_or(0, |c| c.id),
            cwd,
        },
        destination: target,
        secret,
        timeout_ms: spec
            .timeout_ms
            .unwrap_or(60_000)
            .min(codemcp_capability_config::MAX_TIMEOUT_MS),
    })
}

fn tool_digest(t: &ToolDesc) -> String {
    let value = json!({
        "name": t.name,
        "description": t.description,
        "inputSchema": t.input_schema,
        "outputSchema": t.output_schema,
    });
    sha256_digest(canonical_json(&value).as_bytes())
}

fn lock_blocks_tool(snap: &WindowSnapshot, server: &ResolvedServer, tool: &ToolDesc) -> bool {
    let mut digest = None;
    snap.locks
        .iter()
        .filter(|(root, _)| root.is_none() || *root == server.root)
        .filter_map(|(_, lock)| lock.as_ref())
        .filter(|lock| {
            lock.entries
                .get(&Lockfile::server_key(&server.id))
                .is_some_and(|e| e.source == server.source.scope && e.tools.is_some())
        })
        .any(|lock| {
            let digest = digest.get_or_insert_with(|| tool_digest(tool));
            lock.verify_tool(&server.id, &tool.name, digest) == LockStatus::Mismatch
        })
}

impl Capabilities {
    pub(crate) fn open(trust_store: PathBuf) -> Self {
        Self {
            inner: Mutex::new(Inner::default()),
            trust: TrustStore::open(trust_store),
            registry: OnceLock::new(),
        }
    }

    /// Installs the registry tools are published into (once, at startup).
    pub(crate) fn set_registry(&self, registry: RegistryHandle) {
        let _ = self.registry.set(registry);
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The binding of a dynamic tool as it was validated.
    pub(crate) fn route(&self, tool: &ToolDef) -> Result<Arc<Route>, ProtocolError> {
        let inner = self.lock();
        let route = inner.routes.get(&*tool.name).ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                "no route is available for this tool; list the tools again",
            )
        })?;
        if !route.matches(tool) {
            return Err(ProtocolError::new(
                ErrorCode::Conflict,
                "the tool changed; list the tools again",
            ));
        }
        Ok(Arc::clone(route))
    }

    /// Refuses a call whose binding is no longer the published one (checked again after an approval).
    pub(crate) fn ensure_current(&self, name: &str, held: &Route) -> Result<(), ProtocolError> {
        let inner = self.lock();
        if inner
            .routes
            .get(name)
            .is_some_and(|r| r.identity() == held.identity())
        {
            return Ok(());
        }
        Err(ProtocolError::new(
            ErrorCode::Conflict,
            "the tool, its server or its trust changed after this call was requested; nothing ran",
        ))
    }

    /// The window holds the lease, or the request is refused.
    fn require_holder(inner: &Inner, window: &str) -> Result<Active, ProtocolError> {
        inner
            .active
            .clone()
            .filter(|a| a.window == window)
            .ok_or_else(|| {
                ProtocolError::new(
                    ErrorCode::NotActive,
                    "only the window that holds the active workspace can do this",
                )
            })
    }

    /// Reads the lease (inside the state lock, so that updates cannot be applied out of order).
    fn refresh_active(hub: &Hub, inner: &mut Inner) -> bool {
        let active =
            hub.lease()
                .ok()
                .and_then(|l| match (l.state, l.window_id, l.workspace_identity) {
                    (LeaseState::Active, Some(window), Some(workspace)) => Some(Active {
                        window,
                        workspace,
                        generation: u64::try_from(l.generation).ok()?,
                    }),
                    _ => None,
                });
        if active == inner.active {
            return false;
        }
        // Connections belong to one activation.
        inner.servers.clear();
        inner.active = active;
        true
    }

    /// Closes every connection that is no longer what the current state would open, and publishes what is left.
    /// Returns whether anything changed.
    fn reconcile(&self, inner: &mut Inner) -> bool {
        let stale: Vec<String> = inner
            .servers
            .iter()
            .filter(|(alias, s)| {
                let current = inner
                    .active_snapshot()
                    .and_then(|snap| find(&snap.resolution, alias))
                    .and_then(|server| launch(inner, &self.trust, server).ok());
                current.is_none_or(|l| l.identity != s.identity)
            })
            .map(|(alias, _)| alias.clone())
            .collect();
        for alias in &stale {
            inner.servers.remove(alias);
        }
        let published = self.republish(inner);
        published || !stale.is_empty()
    }

    /// Publishes the eligible tools of the connected servers, replacing every dynamic tool. Returns whether the
    /// published bindings changed.
    fn republish(&self, inner: &mut Inner) -> bool {
        let Some(registry) = self.registry.get() else {
            return false;
        };
        let mut defs = Vec::new();
        let mut routes: HashMap<String, Arc<Route>> = HashMap::new();
        let mut owners: HashMap<String, String> = HashMap::new();
        if let (Some(active), Some(snap)) = (&inner.active, inner.active_snapshot())
            && !snap.broken
        {
            let profile = inner.profiles.get(&active.window).map(String::as_str);
            let mut taken = HashSet::new();
            for (alias, s) in &inner.servers {
                let (Some(conn), Some(server)) = (&s.conn, find(&snap.resolution, alias)) else {
                    continue;
                };
                let Some(spec) = &server.spec else { continue };
                if !matches!(s.health, Health::Ready | Health::Degraded) {
                    continue;
                }
                let mut tools: Vec<&ToolDesc> = s.tools.iter().collect();
                tools.sort_by(|a, b| a.name.cmp(&b.name));
                for tool in tools {
                    let filter = &spec.tools;
                    if filter.exclude.contains(&tool.name)
                        || (!filter.include.is_empty() && !filter.include.contains(&tool.name))
                        || lock_blocks_tool(snap, server, tool)
                    {
                        continue;
                    }
                    // The name is claimed before the profile filters, so that a profile never renames a tool.
                    let name = exposed_tool_name(alias, &tool.name, &|n| taken.contains(n));
                    if !taken.insert(name.clone())
                        || !snap.resolution.allows(profile, Selectable::Tool, &name)
                    {
                        continue;
                    }
                    let about = tool.description.as_deref().unwrap_or("");
                    defs.push(ToolDef {
                        name: name.clone().into(),
                        title: clip(tool.title.as_deref().unwrap_or(&tool.name), 128).into(),
                        description: format!(
                            "[MCP server `{alias}`; description supplied by that server] {}",
                            clip(about, MAX_DESCRIPTION)
                        )
                        .into(),
                        input_schema: tool.input_schema.clone(),
                        category: category(server, &tool.name),
                    });
                    owners.insert(name.clone(), alias.clone());
                    routes.insert(
                        name.clone(),
                        Arc::new(Route::Upstream(route::Upstream {
                            alias: alias.clone(),
                            original: tool.name.clone(),
                            definition_digest: server.digest.clone(),
                            schema_digest: route::schema_digest(&tool.input_schema),
                            destination: s.destination.clone(),
                            scope: match server.source.scope {
                                Scope::Global => "global",
                                Scope::Project => "project",
                                Scope::ProjectLocal => "project-local",
                                _ => "session",
                            },
                            generation: s.generation,
                            credential: s.identity.credential,
                            workspace: active.workspace.clone(),
                            lease_generation: active.generation,
                            timeout_ms: s.timeout_ms,
                            conn: Arc::clone(conn),
                            slots: Arc::clone(&s.slots),
                            secret: s.secret.clone(),
                        })),
                    );
                }
            }
        }
        let same = routes.len() == inner.routes.len()
            && routes.iter().all(|(name, r)| {
                inner
                    .routes
                    .get(name)
                    .is_some_and(|old| old.identity() == r.identity())
            });
        // Published every time: a changed title, description or category does not change a binding.
        let publication = registry.publish(defs);
        inner.rejected.clear();
        for (name, _) in &publication.rejected {
            routes.remove(name);
            if let Some(alias) = owners.get(name) {
                *inner.rejected.entry(alias.clone()).or_default() += 1;
            }
        }
        inner.routes = routes;
        !same
    }

    /// Tells every window that the snapshot it holds is old.
    fn announce(&self, hub: &Hub, inner: MutexGuard<'_, Inner>) {
        let mut inner = inner;
        inner.revision += 1;
        let revision = self.revision(&inner);
        drop(inner);
        hub.broadcast_event("capabilities.changed", &json!({"revision": revision}));
    }

    fn revision(&self, inner: &Inner) -> String {
        inner.revision.to_string()
    }

    /// The lease may have moved: everything of the previous activation is closed and removed.
    pub(crate) fn lease_moved(&self, hub: &Hub) {
        let mut inner = self.lock();
        if Self::refresh_active(hub, &mut inner) {
            self.reconcile(&mut inner);
            self.announce(hub, inner);
        }
    }

    /// The window is gone, with everything it sent.
    pub(crate) fn forget_window(&self, hub: &Hub, window: &str) {
        let mut inner = self.lock();
        let known = inner.windows.remove(window).is_some();
        inner.credentials.retain(|(w, _), _| w != window);
        inner.profiles.remove(window);
        if Self::refresh_active(hub, &mut inner) || known {
            self.reconcile(&mut inner);
            self.announce(hub, inner);
        }
    }

    /// Closes every connection (shutdown).
    pub(crate) async fn shutdown(&self) {
        let connections: Vec<Arc<Connection>> = {
            let mut inner = self.lock();
            inner.routes.clear();
            let taken = std::mem::take(&mut inner.servers);
            taken
                .into_values()
                .filter_map(|mut s| s.conn.take())
                .collect()
        };
        for c in connections {
            c.close().await;
        }
    }

    /// Opens the connection of `alias` for the window that holds the workspace.
    async fn connect(
        &self,
        hub: &Arc<Hub>,
        window: &str,
        alias: &str,
    ) -> Result<(), ProtocolError> {
        let (spec, generation, limits) = {
            let mut inner = self.lock();
            Self::require_holder(&inner, window)?;
            let server = inner
                .active_snapshot()
                .and_then(|s| find(&s.resolution, alias))
                .ok_or_else(|| invalid("unknown server"))?;
            let launch = match launch(&inner, &self.trust, server) {
                Ok(l) => l,
                // Shown as the server's state rather than as a failed request.
                Err((Health::AuthRequired, _)) => return Ok(()),
                Err((_, reason)) => return Err(invalid(reason)),
            };
            if inner.servers.get(alias).is_some_and(|s| {
                s.identity == launch.identity
                    && matches!(s.health, Health::Ready | Health::Connecting)
            }) {
                return Ok(());
            }
            inner.servers.remove(alias);
            if inner.servers.values().filter(|s| s.conn.is_some()).count() >= MAX_CONNECTED {
                return Err(ProtocolError::new(
                    ErrorCode::RateLimited,
                    "too many servers are connected; disconnect one first",
                ));
            }
            let generation = inner.next();
            let limits = Limits {
                call_timeout: Duration::from_millis(launch.timeout_ms),
                max_concurrent_calls: MAX_CALLS_PER_SERVER,
                ..Limits::default()
            };
            inner.servers.insert(
                alias.to_owned(),
                Server {
                    generation,
                    health: Health::Connecting,
                    reason: None,
                    checked_ms: now_ms(),
                    identity: launch.identity,
                    destination: launch.destination,
                    secret: launch.secret,
                    timeout_ms: launch.timeout_ms,
                    conn: None,
                    watcher: None,
                    tools: Vec::new(),
                    resources: 0,
                    prompts: 0,
                    slots: Arc::new(Semaphore::new(MAX_CALLS_PER_SERVER)),
                },
            );
            self.republish(&mut inner);
            self.announce(hub, inner);
            (launch.spec, generation, limits)
        };
        let outcome = match Connection::connect(spec, limits).await {
            Ok(conn) => {
                let conn = Arc::new(conn);
                // Subscribed before listing, so that a change announced meanwhile is not missed.
                let changes = conn.changes();
                match conn.list_tools().await {
                    Ok(tools) => {
                        let resources = conn.list_resources().await.map_or(0, |r| r.len());
                        let prompts = conn.list_prompts().await.map_or(0, |r| r.len());
                        Ok((conn, changes, tools, resources, prompts))
                    }
                    Err(e) => {
                        conn.close().await;
                        Err(e)
                    }
                }
            }
            Err(e) => Err(e),
        };
        if let Some(superseded) = self.opened(hub, alias, generation, outcome) {
            superseded.close().await;
        }
        Ok(())
    }

    /// Records how opening a connection ended. Returns the connection when nothing wants it any more (revoked,
    /// redefined or superseded while it was being opened).
    fn opened(
        &self,
        hub: &Arc<Hub>,
        alias: &str,
        generation: u64,
        outcome: Opened,
    ) -> Option<Arc<Connection>> {
        let mut inner = self.lock();
        let Some(s) = inner
            .servers
            .get_mut(alias)
            .filter(|s| s.generation == generation)
        else {
            return outcome.ok().map(|o| o.0);
        };
        s.checked_ms = now_ms();
        match outcome {
            Ok((conn, changes, tools, resources, prompts)) => {
                s.watcher = Some(watch_changes(
                    Arc::downgrade(hub),
                    Arc::clone(&conn),
                    changes,
                    alias,
                    generation,
                ));
                s.health = Health::Ready;
                s.conn = Some(conn);
                s.tools = tools;
                s.resources = resources;
                s.prompts = prompts;
            }
            Err(e) => {
                s.health = match e {
                    UpstreamError::AuthRequired { .. } => Health::AuthRequired,
                    UpstreamError::IncompatibleProtocol { .. } => Health::Incompatible,
                    _ => Health::Failed,
                };
                s.reason = Some(clip(&e.to_string(), 300));
            }
        }
        self.republish(&mut inner);
        self.announce(hub, inner);
        None
    }

    /// Applies what a watched connection reports: a changed tool list, or the end of the connection.
    async fn changed(&self, hub: &Hub, alias: &str, generation: u64, conn: &Connection) -> bool {
        let listed = if conn.is_alive() {
            Some(conn.list_tools().await)
        } else {
            None
        };
        let mut inner = self.lock();
        let Some(s) = inner
            .servers
            .get_mut(alias)
            .filter(|s| s.generation == generation)
        else {
            return false;
        };
        s.checked_ms = now_ms();
        let alive = match listed {
            Some(Ok(tools)) => {
                (s.health, s.reason, s.tools) = (Health::Ready, None, tools);
                true
            }
            Some(Err(e)) if conn.is_alive() => {
                s.health = Health::Degraded;
                s.reason = Some(clip(&e.to_string(), 300));
                true
            }
            _ => {
                s.health = Health::Failed;
                s.reason = Some("the server stopped or the connection was lost".into());
                // Never restarted by itself: the owner connects it again.
                s.conn = None;
                s.tools = Vec::new();
                false
            }
        };
        self.republish(&mut inner);
        self.announce(hub, inner);
        alive
    }
}

fn watch_changes(
    hub: Weak<Hub>,
    conn: Arc<Connection>,
    mut changes: watch::Receiver<u64>,
    alias: &str,
    generation: u64,
) -> tokio::task::AbortHandle {
    let alias = alias.to_owned();
    tokio::spawn(async move {
        while changes.changed().await.is_ok() {
            let Some(hub) = hub.upgrade() else { break };
            if !hub
                .capabilities
                .changed(&hub, &alias, generation, &conn)
                .await
            {
                break;
            }
        }
        conn.close().await;
    })
    .abort_handle()
}

/// Whether a problem or diagnostic path names a file that decides which servers and tools exist.
fn decides_upstream(path: &str) -> bool {
    let name = Path::new(path).file_name().and_then(|n| n.to_str());
    matches!(name, Some("mcp.json" | "capabilities.json"))
}

fn window_snapshot(p: SyncPayload) -> WindowSnapshot {
    let roots = p
        .roots
        .iter()
        .map(|r| r.index.saturating_add(1))
        .max()
        .unwrap_or(0)
        .min(64);
    let resolution = codemcp_capability_config::resolve(&p.files, roots);
    let locks = p
        .files
        .iter()
        .filter(|f| {
            Path::new(&f.path).file_name().and_then(|n| n.to_str())
                == Some("capabilities.lock.json")
        })
        .map(|f| (f.root, Lockfile::parse(&f.content).ok()))
        .chain(
            p.problems
                .iter()
                .filter(|p| p.path.ends_with("capabilities.lock.json"))
                .map(|_| (None, None)),
        )
        .collect();
    let broken = p.problems.iter().any(|p| decides_upstream(&p.path))
        || resolution
            .diagnostics
            .iter()
            .any(|d| d.severity == Severity::Error && d.path.ends_with("capabilities.json"));
    WindowSnapshot {
        seq: p.seq,
        trusted: p.trusted,
        roots: p.roots,
        resolution,
        locks,
        problems: p.problems,
        broken,
    }
}
