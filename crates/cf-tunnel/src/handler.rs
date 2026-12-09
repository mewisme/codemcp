//! The injected in-process HTTP handler contract.

use crate::ingress::Route;
use bytes::Bytes;
use std::future::Future;
use std::pin::Pin;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// Future returned by a [`TunnelHttpHandler`].
pub type HandlerFuture = Pin<Box<dyn Future<Output = http::Response<Bytes>> + Send + 'static>>;

/// Serves HTTP requests that the Edge routed to the tunnel, entirely in memory.
///
/// The request carries the headers exactly as the Edge supplied them: every header, including `Host` and any
/// `Cf-*` header, is untrusted input and the handler must authenticate the caller itself. The tunnel never
/// authenticates callers and never dials the origin address a Dashboard route names.
pub trait TunnelHttpHandler: Send + Sync + 'static {
    /// Handles one request. The returned future is dropped when the Edge abandons the request or the tunnel shuts
    /// down. `ctx.cancel` fires at that moment too: it is for work the handler detached (a spawned task cannot
    /// observe the future being dropped) and never fires while the request is still wanted.
    fn handle(&self, req: http::Request<Bytes>, ctx: RequestContext) -> HandlerFuture;
}

/// Facts about the connection a request arrived on. These come from the tunnel, never from request headers.
#[derive(Debug, Clone)]
pub struct RequestContext {
    /// Tunnel the request arrived through (`None` for Quick Tunnels, which have no stable identity of their own).
    pub tunnel_id: Option<Uuid>,
    /// Index of the matched ingress rule (Quick Tunnels: 0).
    pub route_index: usize,
    /// The matched rule, sanitized (no origin credentials, paths or query).
    pub route: Route,
    /// Increases every time the connector (re)registers; lets the owner fence requests of an older session.
    pub session: u64,
    /// Fires when the Edge abandons the request or the tunnel stops.
    pub cancel: CancellationToken,
}
