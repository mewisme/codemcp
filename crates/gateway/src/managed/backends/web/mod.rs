//! The managed web backend: one fresh chat of a chat site per attempt, driven in a browser tab by `codemcp_web_agent`
//! through the site's adapter, whose model reaches CodeMCP through the owner's own connector.
//!
//! One [`WebBackend`] serves every site; a [`SiteProfile`] says which (ids, terms, scope ceiling, connector defaults,
//! checks) and the profile's adapter knows the page. This module knows the connector, the Camoufox browser and tabs,
//! but no site. It holds no authority: the claim, the authority of a bound session and the one canonical completion
//! live in the manager, and a final answer read from the page completes nothing.

mod catalog;
mod config;
mod profile;
mod readiness;
mod sites;

pub use config::{
    DEFAULT_NO_COMPLETION_GRACE_MS, DEFAULT_RESPONSE_GRACE_MS, MAX_AGENTS_LIMIT, WebConfig,
};
pub use profile::SiteProfile;
pub use sites::{CHATGPT_ID, GEMINI_ID};

use super::{
    AttemptSpec, BoxFut, Descriptor, Kind, LiveAttempt, ManagedBackend, Progress, Readiness,
    SettingsError, TurnFailure, TurnOutput, item,
};
use crate::hub::Hub;
use crate::managed::config::backend_config_path;
use codemcp_agents::managed::{AttemptPhase, BackendInfo, BackendKind, ExitInfo};
use codemcp_browser::{OpenExtras, OpenSpec, ProfileChoice, SessionInfo};
use codemcp_web_agent::{
    BootstrapInput, BootstrapTools, Driver, DriverError, DriverOptions, ErrorCode as DriverCode,
    Phase, PhaseFn, PreflightReport, SessionTab, SiteAdapter, TurnRequest, TurnResult,
    build_bootstrap,
};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, PoisonError, RwLock, Weak};
use std::time::Duration;
use tokio::sync::watch;

/// The system owner of every managed browser tab (a caller id can never contain `~`... the runtime is not a caller).
pub const MANAGED_OWNER: &str = "managed-agents";

/// The driver as the backend uses it: one Temporary Chat in one tab.
pub trait AttemptDriver: Send + Sync {
    /// Opens the chat and runs the first turn to its final answer.
    fn start(&self, req: TurnRequest) -> BoxFut<'_, Result<TurnResult, DriverError>>;
    /// Sends a follow-up in the same chat and runs the turn to its final answer.
    fn follow_up(&self, prompt: String) -> BoxFut<'_, Result<TurnResult, DriverError>>;
    /// Stops generation and closes the tab.
    fn cancel(&self) -> BoxFut<'_, ()>;
}

/// TEST DOUBLE hook: stands for "driver + tab" in logic-only tests. Production wiring never installs one; it always
/// uses the real [`Driver`] over a real browser session.
pub trait AttemptSeam: Send + Sync {
    /// A driver whose phases are reported through `on_phase`.
    fn driver(&self, on_phase: PhaseFn) -> Arc<dyn AttemptDriver>;
    /// What the non-sending readiness preflight finds.
    fn preflight<'a>(&'a self, connector: &'a str) -> BoxFut<'a, PreflightReport>;
}

/// Hooks for tests. Empty (and unreachable from configuration or the environment) in production.
#[doc(hidden)]
#[derive(Clone, Default)]
pub struct Seams {
    /// Point the real driver and preflight at a local fixture origin (`http://127.0.0.1:port`).
    pub driver_origin: Option<String>,
    /// Driver settings for the fixture (timeouts); `on_phase` is always set by the backend.
    pub driver_options: Option<DriverOptions>,
    /// Replace driver and tab by a double.
    pub attempt: Option<Arc<dyn AttemptSeam>>,
}

struct RealDriver(Arc<Driver>);

impl AttemptDriver for RealDriver {
    fn start(&self, req: TurnRequest) -> BoxFut<'_, Result<TurnResult, DriverError>> {
        Box::pin(async move { self.0.start(req).await })
    }
    fn follow_up(&self, prompt: String) -> BoxFut<'_, Result<TurnResult, DriverError>> {
        Box::pin(async move { self.0.follow_up(&prompt).await })
    }
    fn cancel(&self) -> BoxFut<'_, ()> {
        Box::pin(async move { self.0.cancel().await })
    }
}

/// Counts the tabs this backend holds open, so a runaway cannot open more than a few.
struct TabGuard(Arc<AtomicUsize>);

impl Drop for TabGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// The backend.
pub struct WebBackend {
    profile: SiteProfile,
    hub: Weak<Hub>,
    path: PathBuf,
    cfg: RwLock<WebConfig>,
    seams: Seams,
    open_tabs: Arc<AtomicUsize>,
    /// What the account's picker offered at the last readiness probe.
    catalog: catalog::CatalogStore,
}

impl WebBackend {
    /// Opens the backend of `profile` with its settings from `<managed dir>/backends/<id>.json`.
    pub fn open(
        profile: SiteProfile,
        hub: Weak<Hub>,
        managed_dir: &Path,
        seams: Seams,
    ) -> Arc<Self> {
        let path = backend_config_path(managed_dir, profile.id);
        let catalog = catalog::CatalogStore::open(path.with_extension("catalog.json"));
        Arc::new(Self {
            catalog,
            cfg: RwLock::new(WebConfig::load(&path, &profile)),
            profile,
            hub,
            path,
            seams,
            open_tabs: Arc::new(AtomicUsize::new(0)),
        })
    }

    /// A copy of the settings.
    pub fn settings(&self) -> WebConfig {
        self.cfg
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn hub(&self) -> Option<Arc<Hub>> {
        self.hub.upgrade()
    }

    /// The Camoufox browser is installed (an installed browser is a program that exists).
    fn camoufox_installed(&self) -> bool {
        self.hub().is_some_and(|h| {
            h.browser
                .settings()
                .camoufox_executable
                .is_some_and(|p| p.is_file())
        })
    }

    /// A tab in the provider's durable `managed-agent` Camoufox profile: the account the person signed in to. Nothing
    /// else starts in its place when Camoufox is missing or the profile is busy.
    async fn open_tab(
        &self,
        hub: &Arc<Hub>,
        workspace: &str,
        generation: Option<u64>,
        task: Option<&str>,
    ) -> Result<SessionInfo, String> {
        let spec = OpenSpec {
            owner: MANAGED_OWNER,
            workspace,
            generation,
            provider: Some(self.profile.id),
            auth_profile: None,
            task_id: task,
            allowed_origins: None,
            url: None,
        };
        hub.browser
            .open_with(
                spec,
                OpenExtras {
                    profile: ProfileChoice::Managed(self.profile.id),
                    ..OpenExtras::default()
                },
            )
            .await
            .map_err(|e| e.to_string())
    }

    fn options(&self, on_phase: PhaseFn) -> DriverOptions {
        let mut o = self.seams.driver_options.clone().unwrap_or_default();
        o.on_phase = Some(on_phase);
        o
    }

    /// The site adapter: the production site, or a local fixture origin in tests.
    fn site(&self) -> Arc<dyn SiteAdapter> {
        (self.profile.adapter)(self.seams.driver_origin.as_deref())
    }

    /// The driver and, for a real one, the tab it works in.
    async fn acquire(
        &self,
        spec: &AttemptSpec,
        on_phase: PhaseFn,
    ) -> Result<(Arc<dyn AttemptDriver>, Option<String>, Option<TabGuard>), String> {
        if let Some(seam) = &self.seams.attempt {
            return Ok((seam.driver(on_phase), None, None));
        }
        if self.open_tabs.load(Ordering::SeqCst) >= MAX_AGENTS_LIMIT * 2 {
            return Err("too many managed browser tabs are open".to_owned());
        }
        let hub = self.hub().ok_or("the gateway is shutting down")?;
        let info = self
            .open_tab(
                &hub,
                &spec.workspace_identity,
                spec.generation,
                Some(&spec.agent_id),
            )
            .await?;
        self.open_tabs.fetch_add(1, Ordering::SeqCst);
        let guard = TabGuard(Arc::clone(&self.open_tabs));
        let tab = SessionTab::new(
            hub.browser.clone(),
            MANAGED_OWNER,
            spec.generation,
            info.id.clone(),
        );
        match Driver::new(Arc::new(tab), self.site(), self.options(on_phase)) {
            Ok(d) => Ok((
                Arc::new(RealDriver(Arc::new(d))),
                Some(info.id),
                Some(guard),
            )),
            Err(e) => {
                hub.browser.close(MANAGED_OWNER, &info.id).await;
                Err(e.to_string())
            }
        }
    }
}

/// Closes a tab; true when it is confirmed gone (or this process holds none).
async fn close_tab(hub: &Weak<Hub>, session: Option<&str>) -> bool {
    if let (Some(hub), Some(session)) = (hub.upgrade(), session) {
        hub.browser.close(MANAGED_OWNER, session).await;
        return !hub.browser.is_alive(session);
    }
    true
}

fn phase_fn(progress: Progress, approval: Arc<watch::Sender<bool>>) -> PhaseFn {
    Arc::new(move |p: Phase| {
        progress(match p {
            Phase::SurfaceReady => AttemptPhase::SurfaceReady,
            Phase::ConnectorVerified => AttemptPhase::ConnectorVerified,
            Phase::Submitted => AttemptPhase::Submitted,
            Phase::Generating => AttemptPhase::Generating,
            Phase::ToolActive => AttemptPhase::ToolActive,
            Phase::FinalObserved => AttemptPhase::FinalObserved,
            // The person approves on the page; the attempt keeps its current phase while it waits, and the attempt
            // watches how long (see `Live::run_turn`).
            Phase::ProviderApprovalPending => {
                approval.send_replace(true);
                return;
            }
            Phase::ProviderApprovalCleared => {
                approval.send_replace(false);
                return;
            }
        });
    })
}

/// What a turn that ended with a driver error means for the attempt.
fn turn_outcome(r: Result<TurnResult, DriverError>) -> Result<TurnOutput, TurnFailure> {
    let e = match r {
        Ok(res) => return Ok(TurnOutput { visible: res.text }),
        Err(e) => e,
    };
    let soft = matches!(
        e.code,
        DriverCode::Upstream | DriverCode::CompletionAmbiguous
    );
    let detail: String = e.message.chars().take(200).collect();
    let info = match e.code {
        DriverCode::SubmissionAmbiguous => ExitInfo {
            retryable: false,
            ambiguous_submission: true,
            reason: Some("submission_ambiguous".to_owned()),
            detail: Some(detail),
            ..ExitInfo::default()
        },
        DriverCode::Upstream | DriverCode::CompletionAmbiguous => ExitInfo {
            retryable: true,
            reason: Some(e.code.as_str().to_owned()),
            detail: Some(detail),
            ..ExitInfo::default()
        },
        _ => ExitInfo {
            retryable: false,
            reason: Some(e.code.as_str().to_owned()),
            detail: Some(detail),
            ..ExitInfo::default()
        },
    };
    Err(TurnFailure { info, soft })
}

/// One attempt: its driver, its tab and the connector it was opened for.
struct Live {
    hub: Weak<Hub>,
    driver: Arc<dyn AttemptDriver>,
    session: Option<String>,
    connector_name: String,
    /// True while the page waits for the person to approve something (set by the driver's phases).
    approval: Arc<watch::Sender<bool>>,
    /// How long such a wait may last before the attempt ends (the backend's no-completion grace).
    approval_grace: Duration,
    _tab: Option<TabGuard>,
}

impl Live {
    /// Runs one driver turn. A page that waits for the person's approval for longer than the no-completion grace ends
    /// the attempt with reason `provider_approval_pending`: the driver allows the prompts it recognises, so this is a
    /// prompt it could not allow.
    async fn run_turn(
        &self,
        turn: impl Future<Output = Result<TurnResult, DriverError>> + Send,
    ) -> Result<TurnOutput, TurnFailure> {
        let mut turn = std::pin::pin!(turn);
        let mut rx = self.approval.subscribe();
        loop {
            tokio::select! {
                r = &mut turn => return turn_outcome(r),
                changed = rx.changed() => {
                    if changed.is_err() || !*rx.borrow_and_update() {
                        continue;
                    }
                    tokio::select! {
                        r = &mut turn => return turn_outcome(r),
                        () = tokio::time::sleep(self.approval_grace) => {
                            self.driver.cancel().await;
                            return Err(TurnFailure {
                                info: ExitInfo {
                                    retryable: false,
                                    reason: Some("provider_approval_pending".to_owned()),
                                    detail: Some(
                                        "the page waited for a permission prompt the driver could not allow"
                                            .to_owned(),
                                    ),
                                    ..ExitInfo::default()
                                },
                                soft: false,
                            });
                        }
                        () = async { let _ = rx.wait_for(|pending| !*pending).await; } => {}
                    }
                }
            }
        }
    }
}

impl LiveAttempt for Live {
    fn resource(&self) -> Value {
        json!({"session": self.session})
    }

    fn start<'a>(&'a self, spec: &'a AttemptSpec) -> BoxFut<'a, Result<TurnOutput, TurnFailure>> {
        Box::pin(async move {
            let tools = BootstrapTools::default();
            let recovery = (spec.attempt > 1).then_some(
                "An earlier attempt of this task ended before it reported completion. Whether it changed files before it stopped is unknown.",
            );
            let bootstrap = build_bootstrap(&BootstrapInput {
                agent_id: &spec.agent_id,
                workspace_identity: &spec.workspace_identity,
                claim_token: &spec.claim_secret,
                parent_id: spec.parent_id.as_deref(),
                attempt: u32::try_from(spec.attempt).unwrap_or(1),
                recovery,
                tool_names: &tools,
            });
            // What the spawn asked of the page's own pickers; the driver selects it and reads it back before sending.
            let option = |key: &str| {
                spec.options
                    .as_ref()
                    .and_then(|o| o.get(key))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            };
            let req = TurnRequest {
                bootstrap,
                prompt: spec.task_prompt.clone(),
                workspace_id: spec.workspace_identity.clone(),
                connector_name: self.connector_name.clone(),
                require_connector: true,
                model: option("model"),
                reasoning_effort: option("effort"),
            };
            self.run_turn(self.driver.start(req)).await
        })
    }

    fn follow_up<'a>(&'a self, message: String) -> BoxFut<'a, Result<TurnOutput, TurnFailure>> {
        Box::pin(async move { self.run_turn(self.driver.follow_up(message)).await })
    }

    fn cancel(&self) -> BoxFut<'_, ()> {
        Box::pin(async move { self.driver.cancel().await })
    }

    fn release(&self) -> BoxFut<'_, bool> {
        Box::pin(async move { close_tab(&self.hub, self.session.as_deref()).await })
    }
}

impl ManagedBackend for WebBackend {
    fn id(&self) -> &str {
        self.profile.id
    }

    fn descriptor(&self) -> Descriptor {
        Descriptor {
            family: self.profile.family,
            kind: Kind::Web,
            terms: self.profile.terms,
            scope_ceiling: self.profile.effective_ceiling(),
        }
    }

    fn config(&self) -> Value {
        self.settings().to_json()
    }

    fn enabled(&self) -> bool {
        self.settings().enabled
    }

    fn settings_patch(&self, patch: &Value) -> Result<Value, SettingsError> {
        let next = self
            .settings()
            .apply(patch, &self.profile)
            .map_err(|e| SettingsError::Invalid(e.0))?;
        next.save(&self.path).map_err(|_| SettingsError::Storage)?;
        let view = next.to_json();
        *self.cfg.write().unwrap_or_else(PoisonError::into_inner) = next;
        Ok(view)
    }

    fn gate_items(&self) -> Vec<Value> {
        let label = self.profile.site().label();
        let params = json!({
            "label": label,
            "host": self.profile.site().host(),
            "provider": self.profile.provider,
            "terms": self.profile.terms_code(),
        });
        vec![if self.settings().enabled {
            item(
                "enabled",
                true,
                "web.enabled_on",
                params,
                format!("managed {label} agents are on"),
            )
        } else {
            item(
                "enabled",
                false,
                "web.enabled_off",
                params,
                format!(
                    "managed {label} agents are off: enable them in CodeMCP Settings > Managed agents ({}; your decision)",
                    self.profile.automation_risk("they automate")
                ),
            )
        }]
    }

    fn unchecked_items(&self) -> Vec<Value> {
        let missing = self.settings().enabled && !self.camoufox_installed();
        ["browser", "signedIn", "connector"]
            .into_iter()
            .map(|id| {
                if id == "browser" && missing {
                    item(
                        id,
                        false,
                        "web.browser_camoufox_missing",
                        json!({}),
                        "browser unavailable: the Camoufox browser is not installed (install it in Runtimes & Assets)",
                    )
                } else {
                    item(
                        id,
                        false,
                        "web.unchecked",
                        json!({}),
                        "not checked yet: use Check",
                    )
                }
            })
            .collect()
    }

    fn blockers(&self) -> Vec<&'static str> {
        let cfg = self.settings();
        let mut v = Vec::new();
        if !cfg.enabled {
            v.push("managed agents are off");
        }
        if cfg.missing(&self.profile).is_some() {
            v.push("no connector is configured");
        }
        v
    }

    fn probe<'a>(&'a self, _window: Option<&'a str>) -> BoxFut<'a, Readiness> {
        Box::pin(async move {
            let cfg = self.settings();
            let (browser, rest, diagnostics) = self.check_browser_side(&cfg).await;
            let mut items = vec![browser];
            items.extend(rest);
            Readiness { items, diagnostics }
        })
    }

    fn auto_probe_ready(&self) -> bool {
        let cfg = self.settings();
        if !cfg.enabled || cfg.missing(&self.profile).is_some() {
            return false;
        }
        let Some(hub) = self.hub() else { return false };
        // A signed-in account, a Camoufox that is installed, and nobody holding the profile for a sign-in tab.
        hub.browser
            .settings()
            .camoufox_executable
            .is_some_and(|p| p.is_file())
            && matches!(
                hub.accounts.status_of(self.profile.id),
                "connected_verified" | "unknown_stale"
            )
            && !hub.accounts.login_open(&hub.browser, self.profile.id)
    }

    fn capacity(&self) -> usize {
        self.settings().max_agents
    }

    fn backend_info(&self, verified_ms: Option<i64>) -> BackendInfo {
        BackendInfo {
            id: self.profile.id.to_owned(),
            kind: BackendKind::ManagedBrowser,
            can_run_unattended: true,
            supports_tool_calls: true,
            supports_followup: true,
            requires_login: true,
            capacity: u32::try_from(self.capacity()).unwrap_or(1),
            last_verified_ms: verified_ms,
            failure_reason: None,
        }
    }

    fn catalog(&self) -> Option<Value> {
        let cfg = self.settings();
        self.catalog.view(catalog::Limits {
            max_model_tier: cfg.max_model_tier,
            max_effort: &cfg.max_effort,
        })
    }

    fn spawn_blocker(&self, args: &Value) -> Option<String> {
        let text = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or_default();
        let cfg = self.settings();
        self.catalog.blocker(
            text("model"),
            text("effort"),
            catalog::Limits {
                max_model_tier: cfg.max_model_tier,
                max_effort: &cfg.max_effort,
            },
        )
    }

    fn review_lines(&self, args: &Value) -> Option<Vec<String>> {
        let site = self.profile.site();
        let effects = if self.profile.allow_write_tools {
            "every write, command or other effectful call it makes still asks you"
        } else {
            "it can only read: its connector is limited to read-only tools"
        };
        let risk = self.profile.automation_risk("This automates");
        let mut lines = vec![format!(
            "CodeMCP types this prompt into a real {} {} by script and the agent then uses your CodeMCP tools through your connector; {effects}. {risk}; it is your decision.",
            site.name(),
            site.surface_name()
        )];
        let text = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or_default();
        let (model, effort) = (text("model"), text("effort"));
        if !model.is_empty() || !effort.is_empty() {
            lines.push(format!(
                "It selects {}{}{} in the page's own pickers before it sends.",
                if model.is_empty() {
                    String::new()
                } else {
                    format!("model \"{model}\"")
                },
                if model.is_empty() || effort.is_empty() {
                    ""
                } else {
                    " and "
                },
                if effort.is_empty() {
                    String::new()
                } else {
                    format!("effort \"{effort}\"")
                },
            ));
        }
        Some(lines)
    }

    fn run_summary(&self) -> String {
        let site = self.profile.site();
        format!(
            "in a {} {} through your connector",
            site.name(),
            site.surface_name()
        )
    }

    fn no_completion_grace(&self) -> Duration {
        Duration::from_millis(self.settings().no_completion_grace_ms)
    }

    fn settle_grace(&self) -> Duration {
        Duration::from_millis(self.settings().response_grace_ms)
    }

    fn open<'a>(
        &'a self,
        spec: &'a AttemptSpec,
        progress: Progress,
    ) -> BoxFut<'a, Result<Arc<dyn LiveAttempt>, ExitInfo>> {
        Box::pin(async move {
            let cfg = self.settings();
            let approval = Arc::new(watch::channel(false).0);
            let (driver, session, tab) = self
                .acquire(spec, phase_fn(progress, Arc::clone(&approval)))
                .await
                .map_err(|detail| ExitInfo {
                    retryable: false,
                    detail: Some(detail),
                    reason: Some("browser_unavailable".to_owned()),
                    ..ExitInfo::default()
                })?;
            Ok(Arc::new(Live {
                hub: self.hub.clone(),
                driver,
                session,
                connector_name: cfg.connector_name,
                approval,
                approval_grace: Duration::from_millis(cfg.no_completion_grace_ms),
                _tab: tab,
            }) as Arc<dyn LiveAttempt>)
        })
    }

    fn reap<'a>(&'a self, resource: &'a Value) -> BoxFut<'a, bool> {
        Box::pin(async move { close_tab(&self.hub, resource["session"].as_str()).await })
    }
}
