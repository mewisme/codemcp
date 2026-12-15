//! Domain types of managed subagents: identity, states, backend descriptor, completion.

use codemcp_protocol::Category;
use serde::{Deserialize, Serialize};

/// Largest stored task prompt, and largest follow-up message.
pub const MAX_PROMPT_BYTES: usize = 16 * 1024;
/// Largest serialized spawn options object.
pub const MAX_OPTIONS_BYTES: usize = 4 * 1024;
/// Largest summary derived from the prompt, in characters.
pub const MAX_SUMMARY_CHARS: usize = 512;
/// Largest checkpoint text.
pub const MAX_CHECKPOINT_BYTES: usize = 8 * 1024;
/// Largest user-facing progress line.
pub const MAX_REASONING_BYTES: usize = 512;
/// Number of progress lines kept per agent.
pub const REASONING_RING: usize = 50;
/// Largest completion summary.
pub const MAX_COMPLETION_SUMMARY_BYTES: usize = 1024;
/// Largest completion body.
pub const MAX_COMPLETION_BODY_BYTES: usize = 64 * 1024;
/// Provenance of every completion: the child said so, nobody verified it.
pub const PROVENANCE: &str = "child-attested";

/// Identity of a managed agent: `magent-` followed by 16 hex digits.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AgentId(pub String);

impl AgentId {
    /// Mint a random id.
    pub fn generate() -> Result<Self, super::error::ManagedError> {
        let mut b = [0u8; 8];
        getrandom::fill(&mut b).map_err(|_| super::error::ManagedError::Storage)?;
        Ok(AgentId(format!("magent-{}", hex(&b))))
    }

    /// The id text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for AgentId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Lowercase hex SHA-256 of a text.
pub fn sha256_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    hex(&Sha256::digest(text.as_bytes()))
}

/// 32 random bytes as 64 hex digits.
pub(crate) fn random_secret() -> Result<String, super::error::ManagedError> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|_| super::error::ManagedError::Storage)?;
    Ok(hex(&b))
}

/// Kind of a backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BackendKind {
    /// A process that runs unattended and talks MCP to the gateway.
    #[serde(rename = "managed-autonomous")]
    ManagedAutonomous,
    /// A real provider web session (a temporary chat) driven by a managed browser; its model
    /// calls the gateway through the user's connector.
    #[serde(rename = "managed-browser")]
    ManagedBrowser,
    /// A model reached through its API: the gateway runs the agent loop itself and calls tools through the same
    /// pipeline as every other caller.
    #[serde(rename = "managed-native")]
    ManagedNative,
}

impl BackendKind {
    /// Stable name.
    pub fn as_str(self) -> &'static str {
        match self {
            BackendKind::ManagedAutonomous => "managed-autonomous",
            BackendKind::ManagedBrowser => "managed-browser",
            BackendKind::ManagedNative => "managed-native",
        }
    }
}

/// Longest principal or session id a [`SessionKey`] accepts, in bytes.
pub const MAX_SESSION_PART_BYTES: usize = 256;

/// Identity of an MCP session as the gateway vouches for it: the authenticated principal and the
/// server-minted session id. Only `sha256(principal NUL session)` is kept; nothing raw is stored
/// here or in the database. Two keys are equal only when both parts matched exactly.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct SessionKey {
    hash: String,
}

impl SessionKey {
    /// `None` unless both parts are 1..=256 bytes without a NUL.
    pub fn new(principal: &str, session: &str) -> Option<SessionKey> {
        let ok = |s: &str| !s.is_empty() && s.len() <= MAX_SESSION_PART_BYTES && !s.contains('\0');
        if !ok(principal) || !ok(session) {
            return None;
        }
        Some(SessionKey {
            hash: sha256_hex(&format!("{principal}\0{session}")),
        })
    }

    pub(crate) fn hash(&self) -> &str {
        &self.hash
    }
}

impl std::fmt::Debug for SessionKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SessionKey(<hashed>)")
    }
}

/// How far the provider session of an attempt got, as the runtime reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AttemptPhase {
    /// Getting a provider surface (page, tab).
    Acquiring,
    /// The surface is open and usable.
    SurfaceReady,
    /// The connector the model will call the gateway through was verified.
    ConnectorVerified,
    /// The prompt was submitted.
    Submitted,
    /// The provider is streaming a reply.
    Generating,
    /// A tool call of the provider session is running.
    ToolActive,
    /// A final answer was seen on the page (it completes nothing by itself).
    FinalObserved,
}

impl AttemptPhase {
    /// Stable name.
    pub fn as_str(self) -> &'static str {
        match self {
            AttemptPhase::Acquiring => "acquiring",
            AttemptPhase::SurfaceReady => "surface_ready",
            AttemptPhase::ConnectorVerified => "connector_verified",
            AttemptPhase::Submitted => "submitted",
            AttemptPhase::Generating => "generating",
            AttemptPhase::ToolActive => "tool_active",
            AttemptPhase::FinalObserved => "final_observed",
        }
    }

    /// Parse a stable name.
    pub fn parse(text: &str) -> Option<AttemptPhase> {
        Some(match text {
            "acquiring" => AttemptPhase::Acquiring,
            "surface_ready" => AttemptPhase::SurfaceReady,
            "connector_verified" => AttemptPhase::ConnectorVerified,
            "submitted" => AttemptPhase::Submitted,
            "generating" => AttemptPhase::Generating,
            "tool_active" => AttemptPhase::ToolActive,
            "final_observed" => AttemptPhase::FinalObserved,
            _ => return None,
        })
    }

    /// The phase shows the provider is alive and working.
    pub fn is_activity(self) -> bool {
        matches!(self, AttemptPhase::Generating | AttemptPhase::ToolActive)
    }
}

/// What the caller knows about the backend a spawn will use.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendInfo {
    /// Backend identifier.
    pub id: String,
    /// Backend kind.
    pub kind: BackendKind,
    /// The backend can run without a person at the keyboard.
    pub can_run_unattended: bool,
    /// The backend can call MCP tools.
    pub supports_tool_calls: bool,
    /// A finished turn can be continued with a follow-up message.
    pub supports_followup: bool,
    /// The backend needs a signed-in account.
    pub requires_login: bool,
    /// Agents of this backend that may run at once.
    pub capacity: u32,
    /// When the backend was last verified usable.
    pub last_verified_ms: Option<i64>,
    /// Why the backend is not usable, when it is not.
    pub failure_reason: Option<String>,
}

/// Lifecycle state of a managed agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentState {
    /// Admitted, waiting for capacity.
    Queued,
    /// An attempt was requested; its claim is not consumed yet.
    Starting,
    /// Claimed and running.
    Working,
    /// The child called `agent_complete`; its in-flight operations drain.
    CompletionPending,
    /// A turn is complete; follow-ups are allowed until the idle TTL.
    Idle,
    /// The old attempt's authority is revoked; waiting for physical cleanup.
    Fencing,
    /// Waiting before the attempt is replaced.
    Backoff,
    /// Terminal: completed.
    Completed,
    /// Terminal: partially completed.
    Partial,
    /// Terminal: blocked.
    Blocked,
    /// Terminal: cancelled (physical end confirmed).
    Cancelled,
    /// Terminal: failed.
    Failed,
    /// Terminal: interrupted by a restart or workspace change.
    Interrupted,
    /// Terminal: the fate of the attempt could not be verified.
    Unknown,
}

impl AgentState {
    /// Every state, in table order.
    pub const ALL: [AgentState; 14] = [
        AgentState::Queued,
        AgentState::Starting,
        AgentState::Working,
        AgentState::CompletionPending,
        AgentState::Idle,
        AgentState::Fencing,
        AgentState::Backoff,
        AgentState::Completed,
        AgentState::Partial,
        AgentState::Blocked,
        AgentState::Cancelled,
        AgentState::Failed,
        AgentState::Interrupted,
        AgentState::Unknown,
    ];

    /// Stable snake_case name (also the stored value).
    pub fn as_str(self) -> &'static str {
        match self {
            AgentState::Queued => "queued",
            AgentState::Starting => "starting",
            AgentState::Working => "working",
            AgentState::CompletionPending => "completion_pending",
            AgentState::Idle => "idle",
            AgentState::Fencing => "fencing",
            AgentState::Backoff => "backoff",
            AgentState::Completed => "completed",
            AgentState::Partial => "partial",
            AgentState::Blocked => "blocked",
            AgentState::Cancelled => "cancelled",
            AgentState::Failed => "failed",
            AgentState::Interrupted => "interrupted",
            AgentState::Unknown => "unknown",
        }
    }

    /// Parse a stored name.
    pub fn parse(text: &str) -> Option<AgentState> {
        AgentState::ALL.into_iter().find(|s| s.as_str() == text)
    }

    /// No transition leaves a terminal state.
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            AgentState::Completed
                | AgentState::Partial
                | AgentState::Blocked
                | AgentState::Cancelled
                | AgentState::Failed
                | AgentState::Interrupted
                | AgentState::Unknown
        )
    }
}

/// The single transition table. Every state change goes through it.
pub fn allowed_transition(from: AgentState, to: AgentState) -> bool {
    use AgentState::*;
    match from {
        Queued => matches!(to, Starting | Cancelled | Interrupted),
        Starting => matches!(to, Working | Fencing | Interrupted),
        Working => matches!(to, CompletionPending | Fencing | Interrupted | Failed),
        CompletionPending => matches!(
            to,
            Idle | Completed | Partial | Blocked | Cancelled | Fencing | Interrupted
        ),
        Idle => matches!(
            to,
            Starting | Working | Completed | Partial | Blocked | Cancelled | Fencing | Interrupted
        ),
        Fencing => matches!(to, Backoff | Failed | Cancelled | Interrupted | Unknown),
        Backoff => matches!(to, Starting | Cancelled | Interrupted),
        Completed | Partial | Blocked | Cancelled | Failed | Interrupted | Unknown => false,
    }
}

/// Status a child reports for a finished turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompletionStatus {
    /// The task is done.
    Completed,
    /// Part of the task is done.
    Partial,
    /// The child could not continue.
    Blocked,
    /// The child gave up on request.
    Cancelled,
}

impl CompletionStatus {
    /// Stable name.
    pub fn as_str(self) -> &'static str {
        match self {
            CompletionStatus::Completed => "completed",
            CompletionStatus::Partial => "partial",
            CompletionStatus::Blocked => "blocked",
            CompletionStatus::Cancelled => "cancelled",
        }
    }

    /// Parse a reported status.
    pub fn parse(text: &str) -> Option<CompletionStatus> {
        [
            CompletionStatus::Completed,
            CompletionStatus::Partial,
            CompletionStatus::Blocked,
            CompletionStatus::Cancelled,
        ]
        .into_iter()
        .find(|s| s.as_str() == text)
    }

    /// The terminal agent state this status ends in.
    pub fn terminal_state(self) -> AgentState {
        match self {
            CompletionStatus::Completed => AgentState::Completed,
            CompletionStatus::Partial => AgentState::Partial,
            CompletionStatus::Blocked => AgentState::Blocked,
            CompletionStatus::Cancelled => AgentState::Cancelled,
        }
    }
}

/// The one canonical completion of a turn. Always child-attested, never verified.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Completion {
    /// Turn it completes.
    pub turn: i64,
    /// Reported status.
    pub status: CompletionStatus,
    /// Short summary (<= 1 KiB).
    pub summary: String,
    /// Result body (<= 64 KiB).
    pub result_markdown: String,
    /// Always [`PROVENANCE`].
    pub provenance: String,
    /// Attempt that reported it.
    pub attempt: i64,
    /// When it was committed.
    pub at: i64,
}

/// What a child hands to `complete`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompleteInput {
    /// `completed|partial|blocked|cancelled`.
    pub status: String,
    /// Short summary (<= 1 KiB).
    pub summary: String,
    /// Result body (<= 64 KiB).
    pub result_markdown: String,
}

/// One user-facing progress line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReasoningEntry {
    /// When it was recorded.
    pub at: i64,
    /// Sanitized text.
    pub text: String,
}

/// Parse a comma-separated scope list.
pub(crate) fn parse_scopes(text: &str) -> Option<Vec<Category>> {
    let mut out = Vec::new();
    for part in text.split(',').filter(|p| !p.is_empty()) {
        out.push(parse_category(part)?);
    }
    Some(out)
}

/// Parse one category name.
pub fn parse_category(text: &str) -> Option<Category> {
    [
        Category::Read,
        Category::Write,
        Category::Execute,
        Category::Network,
        Category::Control,
    ]
    .into_iter()
    .find(|c| c.as_str() == text)
}

/// Sorted, de-duplicated scopes.
pub(crate) fn normalize_scopes(scopes: &[Category]) -> Vec<Category> {
    let mut v: Vec<Category> = scopes.to_vec();
    v.sort_by_key(|c| c.as_str());
    v.dedup();
    v
}

pub(crate) fn scopes_csv(scopes: &[Category]) -> String {
    scopes
        .iter()
        .map(|c| c.as_str())
        .collect::<Vec<_>>()
        .join(",")
}
