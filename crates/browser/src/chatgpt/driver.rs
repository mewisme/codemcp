//! One ChatGPT Web Temporary Chat turn at a time, driven through a [`Tab`].
//!
//! Flow: open the Temporary Chat surface, wait for a FRESH surface (server-proven sign-in, exactly one visible
//! composer, zero turns), preflight the turn, optionally select model/effort, type the connector route prefix plus the
//! prompt and VERIFY the connector mention and the prompt text, click Send once, prove acceptance, then wait for a
//! stable final answer. Every uncertain step fails closed; the prompt is never resent. The answer text read from the
//! DOM is advisory: the authoritative result of a managed agent arrives through its own MCP completion call.

use super::compose::{self, ChipTiming};
use super::dom::{
    self, AuthEvidence, ChallengeProbe, ClearResult, ControlResult, SendResult, Snapshot,
    connector_route_prefix, normalize_effort, normalize_for_integrity, normalize_prompt,
};
use super::error::{DriverError, ErrorCode, OptionsError};
use super::tab::{Tab, TabError};
use serde::de::DeserializeOwned;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::Instant;

/// The only Temporary Chat address production code opens.
pub const TEMPORARY_CHAT_URL: &str = "https://chatgpt.com/?temporary-chat=true";
/// Origin of the production site.
pub const CHATGPT_ORIGIN: &str = "https://chatgpt.com";
/// Connector name used when a request requires the connector but names none. The runtime always overrides it with the
/// configured name.
pub const DEFAULT_CONNECTOR_NAME: &str = "CodeMCP";
/// Largest composed prompt (bootstrap, route prefix and task) typed into the composer.
pub const DEFAULT_MAX_PROMPT_BYTES: usize = 60 * 1024;
/// Default wait for a fresh, signed-in surface.
pub const DEFAULT_SURFACE_TIMEOUT: Duration = Duration::from_secs(30);
/// Default bound of one control/observation script.
pub const DEFAULT_CONTROL_TIMEOUT: Duration = Duration::from_secs(15);
/// Default wait for Send to be accepted.
pub const DEFAULT_SUBMIT_TIMEOUT: Duration = Duration::from_secs(20);
/// Default bound of a whole turn.
pub const DEFAULT_TURN_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// Default wait for completion evidence after generation stopped.
pub const DEFAULT_COMPLETION_PROOF_TIMEOUT: Duration = Duration::from_secs(60);
/// Default time an answer must stay unchanged, with completion evidence, to count as final.
pub const DEFAULT_STABLE_FINAL_FOR: Duration = Duration::from_millis(1500);
/// Default poll interval.
pub const DEFAULT_POLL_INTERVAL: Duration = Duration::from_millis(150);
/// Default wait for the connector menu after typing `@Connector`.
pub const DEFAULT_MENTION_MENU_WAIT: Duration = Duration::from_millis(1000);
/// Default bound of cancel's stop-and-close.
pub const DEFAULT_CLOSE_TIMEOUT: Duration = Duration::from_secs(3);

/// Where a turn is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnState {
    /// Setting up the surface, controls and prompt.
    Preparing,
    /// Send was activated; acceptance is being proven.
    Submitting,
    /// ChatGPT is generating.
    Generating,
    /// ChatGPT is running a tool (connector) call.
    Tool,
    /// A stable final answer was observed; follow-ups are possible.
    Final,
    /// Cancelled; the driver is closed.
    Cancelled,
}

impl TurnState {
    /// Lower-case name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Preparing => "preparing",
            Self::Submitting => "submitting",
            Self::Generating => "generating",
            Self::Tool => "tool",
            Self::Final => "final",
            Self::Cancelled => "cancelled",
        }
    }
}

/// Progress milestones reported through [`DriverOptions::on_phase`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// The fresh Temporary Chat surface was proven.
    SurfaceReady,
    /// The connector mention was verified in the composer.
    ConnectorVerified,
    /// Send was activated.
    Submitted,
    /// ChatGPT accepted the prompt and is generating.
    Generating,
    /// A tool call was observed.
    ToolActive,
    /// A stable final answer was observed.
    FinalObserved,
}

/// One turn to run.
#[derive(Clone, Default)]
pub struct TurnRequest {
    /// Instructions placed before the prompt (the managed-agent bootstrap).
    pub bootstrap: String,
    /// The task prompt.
    pub prompt: String,
    /// Workspace identity; required when the connector is required.
    pub workspace_id: String,
    /// Model to select, or empty to keep ChatGPT's choice.
    pub model: String,
    /// Reasoning effort name, or empty.
    pub reasoning_effort: String,
    /// Name of the connector as shown in ChatGPT (configured by the user).
    pub connector_name: String,
    /// Optional app id of the connector, used as an additional way to recognise its mention chip.
    pub connector_app_id: Option<String>,
    /// Attach the connector (`@Name `) and refuse to send when it is not retained.
    pub require_connector: bool,
}

/// `bootstrap` carries the one-time claim token, so it never reaches a log through `Debug`.
impl std::fmt::Debug for TurnRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TurnRequest")
            .field(
                "bootstrap",
                &format_args!("<{} bytes redacted>", self.bootstrap.len()),
            )
            .field("prompt", &self.prompt)
            .field("workspace_id", &self.workspace_id)
            .field("model", &self.model)
            .field("reasoning_effort", &self.reasoning_effort)
            .field("connector_name", &self.connector_name)
            .field("connector_app_id", &self.connector_app_id)
            .field("require_connector", &self.require_connector)
            .finish()
    }
}

/// What a finished turn returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnResult {
    /// Always [`TurnState::Final`].
    pub state: TurnState,
    /// The final answer as the DOM shows it (advisory diagnostics, not an authoritative result).
    pub text: String,
    /// A tool call was seen during the turn.
    pub tool_observed: bool,
    /// Requested model, when one was selected.
    pub model: String,
    /// Verified effort label, when one was set.
    pub effort: String,
    /// Connector the turn was routed through.
    pub connector: String,
}

/// Progress callback.
pub type PhaseFn = Arc<dyn Fn(Phase) + Send + Sync>;

/// Driver settings; every wait is configurable.
#[derive(Clone)]
pub struct DriverOptions {
    origin: String,
    /// Largest composed prompt in bytes.
    pub max_prompt_bytes: usize,
    /// Wait for a fresh, signed-in surface.
    pub surface_timeout: Duration,
    /// Bound of one control or observation script.
    pub control_timeout: Duration,
    /// Wait for Send to be accepted.
    pub submit_timeout: Duration,
    /// Bound of a whole turn.
    pub turn_timeout: Duration,
    /// Wait for completion evidence.
    pub completion_proof_timeout: Duration,
    /// Time an answer must stay unchanged to count as final.
    pub stable_final_for: Duration,
    /// Poll interval.
    pub poll_interval: Duration,
    /// Wait after typing `@Connector` for the floating menu before Enter chooses its first entry.
    pub mention_menu_wait: Duration,
    /// Press Enter only after the connector's menu entry was seen (otherwise Enter would send the typed text). Turn
    /// off only if live tuning shows the menu probe cannot recognise the site's menu.
    pub require_menu_probe: bool,
    /// Bound of cancel's stop-and-close.
    pub close_timeout: Duration,
    /// Progress callback.
    pub on_phase: Option<PhaseFn>,
}

impl Default for DriverOptions {
    fn default() -> Self {
        Self {
            origin: CHATGPT_ORIGIN.to_owned(),
            max_prompt_bytes: DEFAULT_MAX_PROMPT_BYTES,
            surface_timeout: DEFAULT_SURFACE_TIMEOUT,
            control_timeout: DEFAULT_CONTROL_TIMEOUT,
            submit_timeout: DEFAULT_SUBMIT_TIMEOUT,
            turn_timeout: DEFAULT_TURN_TIMEOUT,
            completion_proof_timeout: DEFAULT_COMPLETION_PROOF_TIMEOUT,
            stable_final_for: DEFAULT_STABLE_FINAL_FOR,
            poll_interval: DEFAULT_POLL_INTERVAL,
            mention_menu_wait: DEFAULT_MENTION_MENU_WAIT,
            require_menu_probe: true,
            close_timeout: DEFAULT_CLOSE_TIMEOUT,
            on_phase: None,
        }
    }
}

impl DriverOptions {
    /// Test-only: the defaults, pointed at a local fixture origin (`http://127.0.0.1:port`). There is deliberately no
    /// runtime, configuration or environment switch for the origin in production.
    #[doc(hidden)]
    pub fn for_test_origin(origin: &str) -> Self {
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
            ..Self::default()
        }
    }

    pub(crate) fn origin(&self) -> &str {
        &self.origin
    }

    fn validate(&self) -> Result<(), OptionsError> {
        if self.max_prompt_bytes == 0 {
            return Err(OptionsError(
                "prompt byte limit must be positive".to_owned(),
            ));
        }
        for (name, v) in [
            ("surface timeout", self.surface_timeout),
            ("control timeout", self.control_timeout),
            ("submit timeout", self.submit_timeout),
            ("turn timeout", self.turn_timeout),
            ("completion proof timeout", self.completion_proof_timeout),
            ("stable final duration", self.stable_final_for),
            ("poll interval", self.poll_interval),
            ("mention menu wait", self.mention_menu_wait),
            ("close timeout", self.close_timeout),
        ] {
            if v.is_zero() {
                return Err(OptionsError(format!("{name} must be positive")));
            }
        }
        Ok(())
    }
}

/// Why a script call did not produce a value.
#[derive(Debug)]
pub(crate) enum Fail {
    Cancelled,
    Timeout,
    Tab(TabError),
}

enum Wake {
    Cancelled,
    Closed,
    Deadline,
    Tick,
}

struct Inner {
    started: bool,
    closed: bool,
    state: TurnState,
    request: TurnRequest,
}

/// Drives one Temporary Chat in one tab. Share it behind an `Arc`; `cancel` may be called while a turn runs.
pub struct Driver {
    tab: Arc<dyn Tab>,
    opts: DriverOptions,
    surface_js: String,
    op: tokio::sync::Mutex<()>,
    inner: Mutex<Inner>,
    cancel: watch::Sender<bool>,
}

impl Driver {
    /// Creates a driver for `tab`.
    pub fn new(tab: Arc<dyn Tab>, opts: DriverOptions) -> Result<Self, OptionsError> {
        opts.validate()?;
        let surface_js = dom::surface_js(opts.origin());
        Ok(Self {
            tab,
            opts,
            surface_js,
            op: tokio::sync::Mutex::new(()),
            inner: Mutex::new(Inner {
                started: false,
                closed: false,
                state: TurnState::Preparing,
                request: TurnRequest::default(),
            }),
            cancel: watch::channel(false).0,
        })
    }

    /// Current turn state.
    pub fn state(&self) -> TurnState {
        self.inner().state
    }

    fn inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn set_state(&self, state: TurnState) {
        let mut g = self.inner();
        if !g.closed {
            g.state = state;
        }
    }

    fn phase(&self, p: Phase) {
        if let Some(f) = &self.opts.on_phase {
            f(p);
        }
    }

    /// Opens the Temporary Chat, proves the fresh surface and runs the first turn.
    pub async fn start(&self, request: TurnRequest) -> Result<TurnResult, DriverError> {
        let _op = self.op.lock().await;
        let r = self.start_inner(request).await;
        self.attribute_cancel(r)
    }

    async fn start_inner(&self, request: TurnRequest) -> Result<TurnResult, DriverError> {
        self.ensure_open()?;
        if self.inner().started {
            return Err(DriverError::new(
                ErrorCode::UiContract,
                "start",
                "the driver already started",
            ));
        }
        let (request, prompt) = self.normalize_initial(request)?;
        let url = format!("{}/?temporary-chat=true", self.opts.origin());
        self.navigate(&url).await?;
        self.wait_fresh_surface().await?;
        self.phase(Phase::SurfaceReady);
        {
            let mut g = self.inner();
            let mut kept = request.clone();
            kept.bootstrap.clear();
            kept.prompt.clear();
            g.request = kept;
            g.started = true;
        }
        self.run_turn(&request, &prompt).await
    }

    /// Sends a follow-up on the idle final turn.
    pub async fn follow_up(&self, prompt: &str) -> Result<TurnResult, DriverError> {
        let _op = self.op.lock().await;
        let r = self.follow_up_inner(prompt).await;
        self.attribute_cancel(r)
    }

    async fn follow_up_inner(&self, prompt: &str) -> Result<TurnResult, DriverError> {
        self.ensure_open()?;
        let (started, request, state) = {
            let g = self.inner();
            (g.started, g.request.clone(), g.state)
        };
        let op = "follow-up";
        if !started {
            return Err(DriverError::new(
                ErrorCode::UiContract,
                op,
                "the driver has not started",
            ));
        }
        if state != TurnState::Final {
            return Err(DriverError::new(
                ErrorCode::UiContract,
                op,
                format!(
                    "a follow-up needs an idle final turn, the state is {}",
                    state.as_str()
                ),
            ));
        }
        let prompt = normalize_prompt(prompt);
        if prompt.is_empty() {
            return Err(DriverError::new(
                ErrorCode::UiContract,
                op,
                "the follow-up prompt is required",
            ));
        }
        let routed = if request.require_connector {
            connector_route_prefix(&request.connector_name) + &prompt
        } else {
            prompt.clone()
        };
        if routed.len() > self.opts.max_prompt_bytes {
            return Err(DriverError::new(
                ErrorCode::UiContract,
                op,
                format!("the follow-up exceeds {} bytes", self.opts.max_prompt_bytes),
            ));
        }
        self.assert_retained_surface().await?;
        self.run_turn(&request, &prompt).await
    }

    /// Stops generation and closes the tab, bounded by `close_timeout`. The driver cannot be used afterwards.
    pub async fn cancel(&self) {
        {
            let mut g = self.inner();
            if g.closed {
                return;
            }
            g.closed = true;
            g.state = TurnState::Cancelled;
        }
        let _ = self.cancel.send(true);
        let stop = dom::stop_js();
        let tab = &self.tab;
        let _ = tokio::time::timeout(self.opts.close_timeout, async {
            let _ = tab.evaluate(&stop).await;
            tab.close().await;
        })
        .await;
    }

    // ---- helpers ---------------------------------------------------------------------------------------------

    /// A failure that surfaces after `cancel` closed the tab is the cancellation, not an independent upstream error.
    fn attribute_cancel(
        &self,
        r: Result<TurnResult, DriverError>,
    ) -> Result<TurnResult, DriverError> {
        match r {
            Err(e) if e.code != ErrorCode::Cancelled && self.inner().closed => {
                Err(Self::cancelled_error(&e.op))
            }
            r => r,
        }
    }

    fn ensure_open(&self) -> Result<(), DriverError> {
        if self.inner().closed {
            return Err(DriverError::new(
                ErrorCode::Cancelled,
                "",
                "the driver is closed",
            ));
        }
        Ok(())
    }

    async fn cancelled(&self) {
        let mut rx = self.cancel.subscribe();
        let _ = rx.wait_for(|v| *v).await;
    }

    /// Runs `expression` and decodes its answer; cancellation, a timeout and a closed tab are distinguished.
    async fn eval<T: DeserializeOwned>(
        &self,
        expression: &str,
        timeout: Duration,
    ) -> Result<T, Fail> {
        let call = self.tab.evaluate(expression);
        let value = tokio::select! {
            biased;
            () = self.cancelled() => return Err(Fail::Cancelled),
            r = tokio::time::timeout(timeout, call) => match r {
                Err(_) => return Err(Fail::Timeout),
                Ok(Err(e)) => return Err(Fail::Tab(e)),
                Ok(Ok(v)) => v,
            },
        };
        serde_json::from_value(value).map_err(|_| {
            Fail::Tab(TabError::Failed(
                "the page returned an unexpected answer".to_owned(),
            ))
        })
    }

    async fn wake(&self, deadline: Instant) -> Wake {
        tokio::select! {
            biased;
            () = self.cancelled() => Wake::Cancelled,
            () = self.tab.wait_closed() => Wake::Closed,
            () = tokio::time::sleep_until(deadline) => Wake::Deadline,
            () = tokio::time::sleep(self.opts.poll_interval) => Wake::Tick,
        }
    }

    fn cancelled_error(op: &str) -> DriverError {
        DriverError::new(ErrorCode::Cancelled, op, "turn cancelled")
    }

    fn tab_closed(op: &str, during: &str) -> DriverError {
        DriverError::new(
            ErrorCode::Upstream,
            op,
            format!("the browser tab closed {during}"),
        )
    }

    /// Maps a failed script call to an error. `deadline` is the turn deadline when one applies.
    fn fail(op: &str, message: &str, f: Fail, deadline: Option<Instant>) -> DriverError {
        match f {
            Fail::Cancelled => Self::cancelled_error(op),
            Fail::Tab(TabError::Closed) => Self::tab_closed(op, "while it was being read"),
            f => {
                if deadline.is_some_and(|d| Instant::now() >= d) {
                    return DriverError::new(
                        ErrorCode::CompletionAmbiguous,
                        op,
                        "the bounded ChatGPT turn deadline expired before stable completion",
                    );
                }
                let detail = match f {
                    Fail::Tab(e) => e.to_string(),
                    _ => TabError::Timeout.to_string(),
                };
                DriverError::new(ErrorCode::UiContract, op, message)
                    .with_source(StringError(detail))
            }
        }
    }

    async fn navigate(&self, url: &str) -> Result<(), DriverError> {
        let op = "open Temporary Chat";
        let call = self.tab.navigate(url);
        tokio::select! {
            biased;
            () = self.cancelled() => Err(Self::cancelled_error(op)),
            r = call => r.map_err(|e| match e {
                TabError::Closed => Self::tab_closed(op, "while opening"),
                e => DriverError::new(ErrorCode::UiContract, op, "could not open the exact Temporary Chat surface")
                    .with_source(e),
            }),
        }
    }

    async fn inspect_dom(&self) -> Result<Snapshot, Fail> {
        self.eval(&self.surface_js, self.opts.control_timeout).await
    }

    async fn inspect_healthy(&self, op: &str, deadline: Instant) -> Result<Snapshot, DriverError> {
        let to = self
            .opts
            .control_timeout
            .min(deadline.saturating_duration_since(Instant::now()));
        let s: Snapshot = self
            .eval(&self.surface_js, to)
            .await
            .map_err(|f| Self::fail(op, "ChatGPT DOM observation failed", f, Some(deadline)))?;
        if s.session_expired {
            return Err(DriverError::actionable(ErrorCode::Authentication, op));
        }
        if s.rate_limited {
            return Err(DriverError::actionable(ErrorCode::RateLimited, op));
        }
        if s.upstream_error {
            return Err(DriverError::new(
                ErrorCode::Upstream,
                op,
                "ChatGPT displayed a terminal response error",
            ));
        }
        if !s.origin.is_empty() && s.origin != self.opts.origin() {
            return Err(DriverError::new(
                ErrorCode::Authentication,
                op,
                "ChatGPT redirected away from chatgpt.com; sign in from CodeMCP Settings > Browser & Providers",
            ));
        }
        Ok(s)
    }

    // ---- surface -----------------------------------------------------------------------------------------------

    async fn wait_fresh_surface(&self) -> Result<(), DriverError> {
        let op = "Temporary Chat";
        let deadline = Instant::now() + self.opts.surface_timeout;
        let onboarding = dom::onboarding_js();
        let challenge = dom::challenge_js();
        let auth = dom::auth_js(self.opts.origin());
        let mut unauth_streak = 0u32;
        loop {
            let to = self.opts.control_timeout;
            if let Err(f) = self.eval::<bool>(&onboarding, to).await {
                match f {
                    Fail::Cancelled | Fail::Tab(TabError::Closed) => {
                        return Err(Self::fail(op, "", f, None));
                    }
                    f => {
                        return Err(Self::fail(
                            op,
                            "Temporary Chat onboarding could not be resolved safely",
                            f,
                            None,
                        ));
                    }
                }
            }
            if let Ok(c) = self.eval::<ChallengeProbe>(&challenge, to).await
                && c.challenge
            {
                return Err(DriverError::actionable(ErrorCode::Challenge, op));
            }
            let evidence: Result<AuthEvidence, Fail> = self.eval(&auth, to).await;
            if let Err(Fail::Cancelled) = evidence {
                return Err(Self::cancelled_error(op));
            }
            let snapshot = self.inspect_dom().await;
            if let Err(Fail::Cancelled) = snapshot {
                return Err(Self::cancelled_error(op));
            }
            if let Ok(s) = &snapshot {
                if !s.origin.is_empty() && s.origin != self.opts.origin() {
                    return Err(DriverError::new(
                        ErrorCode::Authentication,
                        op,
                        "ChatGPT redirected away from the authenticated application; sign in from CodeMCP Settings > Browser & Providers",
                    ));
                }
                if s.session_expired {
                    return Err(DriverError::new(
                        ErrorCode::Authentication,
                        op,
                        "ChatGPT session expired; sign in again from CodeMCP Settings > Browser & Providers",
                    ));
                }
                if s.rate_limited {
                    return Err(DriverError::actionable(ErrorCode::RateLimited, op));
                }
                if s.temporary_chat
                    && s.composer_count == 1
                    && (s.user_turns != 0 || s.assistant_turns != 0)
                {
                    return Err(DriverError::new(
                        ErrorCode::UiContract,
                        op,
                        "a fresh Temporary Chat unexpectedly contained existing conversation turns",
                    ));
                }
            }
            if let (Ok(e), Ok(s)) = (&evidence, &snapshot) {
                if e.ready() && s.temporary_chat && s.composer_count == 1 {
                    return Ok(());
                }
                if e.origin_ok && e.auth_known && !e.authenticated {
                    unauth_streak += 1;
                    if unauth_streak >= 3 {
                        return Err(DriverError::actionable(ErrorCode::Authentication, op));
                    }
                } else {
                    unauth_streak = 0;
                }
            }
            match self.wake(deadline).await {
                Wake::Cancelled => return Err(Self::cancelled_error(op)),
                Wake::Closed => return Err(Self::tab_closed(op, "during setup")),
                Wake::Tick => {}
                Wake::Deadline => {
                    return Err(match (evidence, snapshot) {
                        (Err(f), _) => Self::fail(
                            op,
                            "server-authenticated composer could not be verified",
                            f,
                            None,
                        ),
                        (_, Err(f)) => Self::fail(
                            op,
                            "exact Temporary Chat state and one visible composer could not be proven",
                            f,
                            None,
                        ),
                        _ => DriverError::new(
                            ErrorCode::UiContract,
                            op,
                            "exact Temporary Chat state and one visible composer could not be proven",
                        ),
                    });
                }
            }
        }
    }

    async fn assert_retained_surface(&self) -> Result<(), DriverError> {
        let op = "follow-up";
        let s = self
            .inspect_healthy(op, Instant::now() + self.opts.control_timeout)
            .await?;
        if s.origin != self.opts.origin() {
            return Err(DriverError::new(
                ErrorCode::Authentication,
                op,
                "the ChatGPT conversation left the authenticated application",
            ));
        }
        if s.composer_count != 1 {
            return Err(DriverError::new(
                ErrorCode::UiContract,
                op,
                format!(
                    "expected exactly one visible composer, found {}",
                    s.composer_count
                ),
            ));
        }
        if s.generating {
            return Err(DriverError::new(
                ErrorCode::UiContract,
                op,
                "cannot send while the previous turn is still generating",
            ));
        }
        Ok(())
    }

    // ---- turn --------------------------------------------------------------------------------------------------

    fn normalize_initial(&self, mut r: TurnRequest) -> Result<(TurnRequest, String), DriverError> {
        r.prompt = normalize_prompt(&r.prompt);
        r.bootstrap = normalize_prompt(&r.bootstrap);
        r.model = r.model.trim().to_owned();
        r.reasoning_effort = r.reasoning_effort.trim().to_owned();
        r.connector_name = r.connector_name.trim().to_owned();
        r.workspace_id = r.workspace_id.trim().to_owned();
        r.connector_app_id = r
            .connector_app_id
            .take()
            .map(|a| a.trim().to_owned())
            .filter(|a| !a.is_empty());
        let op = "start";
        if r.require_connector {
            if r.connector_name.is_empty() {
                DEFAULT_CONNECTOR_NAME.clone_into(&mut r.connector_name);
            }
            if r.workspace_id.is_empty() {
                return Err(DriverError::new(
                    ErrorCode::ConnectorMismatch,
                    "connector",
                    "a workspace id is required for managed connector context",
                ));
            }
        }
        if r.prompt.is_empty() {
            return Err(DriverError::new(
                ErrorCode::UiContract,
                op,
                "the task prompt is required",
            ));
        }
        normalize_effort(&r.reasoning_effort)
            .map_err(|m| DriverError::new(ErrorCode::EffortMismatch, op, m))?;
        let prompt = if r.bootstrap.is_empty() {
            r.prompt.clone()
        } else {
            format!("{}\n\n{}", r.bootstrap, r.prompt)
        };
        let routed = if r.require_connector {
            connector_route_prefix(&r.connector_name) + &prompt
        } else {
            prompt.clone()
        };
        if routed.len() > self.opts.max_prompt_bytes {
            return Err(DriverError::new(
                ErrorCode::UiContract,
                op,
                format!(
                    "the composed prompt exceeds {} bytes",
                    self.opts.max_prompt_bytes
                ),
            ));
        }
        Ok((r, prompt))
    }

    async fn run_turn(
        &self,
        request: &TurnRequest,
        prompt: &str,
    ) -> Result<TurnResult, DriverError> {
        let deadline = Instant::now() + self.opts.turn_timeout;
        let baseline = self.inspect_healthy("preflight", deadline).await?;
        if baseline.generating {
            return Err(DriverError::new(
                ErrorCode::UiContract,
                "preflight",
                "the previous ChatGPT turn is still generating",
            ));
        }
        if baseline.composer_count != 1 {
            return Err(DriverError::new(
                ErrorCode::UiContract,
                "preflight",
                format!(
                    "expected exactly one visible composer, found {}",
                    baseline.composer_count
                ),
            ));
        }

        self.set_state(TurnState::Preparing);
        let controls = self.configure_controls(request, deadline).await?;

        let connector = if request.require_connector {
            let c = request.connector_name.trim();
            if c.is_empty() {
                DEFAULT_CONNECTOR_NAME
            } else {
                c
            }
        } else {
            ""
        };
        let app_id = request.connector_app_id.as_deref().unwrap_or("");
        let timing = ChipTiming {
            menu_wait: self.opts.mention_menu_wait,
            require_menu: self.opts.require_menu_probe,
        };
        let compose_to =
            self.opts.control_timeout + self.opts.mention_menu_wait + Duration::from_secs(6);
        if request.require_connector {
            let chip = self
                .guard(
                    compose_to,
                    compose::attach_connector(
                        self.tab.as_ref(),
                        connector,
                        app_id,
                        timing,
                        self.opts.control_timeout,
                    ),
                )
                .await
                .map_err(|f| {
                    Self::fail(
                        "composer",
                        "the connector mention could not be created",
                        f,
                        Some(deadline),
                    )
                })?;
            if chip.connector_count != 1 {
                return Err(self.connector_mismatch(connector, chip.mention_count).await);
            }
        }
        let attached = self
            .guard(
                compose_to,
                compose::type_body(
                    self.tab.as_ref(),
                    prompt,
                    connector,
                    app_id,
                    self.opts.control_timeout,
                ),
            )
            .await
            .map_err(|f| {
                Self::fail(
                    "composer",
                    "the prompt could not be typed without altering connector state",
                    f,
                    Some(deadline),
                )
            })?;
        if request.require_connector && attached.connector_count != 1 {
            return Err(self
                .connector_mismatch(connector, attached.mention_count)
                .await);
        }
        if request.require_connector {
            self.phase(Phase::ConnectorVerified);
        }
        if normalize_for_integrity(&attached.text) != normalize_for_integrity(prompt) {
            self.clear_composer().await;
            return Err(DriverError::new(
                ErrorCode::UiContract,
                "composer",
                "the prompt body changed before submission",
            ));
        }

        self.set_state(TurnState::Submitting);
        let send_to = self
            .opts
            .submit_timeout
            .min(deadline.saturating_duration_since(Instant::now()));
        let activation: Result<SendResult, Fail> = self.eval(&dom::send_js(), send_to).await;
        match activation {
            Err(Fail::Cancelled) => return Err(Self::cancelled_error("submit")),
            Err(f) => {
                let mut e = DriverError::new(
                    ErrorCode::SubmissionAmbiguous,
                    "submit",
                    "Send could not be activated safely; the prompt will not be resent",
                );
                if let Fail::Tab(t) = f {
                    e = e.with_source(t);
                }
                return Err(e);
            }
            Ok(r) if !r.activated => {
                return Err(DriverError::new(
                    ErrorCode::SubmissionAmbiguous,
                    "submit",
                    "Send activation was not proven; the prompt will not be resent",
                ));
            }
            Ok(_) => {}
        }
        self.phase(Phase::Submitted);

        self.wait_submission_accepted(&baseline, deadline).await?;
        let mut result = self.wait_final(&baseline, deadline).await?;
        result.model.clone_from(&request.model);
        if controls.effort_supported && controls.effort_verified {
            result.effort = normalize_effort(&request.reasoning_effort)
                .map_or("", |(_, l)| l)
                .to_owned();
        }
        result.connector = connector.to_owned();
        Ok(result)
    }

    /// Runs `fut` bounded by `timeout` and interruptible by cancellation.
    async fn guard<T>(
        &self,
        timeout: Duration,
        fut: impl std::future::Future<Output = Result<T, TabError>>,
    ) -> Result<T, Fail> {
        tokio::select! {
            biased;
            () = self.cancelled() => Err(Fail::Cancelled),
            r = tokio::time::timeout(timeout, fut) => match r {
                Err(_) => Err(Fail::Timeout),
                Ok(Err(e)) => Err(Fail::Tab(e)),
                Ok(Ok(v)) => Ok(v),
            },
        }
    }

    async fn connector_mismatch(&self, connector: &str, found: usize) -> DriverError {
        self.clear_composer().await;
        DriverError::new(
            ErrorCode::ConnectorMismatch,
            "connector",
            format!(
                "the connector @{connector} was not retained as exactly one structured mention before submission ({found} mention(s) found); nothing was sent. {}",
                ErrorCode::ConnectorMismatch.advice()
            ),
        )
    }

    async fn clear_composer(&self) {
        let _ = self
            .eval::<ClearResult>(&dom::clear_js(), self.opts.control_timeout)
            .await;
    }

    async fn configure_controls(
        &self,
        request: &TurnRequest,
        deadline: Instant,
    ) -> Result<ControlResult, DriverError> {
        let model = request.model.trim();
        let effort = request.reasoning_effort.trim();
        let (index, label) = normalize_effort(effort)
            .map_err(|m| DriverError::new(ErrorCode::EffortMismatch, "model controls", m))?;
        if model.is_empty() && index < 0 {
            return Ok(ControlResult {
                model_verified: true,
                effort_verified: true,
                ..ControlResult::default()
            });
        }
        let to = self
            .opts
            .control_timeout
            .min(deadline.saturating_duration_since(Instant::now()));
        let res: Result<ControlResult, Fail> =
            self.eval(&dom::controls_js(model, index, label), to).await;
        let controls = match res {
            Ok(c) => c,
            Err(Fail::Cancelled) => return Err(Self::cancelled_error("model controls")),
            Err(f) => {
                let detail = match &f {
                    Fail::Tab(e) => e.to_string(),
                    _ => "timed out".to_owned(),
                };
                let lower = detail.to_lowercase();
                let code =
                    if model.is_empty() || lower.contains("effort") || lower.contains("slider") {
                        ErrorCode::EffortMismatch
                    } else {
                        ErrorCode::ModelMismatch
                    };
                return Err(DriverError::new(
                    code,
                    "model controls",
                    "explicit model/reasoning selection could not be selected and verified",
                )
                .with_source(StringError(detail)));
            }
        };
        if !model.is_empty() && !controls.model_verified {
            return Err(DriverError::new(
                ErrorCode::ModelMismatch,
                "model controls",
                "the requested model was not verified",
            ));
        }
        if !effort.is_empty() && controls.effort_supported && !controls.effort_verified {
            return Err(DriverError::new(
                ErrorCode::EffortMismatch,
                "model controls",
                "the requested reasoning effort was not verified",
            ));
        }
        Ok(controls)
    }

    async fn wait_submission_accepted(
        &self,
        baseline: &Snapshot,
        turn_deadline: Instant,
    ) -> Result<(), DriverError> {
        let op = "submit";
        let deadline = (Instant::now() + self.opts.submit_timeout).min(turn_deadline);
        loop {
            match self.wake(deadline).await {
                Wake::Cancelled => return Err(Self::cancelled_error(op)),
                Wake::Closed => {
                    return Err(Self::tab_closed(
                        op,
                        "before submission acceptance was proven",
                    ));
                }
                Wake::Deadline => {
                    return Err(DriverError::new(
                        ErrorCode::SubmissionAmbiguous,
                        op,
                        "Send was activated but acceptance could not be proven; the prompt will not be resent",
                    ));
                }
                Wake::Tick => {
                    let s = self.inspect_healthy(op, turn_deadline).await?;
                    if s.user_turns > baseline.user_turns
                        || s.assistant_turns > baseline.assistant_turns
                        || s.generating
                    {
                        self.set_state(TurnState::Generating);
                        self.phase(Phase::Generating);
                        return Ok(());
                    }
                }
            }
        }
    }

    async fn wait_final(
        &self,
        baseline: &Snapshot,
        deadline: Instant,
    ) -> Result<TurnResult, DriverError> {
        let op = "turn";
        let proof = self.opts.completion_proof_timeout;
        let mut stable_text = String::new();
        let mut stable_since: Option<Instant> = None;
        let mut unproven_since: Option<Instant> = None;
        let mut empty_since: Option<Instant> = None;
        let mut missing_since: Option<Instant> = None;
        let mut tool_observed = false;
        loop {
            match self.wake(deadline).await {
                Wake::Cancelled => return Err(Self::cancelled_error(op)),
                Wake::Closed => {
                    return Err(Self::tab_closed(op, "before a stable final response"));
                }
                Wake::Deadline => {
                    return Err(DriverError::new(
                        ErrorCode::CompletionAmbiguous,
                        op,
                        "the bounded ChatGPT turn deadline expired before stable completion",
                    ));
                }
                Wake::Tick => {}
            }
            let s = self.inspect_healthy(op, deadline).await?;
            if s.assistant_turns < baseline.assistant_turns {
                return Err(DriverError::new(
                    ErrorCode::UiContract,
                    op,
                    "the assistant turn count moved backwards",
                ));
            }
            if s.tool_active {
                if !tool_observed {
                    self.phase(Phase::ToolActive);
                }
                tool_observed = true;
                self.set_state(TurnState::Tool);
            } else if s.generating {
                self.set_state(TurnState::Generating);
            }
            let text = normalize_prompt(&s.latest_assistant_text);
            let new_turn = s.assistant_turns > baseline.assistant_turns;
            let busy = s.generating || s.tool_active;
            let candidate = new_turn && !text.is_empty() && !busy;
            let now = Instant::now();

            if !new_turn && !busy {
                let since = *missing_since.get_or_insert(now);
                if now.duration_since(since) >= proof {
                    return Err(DriverError::new(
                        ErrorCode::CompletionAmbiguous,
                        op,
                        "the submission was accepted but no new assistant turn could be proven",
                    ));
                }
            } else {
                missing_since = None;
            }
            if new_turn && text.is_empty() && !busy && s.completion_action_visible {
                let since = *empty_since.get_or_insert(now);
                if now.duration_since(since) >= proof {
                    return Err(DriverError::new(
                        ErrorCode::CompletionAmbiguous,
                        op,
                        "completed-turn evidence exposed no stable final answer projection; the ChatGPT DOM may have changed",
                    ));
                }
            } else {
                empty_since = None;
            }
            if candidate && s.completion_action_visible {
                unproven_since = None;
                if text != stable_text {
                    stable_text = text;
                    stable_since = Some(now);
                } else if stable_since
                    .is_some_and(|t| now.duration_since(t) >= self.opts.stable_final_for)
                {
                    self.set_state(TurnState::Final);
                    self.phase(Phase::FinalObserved);
                    return Ok(TurnResult {
                        state: TurnState::Final,
                        text,
                        tool_observed,
                        model: String::new(),
                        effort: String::new(),
                        connector: String::new(),
                    });
                }
                continue;
            }
            stable_text.clear();
            stable_since = None;
            if candidate && !s.completion_action_visible {
                let since = *unproven_since.get_or_insert(now);
                if now.duration_since(since) >= proof {
                    return Err(DriverError::new(
                        ErrorCode::CompletionAmbiguous,
                        op,
                        "ChatGPT stopped generating but did not expose completed-turn evidence",
                    ));
                }
            } else {
                unproven_since = None;
            }
        }
    }
}

/// A plain-text underlying cause.
#[derive(Debug)]
pub(crate) struct StringError(String);

impl std::fmt::Display for StringError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for StringError {}
