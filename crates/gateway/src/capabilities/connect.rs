//! Opening, watching and ending upstream connections. A trusted, enabled server is connected by itself when the lease
//! or its definition appears; only discovery is retried (bounded, with jitter). Calls are never retried, and a server
//! that stopped or that the owner disconnected is not started again by itself.

use super::route::{Doubt, Upstream};
use super::{
    Capabilities, Directory, Health, Identity, Inner, Launch, canonical_folder, clip, find,
    invalid, launch, place, root_path, working_directory,
};
use crate::hub::{Hub, now_ms};
use codemcp_capability_config::ServerState;
use codemcp_protocol::{ErrorCode, ProtocolError};
use codemcp_upstream::oauth::{OAuthConfig, OAuthSession, Tokens};
use codemcp_upstream::{
    Connection, Limits, ListKind, PromptDesc, ResourceDesc, ResourceTemplateDesc, ToolDesc,
    TransportSpec, UpstreamError,
};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::{Semaphore, watch};
use tokio::task::AbortHandle;
use tokio::time::Instant;

/// Most servers connected (or connecting) at once.
const MAX_CONNECTED: usize = 32;
/// Most calls one server runs at once.
const MAX_CALLS_PER_SERVER: usize = 8;
/// Discovery attempts of an automatic connection.
const AUTO_ATTEMPTS: u32 = 4;
/// Delay before the first retry; it doubles each time and is jittered to between half and all of it.
const RETRY_BASE_MS: u64 = 500;
/// A server that keeps announcing changes is listed again at most this often; announcements in between are coalesced.
const RELIST_INTERVAL: Duration = Duration::from_secs(1);
/// Shortest wait before a tool list is listed again because its `ttlMs` ran out, whatever shorter one a server names.
const MIN_TTL_RELIST: Duration = Duration::from_secs(60);

/// How often a server that is reachable no more is listed again.
const FAILING_RELIST: Duration = Duration::from_secs(60);

/// Everything a server lists.
#[derive(Default, PartialEq)]
pub(super) struct Listing {
    pub(super) tools: Vec<ToolDesc>,
    pub(super) resources: Vec<ResourceDesc>,
    pub(super) templates: Vec<ResourceTemplateDesc>,
    pub(super) prompts: Vec<PromptDesc>,
}

type Opened = Result<(Arc<Connection>, watch::Receiver<u64>, Listing), UpstreamError>;

/// A server that is connected, being connected, or failed to.
pub(super) struct Server {
    pub(super) generation: u64,
    pub(super) health: Health,
    pub(super) reason: Option<String>,
    pub(super) checked_ms: u64,
    pub(super) identity: Identity,
    pub(super) destination: String,
    pub(super) secrets: Arc<[String]>,
    pub(super) timeout_ms: u64,
    pub(super) conn: Option<Arc<Connection>>,
    pub(super) session: Option<OAuthSession>,
    pub(super) listing: Listing,
    pub(super) slots: Arc<Semaphore>,
    /// Turns true once the first attempt ended.
    settled: watch::Receiver<bool>,
    /// The connecting task and the watchers of the connection and its tokens.
    tasks: Vec<AbortHandle>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.tasks.iter().for_each(AbortHandle::abort);
        if let Some(conn) = self.conn.take()
            && let Ok(rt) = tokio::runtime::Handle::try_current()
        {
            rt.spawn(async move { conn.close().await });
        }
    }
}

struct Attempt {
    spec: TransportSpec,
    directory: Option<Directory>,
    session: Option<OAuthSession>,
    limits: Limits,
}

/// Discovery has no effect, so it is repeated once when a stored token was refused and can be renewed.
async fn open(a: &Attempt) -> Opened {
    let opened = open_once(a).await;
    if let (
        Err(UpstreamError::AuthRequired {
            forbidden: false, ..
        }),
        Some(session),
    ) = (&opened, &a.session)
        && session.recovers().await
    {
        return open_once(a).await;
    }
    opened
}

async fn open_once(a: &Attempt) -> Opened {
    if let Some(directory) = a.directory.clone() {
        tokio::task::spawn_blocking(move || directory.prepare())
            .await
            .unwrap_or_else(|_| Err("the server's directory could not be checked".into()))
            .map_err(UpstreamError::Blocked)?;
    }
    let conn = match &a.session {
        Some(s) => {
            Connection::connect_with_tokens(a.spec.clone(), a.limits, Arc::new(s.clone())).await?
        }
        None => Connection::connect(a.spec.clone(), a.limits).await?,
    };
    let conn = Arc::new(conn);
    // Subscribed before listing, so that a change announced meanwhile is not missed.
    let changes = conn.changes();
    match list(&conn).await {
        Ok(listing) => Ok((conn, changes, listing)),
        Err(e) => {
            conn.close().await;
            Err(e)
        }
    }
}

/// Tools decide whether the server works; a listing of anything else that fails is empty.
async fn list(conn: &Connection) -> Result<Listing, UpstreamError> {
    Ok(Listing {
        tools: conn.list_tools().await?,
        resources: conn.list_resources().await.unwrap_or_default(),
        templates: conn.list_resource_templates().await.unwrap_or_default(),
        prompts: conn.list_prompts().await.unwrap_or_default(),
    })
}

/// Failures another attempt may not repeat: nothing was run by discovery.
fn transient(e: &UpstreamError) -> bool {
    matches!(
        e,
        UpstreamError::Unavailable(_)
            | UpstreamError::Timeout { .. }
            | UpstreamError::UnknownOutcome(_)
    )
}

fn backoff(attempt: u32) -> Duration {
    let full = RETRY_BASE_MS << attempt.min(8).saturating_sub(1);
    let jitter = u64::from(getrandom::u32().unwrap_or(0)) % (full / 2 + 1);
    Duration::from_millis(full / 2 + jitter)
}

enum Step {
    Done,
    Retry,
    /// Nothing wants the outcome any more.
    Gone(Option<Arc<Connection>>),
}

async fn drive(
    hub: Weak<Hub>,
    alias: String,
    generation: u64,
    attempt: Attempt,
    attempts: u32,
    settled: watch::Sender<bool>,
) {
    for n in 1..=attempts {
        let outcome = open(&attempt).await;
        let retry = n < attempts && outcome.as_ref().is_err_and(transient);
        let Some(hub) = hub.upgrade() else { return };
        let step = hub
            .capabilities
            .opened(&hub, &alias, generation, outcome, retry);
        settled.send_replace(true);
        match step {
            Step::Done => return,
            Step::Gone(conn) => {
                if let Some(c) = conn {
                    c.close().await;
                }
                return;
            }
            Step::Retry => {}
        }
        drop(hub);
        // Removing the server aborts this task.
        tokio::time::sleep(backoff(n)).await;
    }
}

/// What listing a watched connection again showed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Watched {
    /// The connection ended or is no longer the server's.
    Over,
    /// The server answered.
    Settled,
    /// It did not; it may again later.
    Failing,
}

/// When the tool list is stale by the server's own `ttlMs`. A zero or missing hint schedules nothing: such a list is
/// refreshed by an announced change or by the owner. The cache scope needs no handling, as a list is never shared
/// beyond the connection that made it.
fn stale_after(conn: &Connection) -> Option<Duration> {
    let ttl = conn.cache_hint(ListKind::Tools)?.ttl?;
    (!ttl.is_zero()).then(|| ttl.max(MIN_TTL_RELIST))
}

async fn watch_changes(
    hub: Weak<Hub>,
    conn: Arc<Connection>,
    mut changes: watch::Receiver<u64>,
    alias: String,
    generation: u64,
) {
    let mut next = Instant::now();
    let mut failing = false;
    loop {
        let stale = if failing {
            Some(FAILING_RELIST)
        } else {
            stale_after(&conn)
        };
        let expired = async {
            match stale {
                Some(ttl) => tokio::time::sleep(ttl).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            r = changes.changed() => if r.is_err() { break },
            () = expired => {}
        }
        tokio::time::sleep_until(next).await;
        changes.borrow_and_update();
        next = Instant::now() + RELIST_INTERVAL;
        let Some(hub) = hub.upgrade() else { break };
        match hub
            .capabilities
            .changed(&hub, &alias, generation, &conn)
            .await
        {
            Watched::Over => break,
            watched => failing = watched == Watched::Failing,
        }
    }
    conn.close().await;
}

async fn watch_tokens(
    hub: Weak<Hub>,
    mut updates: watch::Receiver<Tokens>,
    alias: String,
    generation: u64,
) {
    while updates.changed().await.is_ok() {
        let tokens = updates.borrow_and_update().clone();
        let Some(hub) = hub.upgrade() else { break };
        hub.capabilities.rotated(&hub, &alias, generation, &tokens);
    }
}

impl Capabilities {
    /// Records `alias` as connecting and starts doing it. `None` when no more servers can be connected.
    fn start(
        &self,
        inner: &mut Inner,
        alias: &str,
        launch: Launch,
        attempts: u32,
    ) -> Result<watch::Receiver<bool>, ProtocolError> {
        inner.servers.remove(alias);
        let busy = inner
            .servers
            .values()
            .filter(|s| {
                matches!(
                    s.health,
                    Health::Connecting | Health::Ready | Health::Degraded
                )
            })
            .count();
        if busy >= MAX_CONNECTED {
            return Err(ProtocolError::new(
                ErrorCode::RateLimited,
                "too many servers are connected; disconnect one first",
            ));
        }
        let (Some(hub), Ok(runtime)) = (self.hub.get(), tokio::runtime::Handle::try_current())
        else {
            return Err(ProtocolError::new(
                ErrorCode::Internal,
                "connections cannot be opened now",
            ));
        };
        let generation = inner.next();
        let limits = Limits {
            call_timeout: Duration::from_millis(launch.timeout_ms),
            max_concurrent_calls: MAX_CALLS_PER_SERVER,
            ..Limits::default()
        };
        let session = match (launch.oauth, &launch.spec) {
            (Some((tokens, config)), TransportSpec::Http { url, .. }) => {
                Some(session(tokens, url, config)?)
            }
            _ => None,
        };
        let (settled, ready) = watch::channel(false);
        let mut tasks = Vec::with_capacity(3);
        if let Some(s) = &session {
            let updates = s.updates();
            tasks.push(
                runtime
                    .spawn(watch_tokens(
                        hub.clone(),
                        updates,
                        alias.to_owned(),
                        generation,
                    ))
                    .abort_handle(),
            );
        }
        let attempt = Attempt {
            spec: launch.spec,
            directory: launch.directory,
            session: session.clone(),
            limits,
        };
        tasks.push(
            runtime
                .spawn(drive(
                    hub.clone(),
                    alias.to_owned(),
                    generation,
                    attempt,
                    attempts,
                    settled,
                ))
                .abort_handle(),
        );
        inner.servers.insert(
            alias.to_owned(),
            Server {
                generation,
                health: Health::Connecting,
                reason: None,
                checked_ms: now_ms(),
                identity: launch.identity,
                destination: launch.destination,
                secrets: launch.secrets,
                timeout_ms: launch.timeout_ms,
                conn: None,
                session,
                listing: Listing::default(),
                slots: Arc::new(Semaphore::new(MAX_CALLS_PER_SERVER)),
                settled: ready.clone(),
                tasks,
            },
        );
        Ok(ready)
    }

    /// Connects every eligible server that has no connection and was not disconnected by the owner. Returns whether
    /// any was started.
    pub(super) fn autoconnect(&self, inner: &mut Inner) -> bool {
        let (Some(active), Some(snap)) = (&inner.active, inner.active_snapshot()) else {
            return false;
        };
        let wanted: Vec<(String, Launch)> = snap
            .resolution
            .servers
            .iter()
            .filter(|s| {
                s.state == ServerState::Effective
                    && !inner.servers.contains_key(&s.alias)
                    && !inner
                        .held_back
                        .contains(&(active.workspace.clone(), s.alias.clone()))
            })
            .filter_map(|s| Some((s.alias.clone(), launch(inner, &self.trust, s).ok()?)))
            .collect();
        let mut started = false;
        for (alias, launch) in wanted {
            started |= self.start(inner, &alias, launch, AUTO_ATTEMPTS).is_ok();
        }
        started
    }

    /// Looks up a project server's directory again: it may have been created or moved since the sources arrived.
    async fn look_up_directory(&self, window: &str, alias: &str) -> Result<(), ProtocolError> {
        let (at, folder) = {
            let inner = self.lock();
            Self::require_holder(&inner, window)?;
            let Some(found) = inner.active_snapshot().and_then(|snap| {
                let at = place(find(&snap.resolution, alias)?)?;
                let folder = root_path(&snap.roots, at.0)?.to_owned();
                snap.directories.contains_key(&at).then_some((at, folder))
            }) else {
                return Ok(());
            };
            found
        };
        let (path, cwd) = (folder.clone(), at.1.clone());
        let dir = tokio::task::spawn_blocking(move || {
            canonical_folder(&path).and_then(|f| working_directory(&f, cwd.as_deref()))
        })
        .await
        .map_err(|_| {
            ProtocolError::new(
                ErrorCode::Internal,
                "the working directory could not be checked",
            )
        })?;
        let mut inner = self.lock();
        if let Some(snap) = inner.windows.get_mut(window)
            && root_path(&snap.roots, at.0) == Some(&*folder)
            && let Some(known) = snap.directories.get_mut(&at)
        {
            *known = dir;
        }
        Ok(())
    }

    /// The owner's `connect`: one attempt (or the one already running), awaited.
    pub(super) async fn connect(
        &self,
        hub: &Arc<Hub>,
        window: &str,
        alias: &str,
    ) -> Result<(), ProtocolError> {
        self.look_up_directory(window, alias).await?;
        let mut settled = {
            let mut inner = self.lock();
            let active = Self::require_holder(&inner, window)?;
            inner
                .held_back
                .remove(&(active.workspace, alias.to_owned()));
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
            let running = inner
                .servers
                .get(alias)
                .filter(|s| s.identity == launch.identity)
                .filter(|s| matches!(s.health, Health::Ready | Health::Connecting))
                .map(|s| s.settled.clone());
            match running {
                Some(settled) => settled,
                None => {
                    let settled = self.start(&mut inner, alias, launch, 1)?;
                    self.republish(&mut inner);
                    self.announce(hub, inner);
                    settled
                }
            }
        };
        // Fails only when the server was removed meanwhile.
        let _ = settled.wait_for(|done| *done).await;
        Ok(())
    }

    /// Records how an attempt ended.
    fn opened(
        &self,
        hub: &Arc<Hub>,
        alias: &str,
        generation: u64,
        outcome: Opened,
        retry: bool,
    ) -> Step {
        let mut inner = self.lock();
        let inner_ref = &mut *inner;
        let Some(s) = inner_ref
            .servers
            .get_mut(alias)
            .filter(|s| s.generation == generation)
        else {
            return Step::Gone(outcome.ok().map(|o| o.0));
        };
        s.checked_ms = now_ms();
        let step = match outcome {
            Ok((conn, changes, listing)) => {
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    s.tasks.push(
                        rt.spawn(watch_changes(
                            Arc::downgrade(hub),
                            Arc::clone(&conn),
                            changes,
                            alias.to_owned(),
                            generation,
                        ))
                        .abort_handle(),
                    );
                }
                (s.health, s.reason, s.listing) = (Health::Ready, None, listing);
                s.conn = Some(conn);
                Step::Done
            }
            Err(e) => {
                s.health = match &e {
                    UpstreamError::AuthRequired { .. } => Health::AuthRequired,
                    UpstreamError::IncompatibleProtocol { .. } => Health::Incompatible,
                    _ if retry => Health::Connecting,
                    _ => Health::Failed,
                };
                s.reason = Some(clip(&e.to_string(), 300));
                if let UpstreamError::AuthRequired {
                    www_authenticate: Some(challenge),
                    ..
                } = e
                {
                    inner_ref
                        .challenges
                        .insert((alias.to_owned(), s.identity.definition.clone()), challenge);
                }
                if retry { Step::Retry } else { Step::Done }
            }
        };
        self.republish(&mut inner);
        self.announce(hub, inner);
        step
    }

    /// Applies what a watched connection reports: changed lists, or the end of the connection.
    pub(super) async fn changed(
        &self,
        hub: &Hub,
        alias: &str,
        generation: u64,
        conn: &Connection,
    ) -> Watched {
        let listed = if conn.is_alive() {
            Some(list(conn).await)
        } else {
            None
        };
        let mut inner = self.lock();
        let Some(s) = inner
            .servers
            .get_mut(alias)
            .filter(|s| s.generation == generation)
        else {
            return Watched::Over;
        };
        s.checked_ms = now_ms();
        let before = (s.health, s.reason.clone());
        let mut relisted = false;
        let watched = match listed {
            Some(Ok(listing)) => {
                relisted = listing != s.listing;
                (s.health, s.reason) = if conn.misses_changes() {
                    let reason = "the server's change notifications stopped; its lists may be out of date until they are back or you refresh them";
                    (Health::Degraded, Some(reason.into()))
                } else {
                    (Health::Ready, None)
                };
                s.listing = listing;
                Watched::Settled
            }
            Some(Err(e)) if conn.is_alive() => {
                s.reason = Some(clip(&e.to_string(), 300));
                if matches!(e, UpstreamError::AuthRequired { .. }) {
                    s.health = Health::AuthRequired;
                    Watched::Settled
                } else {
                    s.health = Health::Degraded;
                    Watched::Failing
                }
            }
            _ => {
                s.health = Health::Failed;
                s.reason = Some("the server stopped or the connection was lost".into());
                // Never restarted by itself: the owner connects it again.
                s.conn = None;
                s.listing = Listing::default();
                Watched::Over
            }
        };
        // Nothing is published or broadcast for a list that says what it said before.
        if relisted || before != (s.health, s.reason.clone()) {
            self.republish(&mut inner);
            self.announce(hub, inner);
        }
        watched
    }

    /// Looks at the server again when a call says that it cannot be reached or that its token was refused. The call is not
    /// repeated; listing renews the token, or finds the server where it is now.
    pub(crate) async fn call_failed(&self, hub: &Hub, server: &Upstream, doubt: Doubt) {
        let recovers = match (doubt, &server.session) {
            (Doubt::None, _) => return,
            (Doubt::Unreached, _) => true,
            (Doubt::Refused, Some(session)) => session.recovers().await,
            (Doubt::Refused, None) | (Doubt::Forbidden, _) => false,
        };
        if recovers {
            server.conn.recheck();
        } else {
            self.auth_required(hub, &server.alias, server.generation);
        }
    }

    /// A call was refused for its credentials.
    fn auth_required(&self, hub: &Hub, alias: &str, generation: u64) {
        let mut inner = self.lock();
        let Some(s) = inner
            .servers
            .get_mut(alias)
            .filter(|s| s.generation == generation)
        else {
            return;
        };
        s.health = Health::AuthRequired;
        s.reason = Some("the server refused the credentials; authorize again".into());
        self.republish(&mut inner);
        self.announce(hub, inner);
    }
}

fn session(tokens: Tokens, url: &str, config: OAuthConfig) -> Result<OAuthSession, ProtocolError> {
    OAuthSession::new(tokens, url, config)
        .map_err(|e| ProtocolError::new(ErrorCode::InvalidRequest, e.to_string()))
}
