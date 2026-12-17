//! The managed agent runtime: joins the sans-IO manager (`codemcp_agents::managed`) with the registered backends.
//!
//! It opens the database and recovers, runs the manager's timers, executes the manager's effects through the backend
//! an agent belongs to and keeps the table of live attempts. It holds no authority of its own: the claim, the
//! authority of a bound session and the one canonical completion all live in the manager. It knows no provider: with
//! no backend registered it opens normally and refuses every spawn.

use super::backends::{BackendRegistry, LiveAttempt, ManagedBackend};
use super::config::CoreConfig;
use codemcp_agents::managed::{
    Clock, FanoutMode, Limits, Manager, RecoveryPolicy, Store, StoreError, SystemClock,
};
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;

/// Bound of shutdown's wait for attempts to end.
const SHUTDOWN_BOUND: Duration = Duration::from_secs(10);

pub(super) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(super) fn now_ms() -> i64 {
    SystemClock.now_ms()
}

/// One live attempt: its backend, its surface, and whether its end was reported.
pub(super) struct Attempt {
    pub(super) agent_id: String,
    pub(super) attempt: i64,
    pub(super) backend: Arc<dyn ManagedBackend>,
    pub(super) live: Arc<dyn LiveAttempt>,
    pub(super) exited: AtomicBool,
    pub(super) killed: AtomicBool,
}

/// The last readiness result of one backend.
pub(super) struct Ready {
    pub(super) at: Instant,
    pub(super) at_ms: i64,
    pub(super) ok: bool,
    /// A setting changed since: the result is still shown, but the next check runs again instead of reusing it.
    pub(super) stale: bool,
    pub(super) items: Vec<Value>,
    pub(super) diagnostics: Value,
}

/// What the background readiness check knows of one backend.
#[derive(Default)]
pub(super) struct AutoProbe {
    /// A background probe is running (at most one per backend).
    pub(super) in_flight: bool,
    /// The backend could be probed on the previous tick.
    pub(super) eligible: bool,
    /// When the last background probe started.
    pub(super) last: Option<Instant>,
    /// A background probe found the backend ready: nothing probes it again by itself (a probe starts a browser).
    pub(super) done: bool,
    /// Background probes that did not find it ready since the last success or sign-in.
    pub(super) failures: u32,
}

/// State of the managed agent database.
#[derive(Default)]
pub(super) struct Storage {
    pub(super) error: Option<Note>,
    pub(super) reset: Option<Note>,
}

/// A storage condition: the English sentence, the stable code the extension words, and the named values of it.
pub(super) struct Note {
    pub(super) code: &'static str,
    pub(super) params: Value,
    pub(super) text: String,
}

impl Note {
    fn plain(code: &'static str, text: &str) -> Self {
        Self {
            code,
            params: json!({}),
            text: text.to_owned(),
        }
    }
}

/// The runtime.
pub struct ManagedRuntime {
    pub(super) dir: PathBuf,
    pub(super) cfg: RwLock<CoreConfig>,
    pub(super) registry: BackendRegistry,
    pub(super) manager: Option<Arc<Manager>>,
    pub(super) storage: Storage,
    pub(super) attempts: Mutex<HashMap<(String, i64), Arc<Attempt>>>,
    pub(super) ready: Mutex<HashMap<String, Ready>>,
    pub(super) auto: Mutex<HashMap<String, AutoProbe>>,
    pub(super) visible: Mutex<HashMap<String, (i64, String)>>,
    pub(super) deadlines: Mutex<HashMap<String, i64>>,
    pub(super) principals: Mutex<HashMap<String, String>>,
    pub(super) fanout_overrides: Mutex<HashMap<(String, String), FanoutMode>>,
    pub(super) shutting: AtomicBool,
}

fn open_store(dir: &Path, storage: &mut Storage) -> Option<Store> {
    let path = dir.join("managed-agents.db");
    match Store::open(&path) {
        Ok(s) => Some(s),
        Err(StoreError::Corrupt) => {
            let stamp = now_ms() / 1000;
            let moved = dir.join(format!("managed-agents.db.corrupt-{stamp}"));
            if std::fs::rename(&path, &moved).is_err() {
                storage.error = Some(Note::plain(
                    "storage.damaged_not_moved",
                    "the managed agent database is damaged and could not be moved aside",
                ));
                return None;
            }
            for ext in ["-wal", "-shm"] {
                let _ = std::fs::remove_file(dir.join(format!("managed-agents.db{ext}")));
            }
            match Store::open(&path) {
                Ok(s) => {
                    storage.reset = Some(Note::plain(
                        "storage.reset",
                        "the managed agent database was damaged; it was moved aside and a new one started (earlier managed agents are gone)",
                    ));
                    Some(s)
                }
                Err(_) => {
                    storage.error = Some(Note::plain(
                        "storage.recreate_failed",
                        "the managed agent database could not be recreated",
                    ));
                    None
                }
            }
        }
        Err(StoreError::Newer(v)) => {
            storage.error = Some(Note {
                code: "storage.newer",
                params: json!({"schema": v}),
                text: format!(
                    "the managed agent database was written by a newer CodeMCP (schema {v}); managed agents are off until CodeMCP is updated"
                ),
            });
            None
        }
        Err(StoreError::Storage) => {
            storage.error = Some(Note::plain(
                "storage.open_failed",
                "the managed agent database could not be opened",
            ));
            None
        }
    }
}

impl ManagedRuntime {
    /// Opens the configuration and the database and recovers: every agent that was running when the gateway stopped is
    /// `interrupted` (never resumed) before anything else runs. `registry` holds the backends; it may be empty.
    pub fn open(
        state_dir: &Path,
        registry: BackendRegistry,
        policy: Option<RecoveryPolicy>,
    ) -> Arc<Self> {
        let dir = state_dir.join("managed");
        let _ = std::fs::create_dir_all(&dir);
        let cfg = CoreConfig::load(&dir.join("config.json"));
        let mut storage = Storage::default();
        let store = open_store(state_dir, &mut storage);
        let manager = store.and_then(|s| {
            let policy = policy.unwrap_or_default();
            let limits = Limits::default();
            match Manager::new(s, Arc::new(SystemClock), policy, limits) {
                Ok(m) => {
                    let _ = m.recover();
                    // Capacity follows the backend as it is now (turned off, resized), not as it was at spawn.
                    let live = registry.clone();
                    m.set_capacity_resolver(Arc::new(move |id| {
                        live.get(id).map(|b| {
                            if b.enabled() {
                                u32::try_from(b.capacity()).unwrap_or(u32::MAX)
                            } else {
                                0
                            }
                        })
                    }));
                    Some(Arc::new(m))
                }
                Err(_) => {
                    storage.error = Some(Note::plain(
                        "storage.manager_failed",
                        "the managed agent manager could not start",
                    ));
                    None
                }
            }
        });
        Arc::new(Self {
            dir,
            cfg: RwLock::new(cfg),
            registry,
            manager,
            storage,
            attempts: Mutex::default(),
            ready: Mutex::default(),
            auto: Mutex::default(),
            visible: Mutex::default(),
            deadlines: Mutex::default(),
            principals: Mutex::default(),
            fanout_overrides: Mutex::default(),
            shutting: AtomicBool::new(false),
        })
    }

    /// Starts the watchdog: the manager's timers run every second.
    pub fn start(self: &Arc<Self>) -> JoinHandle<()> {
        let me = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                if me.shutting.load(Ordering::SeqCst) {
                    return;
                }
                me.tick();
            }
        })
    }

    fn tick(self: &Arc<Self>) {
        self.auto_probe();
        let Some(m) = &self.manager else { return };
        if let Ok(effects) = m.tick() {
            self.execute(effects);
        }
        // A per-agent deadline (`timeoutMs` of agent_spawn) cancels the agent like its owner would.
        let now = now_ms();
        let due: Vec<String> = lock(&self.deadlines)
            .iter()
            .filter(|(_, at)| **at <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for id in due {
            lock(&self.deadlines).remove(&id);
            if let Some(v) = m.owner_get(&id)
                && let Some(c) = v["controller"].as_str()
                && let Ok(out) = m.cancel(c, &id)
            {
                self.execute(out.effects);
            }
        }
    }

    /// The manager, when the database could be opened.
    pub fn manager(&self) -> Option<&Arc<Manager>> {
        self.manager.as_ref()
    }

    /// The manager or a message naming why managed agents are unavailable.
    pub fn manager_or_err(&self) -> Result<&Arc<Manager>, ProtocolError> {
        self.manager.as_ref().ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                self.storage.error.as_ref().map_or_else(
                    || "managed agent storage is unavailable".to_owned(),
                    |n| n.text.clone(),
                ),
            )
        })
    }

    /// A copy of the backend-neutral configuration.
    pub fn config(&self) -> CoreConfig {
        self.cfg
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// The registered backends.
    pub fn backends(&self) -> &BackendRegistry {
        &self.registry
    }

    /// Hands every backend the gateway's tool pipeline (once it exists).
    pub fn attach(&self, host: super::backends::BackendHost) {
        for b in self.registry.iter() {
            b.attach(host.clone());
        }
    }

    /// The backend a spawn names, or why none can take it.
    pub fn backend_for_spawn(&self, id: &str) -> Result<&Arc<dyn ManagedBackend>, ProtocolError> {
        let unavailable = |why: String| ProtocolError::new(ErrorCode::UnsupportedCapability, why);
        if self.registry.is_empty() {
            return Err(unavailable(
                "no managed agent backend is available: none is installed in this CodeMCP"
                    .to_owned(),
            ));
        }
        self.registry.get(id).ok_or_else(|| {
            let known: Vec<&str> = self.registry.iter().map(|b| b.id()).collect();
            unavailable(format!(
                "no managed agent backend named \"{id}\" is available (available: {})",
                known.join(", ")
            ))
        })
    }

    /// The transient fan-out mode of (controller, workspace), when one was set. Memory only: a restart forgets it.
    pub fn fanout_override(&self, controller: &str, workspace: &str) -> Option<FanoutMode> {
        lock(&self.fanout_overrides)
            .get(&(controller.to_owned(), workspace.to_owned()))
            .copied()
    }

    /// Sets (`Some`) or clears (`None`) the transient fan-out mode of (controller, workspace).
    pub fn set_fanout_override(&self, controller: &str, workspace: &str, mode: Option<FanoutMode>) {
        let key = (controller.to_owned(), workspace.to_owned());
        let mut map = lock(&self.fanout_overrides);
        match mode {
            Some(m) => {
                map.insert(key, m);
            }
            None => {
                map.remove(&key);
            }
        }
    }

    /// What the agent's session showed last: a bounded diagnostic, never a result.
    pub fn visible_reply(&self, id: &str) -> Option<(i64, String)> {
        lock(&self.visible).get(id).cloned()
    }

    // ---- gateway events ------------------------------------------------------------------------------------------

    /// The active workspace generation changed or ended: every agent of another generation is interrupted.
    pub fn fence_workspace(self: &Arc<Self>, current: Option<i64>) {
        let Some(m) = &self.manager else { return };
        if let Ok(effects) = m.fence_workspace(current)
            && !effects.is_empty()
        {
            self.execute(effects);
        }
    }

    /// OAuth grants were revoked: every agent that principal controls, or whose child was connected through it, is
    /// cancelled (fenced first, then its surface released).
    pub fn principal_revoked(self: &Arc<Self>, prefix: &str) {
        use codemcp_agents::managed::ListFilter;
        let Some(m) = &self.manager else { return };
        let bound: Vec<String> = lock(&self.principals)
            .iter()
            .filter(|(_, p)| p.starts_with(prefix))
            .map(|(a, _)| a.clone())
            .collect();
        for v in m.owner_list(&ListFilter {
            active_only: true,
            ..ListFilter::default()
        }) {
            let id = v["id"].as_str().unwrap_or_default().to_owned();
            let controller = v["controller"].as_str().unwrap_or_default().to_owned();
            if (controller.starts_with(prefix) || bound.contains(&id))
                && let Ok(out) = m.cancel(&controller, &id)
            {
                self.execute(out.effects);
            }
        }
    }

    /// Remembers which principal a child connected through (memory only; used to fence it when that grant is revoked).
    pub fn note_binding(&self, agent_id: &str, principal: &str, transport: &str, attempt: i64) {
        lock(&self.principals).insert(agent_id.to_owned(), principal.to_owned());
        if let Some(m) = &self.manager {
            let _ = m.record_note(
                agent_id,
                "claimed",
                &format!("{transport}, attempt {attempt}"),
            );
        }
    }

    /// Registers a per-agent deadline.
    pub fn set_deadline(&self, agent_id: &str, after_ms: u64) {
        let at = now_ms().saturating_add(i64::try_from(after_ms).unwrap_or(i64::MAX / 4));
        lock(&self.deadlines).insert(agent_id.to_owned(), at);
    }

    /// Stops everything: fences every agent and ends every attempt within a bound.
    pub async fn shutdown(self: &Arc<Self>) {
        self.shutting.store(true, Ordering::SeqCst);
        let Some(m) = &self.manager else { return };
        let mut handles = Vec::new();
        if let Ok(effects) = m.fence_workspace(None) {
            handles = self.execute(effects);
        }
        let live: Vec<Arc<Attempt>> = lock(&self.attempts).values().cloned().collect();
        let end = async {
            for h in handles {
                let _ = h.await;
            }
            for att in live {
                att.killed.store(true, Ordering::SeqCst);
                att.live.cancel().await;
            }
        };
        let _ = tokio::time::timeout(SHUTDOWN_BOUND, end).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("cm-rt-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[tokio::test]
    async fn a_runtime_without_backends_opens_reports_none_and_refuses_every_spawn() {
        let dir = temp("empty");
        let rt = ManagedRuntime::open(&dir, BackendRegistry::new(), None);
        assert!(rt.manager().is_some(), "the core opens with zero backends");

        let status = rt.status();
        assert_eq!(status["backends"], serde_json::json!([]));
        assert_eq!(status["enabled"], false);
        assert_eq!(status["ready"], false);
        assert_eq!(status["agents"]["total"], 0);
        assert!(status.get("storageError").is_none());

        let refused = rt.backend_for_spawn("anything").err().expect("refused");
        assert_eq!(refused.code, ErrorCode::UnsupportedCapability);
        assert!(
            refused.message.contains("no managed agent backend"),
            "{refused:?}"
        );

        let check = rt.check(None, None).await.unwrap();
        assert_eq!(check["ready"], false);
        // Settings of a backend that is not installed are refused, not stored.
        assert!(rt.configure(&serde_json::json!({"enabled": true})).is_err());
        // The settings of the core itself still work.
        let after = rt
            .configure(&serde_json::json!({"fanoutMode": "off"}))
            .unwrap();
        assert_eq!(after["config"]["fanoutMode"], "off");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_spawn_naming_an_unregistered_backend_is_refused_by_name() {
        use super::super::backends::testing::Fake;
        let dir = temp("unknown");
        let mut registry = BackendRegistry::new();
        registry.register(Arc::new(Fake {
            id: "fake-web",
            review: Some(Vec::new()),
        }));
        let rt = ManagedRuntime::open(&dir, registry, None);
        assert!(rt.backend_for_spawn("fake-web").is_ok());
        let refused = rt.backend_for_spawn("other-web").err().expect("refused");
        assert!(
            refused.message.contains("other-web") && refused.message.contains("fake-web"),
            "{refused:?}"
        );
        let status = rt.status();
        assert_eq!(status["backends"][0]["id"], "fake-web");
        assert_eq!(status["backends"][0]["kind"], "web");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn two(dir: &std::path::Path) -> Arc<ManagedRuntime> {
        use super::super::backends::testing::Fake;
        let mut registry = BackendRegistry::new();
        for id in ["fake-a", "fake-b"] {
            registry.register(Arc::new(Fake {
                id,
                review: Some(Vec::new()),
            }));
        }
        ManagedRuntime::open(dir, registry, None)
    }

    fn spawn_args(extra: serde_json::Value) -> serde_json::Value {
        let mut a = serde_json::json!({"automation": "unattended", "prompt": "do it"});
        for (k, v) in extra.as_object().unwrap() {
            a[k] = v.clone();
        }
        a
    }

    #[tokio::test]
    async fn an_unnamed_spawn_follows_the_routing_order_and_may_fail_over_in_order() {
        let dir = temp("route-order");
        let rt = two(&dir);
        rt.configure(&serde_json::json!({"patch": {"routingOrder": ["fake-b"]}}))
            .unwrap();
        let mut a = spawn_args(serde_json::json!({"failover": ["evil"]}));
        rt.route_spawn(&mut a).unwrap();
        assert_eq!(a["backend"], "fake-b");
        assert!(
            a.get("failover").is_none(),
            "fake-a is not in the owner's order, so it is never chosen automatically, and a caller cannot choose the failover"
        );
        rt.configure(&serde_json::json!({"patch": {"routingOrder": ["fake-b", "fake-a"]}}))
            .unwrap();
        let mut b = spawn_args(serde_json::json!({}));
        rt.route_spawn(&mut b).unwrap();
        assert_eq!(b["backend"], "fake-b");
        assert_eq!(b["failover"], serde_json::json!(["fake-a"]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_named_backend_runs_alone_unless_the_owner_allowed_spillover() {
        let dir = temp("route-named");
        let rt = two(&dir);
        let mut a = spawn_args(serde_json::json!({"backend": "fake-a"}));
        rt.route_spawn(&mut a).unwrap();
        assert_eq!(a["backend"], "fake-a");
        assert!(a.get("failover").is_none());
        rt.configure(&serde_json::json!({"patch": {"routingSpillover": true}}))
            .unwrap();
        let mut b = spawn_args(serde_json::json!({"backend": "fake-a"}));
        rt.route_spawn(&mut b).unwrap();
        assert_eq!(b["failover"], serde_json::json!(["fake-b"]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn routing_only_picks_backends_whose_ceiling_covers_the_scopes() {
        let dir = temp("route-scopes");
        let rt = two(&dir);
        let mut a = spawn_args(serde_json::json!({"scopes": ["write"]}));
        assert!(
            rt.route_spawn(&mut a).is_err(),
            "both test backends are read-only"
        );
        let mut chat = serde_json::json!({"backend": "chatgpt-web", "prompt": "x"});
        rt.route_spawn(&mut chat).unwrap();
        assert!(
            chat.get("failover").is_none(),
            "only unattended spawns are routed"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
