//! Ending the access of a client: its credential was revoked, or the owner turned off the way it came in.
//!
//! The local endpoint, the OpenAI tunnel and the Quick Tunnel authenticate every caller as one fixed principal, so the
//! next client to connect is indistinguishable from the previous one. What the owner allowed the previous one, and what
//! it still waits for or left running, must therefore end with the connection. A redial or a reconnect of the same tunnel
//! ends nothing.
//!
//! The end reaches a call through its stop token ([`crate::calls`]), which fires for every call in progress and stays
//! fired; [`Hub::admitted`] is where a call that waited is asked for the last time.

use crate::calls::{Worker, cancelled_before_it_ran};
use crate::hub::Hub;
use codemcp_mcp::CallCtx;
use codemcp_protocol::{Category, ProtocolError};
use codemcp_upstream::CancellationToken;
use std::sync::Arc;

/// A way in that the owner can turn off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Ingress {
    Local,
    OpenAi,
    Named,
    Quick,
}

impl Ingress {
    /// The transport its calls carry.
    pub(crate) fn transport(self) -> &'static str {
        match self {
            Self::Local => "local-http",
            Self::OpenAi => "openai-tunnel",
            Self::Named => "cloudflare-named",
            Self::Quick => "cloudflare-quick",
        }
    }

    /// The principals that exist only on this ingress. What is recorded without a transport (an MCP session, a process)
    /// is known by them; a managed token used here is a credential of its own and keeps what it started.
    pub(crate) fn principals(self) -> Worker {
        match self {
            // With a token and without one.
            Self::Local => Worker::Prefix("local-".to_owned()),
            Self::OpenAi => Worker::Principal(crate::tunnel::OPENAI_PRINCIPAL.to_owned()),
            Self::Named => Worker::Prefix("access:".to_owned()),
            Self::Quick => Worker::Principal(crate::tokens::QUICK_PRINCIPAL.to_owned()),
        }
    }
}

impl Hub {
    /// Ends everything these callers hold: MCP sessions, session approvals, tickets, the subagents they started, calls in
    /// progress and what those left running.
    pub(crate) fn end_access(self: &Arc<Self>, who: Worker) {
        if let Ok(mcp) = self.mcp_server() {
            for owner in mcp.session_owners() {
                if who.owns_id(&owner) {
                    mcp.end_sessions_for(&owner);
                }
            }
        }
        self.grants.forget(&who);
        self.tickets.revoke(&who);
        self.subagents.end_access(&who);
        self.end_work(who);
    }

    /// The owner turned off, removed or replaced a way in.
    pub(crate) fn end_ingress(self: &Arc<Self>, ingress: Ingress) {
        self.end_access(Worker::Ingress(ingress));
    }

    /// Whether a call that waited after it was bound to `workspace` may still leave the gateway: with the token or grant
    /// it was admitted with, and not after its connection was turned off, its request cancelled or its cell ended. An
    /// approval never outlives any of them.
    pub(crate) fn admitted(
        &self,
        ctx: &CallCtx,
        category: Category,
        workspace: &str,
        stop: &CancellationToken,
    ) -> Result<(), ProtocolError> {
        self.authorize(ctx, category)?;
        if ctx.transport == "oauth" {
            self.recheck_oauth_grant(&ctx.caller, workspace)?;
        }
        if stop.is_cancelled() {
            return Err(cancelled_before_it_ran());
        }
        Ok(())
    }
}
