//! Serves gateway HTTP routers to a native Cloudflare tunnel, entirely in memory.
//!
//! The tunnel hands over `Request<Bytes>`; this adapter picks the router for the request's `Host` from the set the
//! owner configured (exact names only), runs it as a `tower::Service` (no listener, no origin address) and returns
//! the buffered response. The route table is the *only* thing that selects an authentication scheme: nothing in the
//! request (headers, path) can switch a request from one scheme to another, and a host that is not in the table is
//! refused before any router sees the request.

use crate::hub::Hub;
use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::StatusCode;
use bytes::Bytes;
use codemcp_cf_tunnel::{HandlerFuture, RequestContext, TunnelHttpHandler};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Weak;
use tower::ServiceExt;

/// Largest response the adapter buffers for the tunnel.
pub const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

/// Where requests for one hostname go.
pub enum RouteSource {
    /// A fixed router (Access-protected MCP, Quick Tunnel).
    Fixed(Router),
    /// The OAuth origin, looked up on every request so a reconfigured or stopped OAuth is picked up immediately.
    /// Requests are refused while OAuth is off or its public host no longer equals the route's host.
    OAuth(Weak<Hub>),
}

/// Host-keyed route table.
pub struct HostRoutes {
    routes: Vec<(String, RouteSource)>,
    /// Quick Tunnels: one router answers every host (it checks the assigned name itself).
    any: Option<Router>,
}

impl HostRoutes {
    /// Exact-host routes.
    pub fn new(routes: Vec<(String, RouteSource)>) -> Self {
        Self {
            routes: routes
                .into_iter()
                .map(|(h, s)| (h.to_ascii_lowercase(), s))
                .collect(),
            any: None,
        }
    }

    /// One router for every host.
    pub fn any(router: Router) -> Self {
        Self {
            routes: Vec::new(),
            any: Some(router),
        }
    }

    fn resolve(&self, host: &str) -> Option<Router> {
        if let Some(r) = &self.any {
            return Some(r.clone());
        }
        let (_, source) = self.routes.iter().find(|(h, _)| h == host)?;
        match source {
            RouteSource::Fixed(r) => Some(r.clone()),
            RouteSource::OAuth(hub) => {
                let (oauth_host, router) = hub.upgrade()?.oauth_manager()?.tunnel_route()?;
                (oauth_host == host).then_some(router)
            }
        }
    }
}

fn host_name(req: &http::Request<Bytes>) -> Option<String> {
    let h = req.headers().get(http::header::HOST)?.to_str().ok()?;
    let h = h
        .rsplit_once(':')
        .filter(|(_, p)| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        .map_or(h, |(n, _)| n);
    Some(h.to_ascii_lowercase())
}

/// Client address used only as a rate-limit key. Cloudflare sets `Cf-Connecting-Ip` itself at its edge; a caller
/// outside Cloudflare cannot reach the tunnel. It never selects an authentication scheme and falls back to loopback.
fn peer_of(req: &http::Request<Bytes>) -> SocketAddr {
    let ip = req
        .headers()
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<IpAddr>().ok())
        .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
    SocketAddr::new(ip, 0)
}

fn plain(status: StatusCode, message: &str) -> http::Response<Bytes> {
    let body = serde_json::json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32600, "message": message}});
    http::Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(Bytes::from(body.to_string()))
        .unwrap_or_default()
}

/// Runs `router` on `req` without a socket and buffers the answer.
pub async fn call(router: Router, req: http::Request<Bytes>) -> http::Response<Bytes> {
    let peer = peer_of(&req);
    let (parts, body) = req.into_parts();
    let mut request = http::Request::from_parts(parts, Body::from(body));
    request.extensions_mut().insert(ConnectInfo(peer));
    let response = match router.oneshot(request).await {
        Ok(r) => r,
        Err(never) => match never {},
    };
    let (parts, body) = response.into_parts();
    match axum::body::to_bytes(body, MAX_RESPONSE_BYTES).await {
        Ok(bytes) => http::Response::from_parts(parts, bytes),
        Err(_) => plain(StatusCode::BAD_GATEWAY, "response too large"),
    }
}

impl TunnelHttpHandler for HostRoutes {
    fn handle(&self, req: http::Request<Bytes>, _ctx: RequestContext) -> HandlerFuture {
        let router = host_name(&req).and_then(|h| self.resolve(&h));
        Box::pin(async move {
            match router {
                Some(r) => call(r, req).await,
                None => plain(StatusCode::FORBIDDEN, "forbidden host"),
            }
        })
    }
}
