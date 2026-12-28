//! Capabilities defined by files (MCP servers for now): the gateway keeps what each window sent, projects the
//! definitions of the lease holder's window (and the global ones it carries), connects the servers the owner trusts and
//! publishes their tools into the one registry. Nothing outlives the lease it was published under.
//!
//! Lock order: the state lock is taken before the hub's lock, never the other way around.

mod connect;
mod context;
mod custom;
mod filter;
mod ipc;
mod items;
mod oauth;
mod route;
mod selection;
mod trust;
mod workflow;

pub(crate) use context::AGENT_BOUND;
pub(crate) use custom::{Link, run};
pub(crate) use filter::admit as admit_read;
pub(crate) use route::{Failure, Route};

use crate::hub::Hub;
use codemcp_capability_config::{
    Auth, LockStatus, Lockfile, Resolution, ResolvedServer, Scope, ServerState, SourceFile,
    ToolCategory, Transport, Unread, canonical_json, exposed_tool_name, sha256_digest,
};
use codemcp_mcp::{RegistryHandle, ToolDef};
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use codemcp_upstream::oauth::{OAuthConfig, Tokens};
use codemcp_upstream::{Secretish, ToolDesc, TransportSpec};
use connect::Server;
use selection::Selections;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use trust::{Trust, TrustStore};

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
    /// The file or directory that exists and was not read.
    #[serde(default)]
    source: Option<Unread>,
}

#[derive(Deserialize)]
struct SyncPayload {
    seq: u64,
    trusted: bool,
    /// The editor's `codemcp.capabilities.enabled`.
    #[serde(default = "yes")]
    enabled: bool,
    #[serde(default)]
    roots: Vec<Root>,
    #[serde(default)]
    files: Vec<SourceFile>,
    #[serde(default)]
    problems: Vec<Problem>,
}

fn yes() -> bool {
    true
}

/// What a window's session switched off, by server id: the tool entries the server offered when it was, by name.
type Overlay = BTreeMap<String, Vec<(String, Value)>>;

/// Most inbound callers remembered for the profile picker.
const MAX_PRINCIPALS: usize = 32;

/// What one window last sent.
struct WindowSnapshot {
    /// The window's workspace identity.
    workspace: String,
    seq: u64,
    trusted: bool,
    /// Off: nothing of the capability files is offered and no profile narrows anything.
    enabled: bool,
    /// The sources as sent, to resolve again when the session overlay changes.
    files: Vec<SourceFile>,
    /// What identifies each folder index, whatever the order of the folders (alias suffixes).
    folders: Vec<String>,
    roots: Vec<Root>,
    resolution: Resolution,
    /// Where the workspace's stdio servers run, looked up when the sources arrived: never while the state is locked.
    directories: Directories,
    /// Lockfiles by root (`None` for global); `None` as a value is a file that could not be read.
    locks: Vec<(Option<u32>, Option<Lockfile>)>,
    problems: Vec<Problem>,
    /// A settings or server file is unreadable or invalid: nothing upstream may be offered.
    broken: bool,
    /// A settings file is, so the default profiles are unknown.
    settings_broken: bool,
}

/// The folder index and `cwd` of a project's stdio server.
type Place = (u32, Option<String>);

/// The canonical directory of each place, or why nothing can run there.
type Directories = BTreeMap<Place, Result<PathBuf, String>>;

/// The lease the runtime serves.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Active {
    window: String,
    workspace: String,
    generation: u64,
}

struct Credential {
    origin: String,
    kind: String,
    secret: String,
    /// Changes whenever the value does.
    id: u64,
}

/// What a connection was opened for; any difference closes it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Identity {
    definition: String,
    credential: u64,
    cwd: Option<PathBuf>,
}

/// The directory a stdio server starts in, made ready by the task that starts it.
#[derive(Clone)]
enum Directory {
    /// A global server's own, created when it is missing.
    Own(PathBuf),
    /// One inside a workspace folder. It must still be the directory it was when the server was looked at.
    Project {
        folder: String,
        cwd: Option<String>,
        expected: PathBuf,
    },
}

impl Directory {
    /// Uses the file system, which may take long: neither under the state lock nor on an async thread.
    fn prepare(&self) -> Result<(), String> {
        match self {
            Directory::Own(dir) => std::fs::create_dir_all(dir)
                .map_err(|_| "the server's directory could not be created".to_owned()),
            Directory::Project {
                folder,
                cwd,
                expected,
            } => {
                let now =
                    canonical_folder(folder).and_then(|f| working_directory(&f, cwd.as_deref()))?;
                if now == *expected {
                    Ok(())
                } else {
                    Err("the working directory changed; connect the server again".into())
                }
            }
        }
    }
}

/// Everything needed to open a connection.
struct Launch {
    spec: TransportSpec,
    /// Of a stdio server.
    directory: Option<Directory>,
    /// Stored tokens of an OAuth server and how they are renewed.
    oauth: Option<(Tokens, OAuthConfig)>,
    identity: Identity,
    destination: String,
    /// Values never to be passed back to a caller.
    secrets: Arc<[String]>,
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

#[derive(Default)]
struct Inner {
    windows: HashMap<String, WindowSnapshot>,
    /// (window, server alias, credential reference).
    credentials: HashMap<(String, String, String), Credential>,
    /// Profiles chosen per workspace, kept across restarts.
    profiles: Selections,
    /// The session overlay of each window.
    session: HashMap<String, Overlay>,
    /// Inbound callers seen recently, oldest first.
    principals: Vec<String>,
    active: Option<Active>,
    /// By server alias.
    servers: BTreeMap<String, Server>,
    /// By exposed tool name, and by the synthetic name of a prompt or resource.
    routes: HashMap<String, Arc<Route>>,
    /// Published prompts, resources and templates, by synthetic name.
    items: BTreeMap<String, items::Item>,
    /// (workspace, alias) the owner disconnected: not connected again by itself.
    held_back: HashSet<(String, String)>,
    /// Last `WWW-Authenticate` challenge of a server, by (alias, definition digest).
    challenges: HashMap<(String, String), String>,
    /// Authorizations waiting for the browser, by `state`.
    authorizations: HashMap<String, oauth::Authorization>,
    /// Tool names the registry refused, by server alias.
    rejected: HashMap<String, usize>,
    /// Why a `custom__` or `workflow__` definition of the active window is not offered.
    unoffered: Vec<Value>,
    /// Source of connection generations and credential ids.
    seq: u64,
    revision: u64,
    /// Where global stdio servers run: a directory of their own each, never a workspace folder.
    neutral: PathBuf,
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
    hub: OnceLock<Weak<Hub>>,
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

/// A short name of the folder at `index` that follows the folder, not its position. A folder with no
/// local path holds no definition files, so its index is enough.
fn folder_tag(roots: &[Root], index: u32) -> String {
    let Some(path) = root_path(roots, index) else {
        return index.to_string();
    };
    let mut key = path.trim_end_matches(['/', '\\']).to_owned();
    if key.as_bytes().get(1) == Some(&b':') {
        key.make_ascii_lowercase();
    }
    // `sha256:` and then the hex digits.
    codemcp_capability_config::sha256_digest(key.as_bytes())[7..13].to_owned()
}

fn root_path(roots: &[Root], index: u32) -> Option<&str> {
    roots.iter().find(|r| r.index == index)?.path.as_deref()
}

fn trust_key(snap: &WindowSnapshot, workspace: &str, server: &ResolvedServer) -> trust::Key {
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

fn canonical_folder(path: &str) -> Result<PathBuf, String> {
    std::fs::canonicalize(path).map_err(|_| "the workspace folder is not readable".to_owned())
}

/// The canonical directory `cwd` of a stdio server, which may not leave the canonical `folder`.
fn working_directory(folder: &Path, cwd: Option<&str>) -> Result<PathBuf, String> {
    let dir = std::fs::canonicalize(folder.join(cwd.unwrap_or(".")))
        .map_err(|_| "the working directory does not exist")?;
    if !dir.starts_with(folder) {
        return Err("the working directory is outside the workspace folder".into());
    }
    // Some programs (cmd.exe among them) cannot start in a verbatim `\\?\C:\` path.
    let text = dir.to_string_lossy();
    Ok(match text.strip_prefix(r"\\?\") {
        Some(plain) if !plain.starts_with("UNC\\") => PathBuf::from(plain),
        _ => dir,
    })
}

/// Where a project's stdio server runs; `None` for every other server.
fn place(server: &ResolvedServer) -> Option<Place> {
    if matches!(server.source.scope, Scope::Global | Scope::Builtin) {
        return None;
    }
    match &server.spec.as_ref()?.transport {
        Transport::Stdio { cwd, .. } => Some((server.root.unwrap_or(0), cwd.clone())),
        Transport::StreamableHttp { .. } => None,
    }
}

/// Looks up the directories of every project server that may run. A session overlay only switches servers off, so these
/// are enough with and without it.
fn directories(roots: &[Root], resolution: &Resolution) -> Directories {
    let mut folders: HashMap<u32, Result<PathBuf, String>> = HashMap::new();
    let mut found = Directories::new();
    for server in &resolution.servers {
        let Some(at) = place(server).filter(|_| server.state == ServerState::Effective) else {
            continue;
        };
        let Some(path) = root_path(roots, at.0) else {
            continue;
        };
        if let Entry::Vacant(slot) = found.entry(at) {
            let folder = folders
                .entry(slot.key().0)
                .or_insert_with(|| canonical_folder(path));
            let dir = match folder {
                Ok(folder) => working_directory(folder, slot.key().1.as_deref()),
                Err(e) => Err(e.clone()),
            };
            slot.insert(dir);
        }
    }
    found
}

/// Whether a name or URI from a server or a definition shows as what it is: no control, hidden, line breaking or
/// bidirectional formatting characters.
fn printable(s: &str) -> bool {
    !s.chars().any(|c| {
        c.is_control()
            || matches!(c, '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
    })
}

/// Why a global stdio definition cannot be launched: it has no folder a relative path could be relative to.
fn global_problem(server: &ResolvedServer) -> Option<&'static str> {
    if !matches!(server.source.scope, Scope::Global | Scope::Builtin) {
        return None;
    }
    match &server.spec.as_ref()?.transport {
        Transport::Stdio { cwd: Some(_), .. } => {
            Some("a global server cannot set a relative `cwd`")
        }
        Transport::Stdio { command, .. }
            if command.contains(['/', '\\', ':']) && !Path::new(command).is_absolute() =>
        {
            Some("a global server needs a bare command name or an absolute path")
        }
        _ => None,
    }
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
    let held = inner.credentials.get(&(
        window.to_owned(),
        server.alias.clone(),
        reference.to_owned(),
    ))?;
    (held.kind == kind && Some(&held.origin) == origin_of(server).as_ref()).then_some(held)
}

/// Whether `server` may be launched now, and how. Runs under the state lock, so it never touches the file system.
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
    let mut oauth_tokens = None;
    let secrets: Vec<String> = match (&spec.auth, &secret) {
        (Auth::Oauth { .. }, Some(s)) => oauth::secrets_of(s),
        (_, s) => s.iter().cloned().collect(),
    };
    let (transport, directory) = match &spec.transport {
        Transport::Stdio {
            command,
            args,
            env,
            cwd,
        } => {
            let (dir, directory) = if let Some(at) = place(server) {
                let folder = root_path(&snap.roots, at.0)
                    .ok_or_else(|| no("the server needs a local workspace folder"))?;
                let dir = snap
                    .directories
                    .get(&at)
                    .ok_or_else(|| no("the working directory was not looked up yet"))?
                    .clone()
                    .map_err(|m| (Health::Failed, m))?;
                let directory = Directory::Project {
                    folder: folder.to_owned(),
                    cwd: cwd.clone(),
                    expected: dir.clone(),
                };
                (dir, directory)
            } else {
                if let Some(problem) = global_problem(server) {
                    return Err((Health::Failed, problem.to_owned()));
                }
                let dir = inner.neutral.join(&server.alias);
                (dir.clone(), Directory::Own(dir))
            };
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
                    cwd: dir,
                },
                Some(directory),
            )
        }
        Transport::StreamableHttp { url } => {
            if let (
                Auth::Oauth {
                    client_id, scopes, ..
                },
                Some(s),
            ) = (&spec.auth, &secret)
            {
                let tokens = oauth::parse_tokens(s, url).ok_or_else(|| {
                    (
                        Health::AuthRequired,
                        "the stored authorization is not usable; authorize again".to_owned(),
                    )
                })?;
                let config = oauth::config(url, client_id.clone(), scopes.clone(), None);
                oauth_tokens = Some((tokens, config));
            }
            let headers = match (&spec.auth, &secret) {
                (Auth::Bearer { .. }, Some(s)) => vec![(
                    "Authorization".to_owned(),
                    Secretish::new(format!("Bearer {s}")),
                )],
                (Auth::Header { name, .. }, Some(s)) => {
                    vec![(name.clone(), Secretish::new(s.clone()))]
                }
                _ => Vec::new(),
            };
            (
                TransportSpec::Http {
                    url: url.clone(),
                    headers,
                    allow_loopback_http: loopback(url),
                    allow_private_network: false,
                },
                None,
            )
        }
    };
    let cwd = match &transport {
        TransportSpec::Stdio { cwd, .. } => Some(cwd.clone()),
        TransportSpec::Http { .. } => None,
    };
    Ok(Launch {
        spec: transport,
        directory,
        oauth: oauth_tokens,
        identity: Identity {
            definition: server.digest.clone(),
            credential: held.map_or(0, |c| c.id),
            cwd,
        },
        destination: target,
        secrets: secrets.into(),
        timeout_ms: spec
            .timeout_ms
            .unwrap_or(60_000)
            .min(codemcp_capability_config::MAX_TIMEOUT_MS),
    })
}

fn loopback(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| match u.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(a)) => a.is_loopback(),
        Some(url::Host::Ipv6(a)) => a.is_loopback(),
        None => false,
    })
}

fn scope_label(scope: Scope) -> &'static str {
    match scope {
        Scope::Global => "global",
        Scope::Project => "project",
        Scope::ProjectLocal => "project-local",
        _ => "session",
    }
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
    pub(crate) fn open(state_dir: &Path) -> Self {
        Self {
            inner: Mutex::new(Inner {
                neutral: state_dir.join("capability-servers"),
                profiles: Selections::open(state_dir.join("capability-profiles.json")),
                ..Inner::default()
            }),
            trust: TrustStore::open(state_dir.join("capability-trust.json")),
            registry: OnceLock::new(),
            hub: OnceLock::new(),
        }
    }

    /// Installs the registry tools are published into and the hub connections report to (once, at startup).
    pub(crate) fn install(&self, hub: &Arc<Hub>, registry: RegistryHandle) {
        let _ = self.registry.set(registry);
        let _ = self.hub.set(Arc::downgrade(hub));
    }

    /// Whether the lease holder's workspace defines the server `alias`.
    pub(crate) fn knows(&self, alias: &str) -> bool {
        self.lock()
            .active_snapshot()
            .is_some_and(|s| find(&s.resolution, alias).is_some())
    }

    /// The server a published name leads to.
    pub(crate) fn alias_of(&self, name: &str) -> Option<String> {
        self.lock()
            .routes
            .get(name)
            .and_then(|r| r.alias().map(str::to_owned))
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

    /// Reads the lease (inside the state lock, so that updates cannot be applied out of order). A handoff that waits
    /// keeps the activation: its connections carry the calls the handoff waits for. New calls are refused where they
    /// are bound to the lease, not here.
    fn refresh_active(hub: &Hub, inner: &mut Inner) -> bool {
        let active = hub
            .running_lease()
            .and_then(|l| match (l.window_id, l.workspace_identity) {
                (Some(window), Some(workspace)) => Some(Active {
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
        let started = self.autoconnect(inner);
        let published = self.republish(inner);
        published || started || !stale.is_empty()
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
        let mut unprintable: HashMap<String, usize> = HashMap::new();
        let mut unoffered = Vec::new();
        if let (Some(active), Some(snap)) = (&inner.active, inner.active_snapshot())
            && !snap.broken
        {
            let mut taken = HashSet::new();
            for (alias, s) in &inner.servers {
                let (Some(conn), Some(server)) = (&s.conn, find(&snap.resolution, alias)) else {
                    continue;
                };
                let Some(spec) = &server.spec else { continue };
                if !matches!(s.health, Health::Ready | Health::Degraded) {
                    continue;
                }
                let mut tools: Vec<&ToolDesc> = s.listing.tools.iter().collect();
                tools.sort_by(|a, b| a.name.cmp(&b.name));
                for tool in tools {
                    if !printable(&tool.name) {
                        *unprintable.entry(alias.clone()).or_default() += 1;
                        continue;
                    }
                    let filter = &spec.tools;
                    if filter.exclude.contains(&tool.name)
                        || (!filter.include.is_empty() && !filter.include.contains(&tool.name))
                        || lock_blocks_tool(snap, server, tool)
                    {
                        continue;
                    }
                    // Profiles filter what a caller is shown and may call, not what is published.
                    let name = exposed_tool_name(alias, &tool.name, &|n| taken.contains(n));
                    if !taken.insert(name.clone()) {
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
                            target: route::Target::Tool,
                            original: tool.name.clone(),
                            definition_digest: server.digest.clone(),
                            schema_digest: route::schema_digest(&tool.input_schema),
                            destination: s.destination.clone(),
                            transport: destination(server).0,
                            scope: scope_label(server.source.scope),
                            generation: s.generation,
                            credential: s.identity.credential,
                            workspace: active.workspace.clone(),
                            lease_generation: active.generation,
                            timeout_ms: s.timeout_ms,
                            conn: Arc::clone(conn),
                            session: s.session.clone(),
                            slots: Arc::clone(&s.slots),
                            secrets: Arc::clone(&s.secrets),
                        })),
                    );
                }
            }
            custom::publish(
                &self.trust,
                registry,
                snap,
                active,
                &mut defs,
                &mut routes,
                &mut unoffered,
            );
        }
        let items = items::publish(inner, &mut routes);
        let same = items.keys().eq(inner.items.keys())
            && routes.len() == inner.routes.len()
            && routes.iter().all(|(name, r)| {
                inner
                    .routes
                    .get(name)
                    .is_some_and(|old| old.identity() == r.identity())
            });
        // Published every time: a changed title, description or category does not change a binding.
        let publication = custom::register(registry, defs, &mut routes, &mut unoffered);
        inner.unoffered = unoffered;
        inner.rejected = unprintable;
        for (name, _) in &publication.rejected {
            routes.remove(name);
            if let Some(alias) = owners.get(name) {
                *inner.rejected.entry(alias.clone()).or_default() += 1;
            }
        }
        inner.routes = routes;
        inner.items = items;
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
        inner.credentials.retain(|(w, _, _), _| w != window);
        inner.session.remove(window);
        if Self::refresh_active(hub, &mut inner) || known {
            self.reconcile(&mut inner);
            self.announce(hub, inner);
        }
    }

    /// Closes every connection (shutdown).
    pub(crate) async fn shutdown(&self) {
        let connections: Vec<_> = {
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
}

/// Whether a problem or diagnostic path names a file that decides which servers and tools exist.
fn decides_upstream(path: &str) -> bool {
    let name = Path::new(path).file_name().and_then(|n| n.to_str());
    matches!(name, Some("mcp.json" | "capabilities.json"))
}

/// Whether a problem covers a whole configuration directory, so any file of it may be missing.
fn whole_directory(p: &Problem) -> bool {
    p.source
        .as_ref()
        .is_some_and(|s| matches!(&*s.path, "" | ".agents" | ".cm"))
}

/// The resolution of a window's sources with its session overlay on top (a `Session` scope file that only disables).
fn resolve(
    files: &mut Vec<SourceFile>,
    problems: &[Problem],
    folders: &[String],
    off: Option<&Overlay>,
) -> Resolution {
    let unread: Vec<Unread> = problems.iter().filter_map(|p| p.source.clone()).collect();
    let Some(off) = off.filter(|o| !o.is_empty()) else {
        return codemcp_capability_config::resolve_in(files, &unread, folders);
    };
    let disabled: Vec<&String> = off.keys().collect();
    files.push(SourceFile {
        scope: Scope::Session,
        root: None,
        path: "mcp.json".into(),
        content: json!({"schemaVersion": 1, "servers": {}, "disabledServers": disabled})
            .to_string(),
        digest: String::new(),
    });
    let resolution = codemcp_capability_config::resolve_in(files, &unread, folders);
    files.pop();
    resolution
}

fn window_snapshot(mut p: SyncPayload) -> WindowSnapshot {
    if !p.enabled {
        p.files.clear();
        p.problems.clear();
    }
    let roots = p
        .roots
        .iter()
        .map(|r| r.index.saturating_add(1))
        .max()
        .unwrap_or(0)
        .min(64);
    let folders: Vec<String> = (0..roots).map(|i| folder_tag(&p.roots, i)).collect();
    let resolution = resolve(&mut p.files, &p.problems, &folders, None);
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
    let settings_broken = p.problems.iter().any(|p| {
        whole_directory(p)
            || Path::new(&p.path).file_name().and_then(|n| n.to_str()) == Some("capabilities.json")
    }) || resolution.settings_broken;
    // Nothing of an untrusted workspace is launched.
    let directories = if p.trusted {
        directories(&p.roots, &resolution)
    } else {
        Directories::new()
    };
    let broken = settings_broken || p.problems.iter().any(|p| decides_upstream(&p.path));
    WindowSnapshot {
        workspace: String::new(),
        seq: p.seq,
        trusted: p.trusted,
        enabled: p.enabled,
        files: p.files,
        folders,
        roots: p.roots,
        directories,
        resolution,
        locks,
        problems: p.problems,
        broken,
        settings_broken,
    }
}
