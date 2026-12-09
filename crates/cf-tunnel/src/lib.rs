//! Embedded Cloudflare Tunnel connector.
//!
//! A pure-Rust client for Cloudflare's tunnel Edge protocol (QUIC, Cap'n Proto control RPC, per-request streams).
//! It never spawns a process and never listens on or dials a local origin: every HTTP request that the Edge routes
//! to the tunnel is handed to an injected in-process [`TunnelHttpHandler`].
//!
//! The wire format follows the open-source `cloudflared` implementation (Apache-2.0, see `NOTICE-cloudflared.md`).
//! Connector credentials authenticate this connector to the Edge; they never authenticate the callers whose
//! requests arrive through it. That is the handler's job.
//!
//! Only QUIC is implemented. When UDP is blocked the connector reports `retrying` with a sanitized reason and never
//! reports a usable route.

mod client;
mod edge;
mod handler;
mod ingress;
mod quick;
mod rpc;
mod stream;
mod token;

#[cfg(any(test, feature = "mock-edge"))]
pub mod mock_edge;

#[allow(clippy::all, missing_docs, unused, clippy::pedantic)]
#[path = "schema/tunnelrpc_capnp.rs"]
mod tunnelrpc_capnp;

#[allow(clippy::all, missing_docs, unused, clippy::pedantic)]
#[path = "schema/quic_metadata_protocol_capnp.rs"]
mod quic_metadata_protocol_capnp;

pub use client::{
    EdgeOverride, TunnelClient, TunnelConfig, TunnelError, TunnelHandle, TunnelMode, TunnelState,
    TunnelStatus, WaitError,
};
pub use handler::{HandlerFuture, RequestContext, TunnelHttpHandler};
pub use ingress::{ConfigRejection, Route, RouteService, RoutesSnapshot};
pub use quick::{QuickProvisionError, QuickTunnelInfo};
pub use token::{SecretString, TokenError, TokenInfo, parse_token};
