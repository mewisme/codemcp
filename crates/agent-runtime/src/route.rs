//! What the loop talks to: a [`Route`] (client + label) handed out by a [`RouteSource`].

use std::sync::Arc;

use async_trait::async_trait;
use codemcp_llm_api::{ApiError, ModelClient};

use crate::pool::Lease;

/// Identifies where a request goes. Never contains a credential.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteLabel {
    /// Endpoint name.
    pub endpoint: String,
    /// Account label within the endpoint.
    pub account: String,
    /// Model id sent in the request.
    pub model: String,
    /// Reasoning effort configured for this route, if any.
    pub effort: Option<String>,
}

/// One usable target for model requests.
pub struct Route {
    /// Label reported through [`crate::RunSink::routed`].
    pub label: RouteLabel,
    /// Client to stream with.
    pub client: Arc<dyn ModelClient>,
    /// Input context window in tokens when known (enables proactive context elision).
    pub context_window: Option<u64>,
    /// Pool lease held while the request runs; the loop reports success or failure on it.
    pub lease: Option<Lease>,
}

impl Route {
    pub(crate) fn same_target(&self, other: &RouteLabel) -> bool {
        self.label.endpoint == other.endpoint
            && self.label.account == other.account
            && self.label.model == other.model
    }
}

/// Hands out routes. The loop asks [`RouteSource::first`] at the start of every model request
/// and [`RouteSource::next`] after a retryable failure of that request.
#[async_trait]
pub trait RouteSource: Send + Sync {
    /// The most preferred route available now, or `None` when there is none.
    async fn first(&self) -> Option<Route>;

    /// The route to retry on after `failed`, or `None` when nothing is left (the failure is
    /// then final). A source may return the same target again (for example a single
    /// candidate); the loop then backs off before retrying.
    async fn next(&self, failed: &ApiError) -> Option<Route>;
}

/// A source with exactly one route and no pool.
pub struct StaticRoute {
    label: RouteLabel,
    client: Arc<dyn ModelClient>,
    context_window: Option<u64>,
}

impl StaticRoute {
    /// A source that always returns this client.
    pub fn new(
        label: RouteLabel,
        client: Arc<dyn ModelClient>,
        context_window: Option<u64>,
    ) -> Self {
        Self {
            label,
            client,
            context_window,
        }
    }

    fn route(&self) -> Route {
        Route {
            label: self.label.clone(),
            client: self.client.clone(),
            context_window: self.context_window,
            lease: None,
        }
    }
}

#[async_trait]
impl RouteSource for StaticRoute {
    async fn first(&self) -> Option<Route> {
        Some(self.route())
    }

    async fn next(&self, _failed: &ApiError) -> Option<Route> {
        Some(self.route())
    }
}
