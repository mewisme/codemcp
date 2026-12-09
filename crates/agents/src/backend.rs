//! Conversation backends: what an agent's turn is waiting on.
//!
//! An agent is a CONVERSATION in a provider's web chat (ChatGPT Web, Claude Chat), never a local program or an API
//! call. The engine owns scheduling, persistence, limits, ownership and attempts; a backend only defines how one turn
//! gets its reply. The interactive chat backend does not send or read anything itself: the provider's terms forbid
//! unattended automation, so a turn waits until the PERSON has sent the prompt in the chat tab and handed the reply
//! back. The reply is untrusted text and carries no authority of any kind.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Notify, mpsc};

/// Boxed send future.
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// Where replies handed in by the person arrive for one turn.
pub struct ReplyInbox {
    rx: mpsc::UnboundedReceiver<String>,
}

impl ReplyInbox {
    pub(crate) fn new(rx: mpsc::UnboundedReceiver<String>) -> Self {
        Self { rx }
    }

    /// The next reply the person handed in (`None` when the engine dropped the turn).
    pub async fn next(&mut self) -> Option<String> {
        self.rx.recv().await
    }
}

/// One turn to run.
pub struct TurnRequest {
    /// Engine-side agent id.
    pub agent_id: String,
    /// Attempt of the agent this turn belongs to (a new attempt is a new conversation).
    pub attempt: i64,
    /// Provider id the conversation is on.
    pub provider: String,
    /// The text for this turn (what has to be sent in the chat).
    pub prompt: String,
    /// Conversation reference of an earlier turn of THIS attempt (the chat is still the one in use).
    pub session: Option<String>,
    /// Hard time limit of the turn.
    pub timeout: Duration,
    /// Replies handed in by the person for this turn.
    pub replies: ReplyInbox,
}

/// Outcome of a turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnOutcome {
    /// The turn has a reply; `message` is it (bounded by the engine).
    Done {
        /// The reply text (untrusted).
        message: String,
        /// Conversation reference to continue the same chat with.
        session: Option<String>,
    },
    /// Stopped on request.
    Cancelled,
    /// Exceeded the turn time limit.
    TimedOut,
    /// The turn failed; the message is sanitized.
    Failed(String),
}

/// Readiness report.
#[derive(Debug, Clone)]
pub struct Readiness {
    /// Usable now.
    pub ready: bool,
    /// Why not, or a remark.
    pub detail: String,
}

/// Receives short activity lines (bounded and sanitized by the engine).
pub type ActivitySink = Arc<dyn Fn(&str, &str) + Send + Sync>;

/// A way to run conversation turns.
pub trait ConversationBackend: Send + Sync + 'static {
    /// Stable id (the provider id).
    fn id(&self) -> &'static str;
    /// Whether a turn waits for the person (true) or runs by itself (a backend whose use is permitted and verified).
    fn interactive(&self) -> bool {
        true
    }
    /// Why unattended use is not allowed, when it is not. `None` means the backend may run by itself.
    fn unattended_block(&self) -> Option<String> {
        None
    }
    /// Whether the backend can be used now.
    fn ready(&self) -> BoxFuture<Readiness>;
    /// Runs one turn to completion, cancellation or timeout.
    fn run_turn(
        &self,
        req: TurnRequest,
        activity: ActivitySink,
        cancel: Arc<Notify>,
    ) -> BoxFuture<TurnOutcome>;
}

/// The person-mediated chat of one provider. It sends nothing and reads nothing: it waits for the reply the person
/// hands in, for cancellation, or for the time limit.
pub struct ChatBackend {
    id: &'static str,
    terms: &'static str,
}

impl ChatBackend {
    /// A chat backend for `id` whose terms forbid unattended use for the stated reason.
    pub fn new(id: &'static str, terms: &'static str) -> Self {
        Self { id, terms }
    }
}

impl ConversationBackend for ChatBackend {
    fn id(&self) -> &'static str {
        self.id
    }

    fn unattended_block(&self) -> Option<String> {
        Some(format!(
            "blocked by the provider's terms ({}): unattended chat and output capture are not permitted, so this task can only run with you sending the prompt and handing back the reply",
            self.terms
        ))
    }

    fn ready(&self) -> BoxFuture<Readiness> {
        Box::pin(async {
            Readiness {
                ready: true,
                detail: "interactive: a person sends the prompt and hands back the reply".into(),
            }
        })
    }

    fn run_turn(
        &self,
        mut req: TurnRequest,
        activity: ActivitySink,
        cancel: Arc<Notify>,
    ) -> BoxFuture<TurnOutcome> {
        Box::pin(async move {
            activity(
                "waiting",
                "waiting for the person to send the prompt and hand back the reply",
            );
            let deadline = tokio::time::sleep(req.timeout);
            tokio::pin!(deadline);
            tokio::select! {
                () = cancel.notified() => TurnOutcome::Cancelled,
                () = &mut deadline => TurnOutcome::TimedOut,
                reply = req.replies.next() => match reply {
                    Some(message) => TurnOutcome::Done { message, session: Some(format!("chat:{}", req.attempt)) },
                    None => TurnOutcome::Cancelled,
                },
            }
        })
    }
}
