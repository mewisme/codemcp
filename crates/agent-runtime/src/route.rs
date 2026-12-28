//! What the loop talks to: a [`Route`] (client + label) handed out by a [`RouteSource`].

use std::sync::Arc;
use std::time::Instant;

use async_trait::async_trait;
use codemcp_llm_api::{ApiError, ErrorClass, ModelClient};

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

impl RouteLabel {
    pub(crate) fn same_account(&self, other: &Self) -> bool {
        self.endpoint == other.endpoint && self.account == other.account
    }
}

/// One usable target for model requests.
pub struct Route {
    /// Label reported through [`crate::RunSink::routed`].
    pub label: RouteLabel,
    /// Client to stream with.
    pub client: Arc<dyn ModelClient>,
    /// Input context window in tokens when known (enables proactive context elision).
    pub context_window: Option<u64>,
    /// Largest output the model allows, when known.
    pub max_output: Option<u64>,
    /// Pool lease held while the request runs; the loop reports success or failure on it.
    pub lease: Option<Lease>,
}

impl Route {
    pub(crate) fn same_target(&self, other: &RouteLabel) -> bool {
        self.label.same_account(other) && self.label.model == other.model
    }
}

/// Why there is no route now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoRoute {
    /// Everything that could serve the run is rate limited. The loop waits and asks for the
    /// first route again.
    Cooling {
        /// When the first of them can be tried again.
        until: Instant,
        /// The rate limit it answered with.
        cause: ApiError,
    },
    /// Nothing is left for this run, with the refusal that is the reason when one is known.
    Exhausted(Option<ApiError>),
}

/// Whether a route that failed like this keeps failing until a person acts, so only another one
/// can serve the run.
pub(crate) fn is_refusal(e: &ApiError) -> bool {
    match e.class {
        ErrorClass::Auth | ErrorClass::PermissionDenied | ErrorClass::NotFound => true,
        // A quota or spending limit.
        ErrorClass::RateLimited { .. } => !e.retryable,
        _ => false,
    }
}

/// Hands out routes. The loop asks [`RouteSource::first`] at the start of every model request
/// and [`RouteSource::next`] after a failure of that request that another route, or the same
/// one later, may not have.
#[async_trait]
pub trait RouteSource: Send + Sync {
    /// The most preferred route available now.
    async fn first(&self) -> Result<Route, NoRoute>;

    /// The route to go on with after `failed`. A source may return the same target again (for
    /// example a single candidate): the loop then backs off before a retry, and takes a refusal
    /// as final.
    async fn next(&self, failed: &ApiError) -> Result<Route, NoRoute>;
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
            max_output: None,
            lease: None,
        }
    }
}

#[async_trait]
impl RouteSource for StaticRoute {
    async fn first(&self) -> Result<Route, NoRoute> {
        Ok(self.route())
    }

    async fn next(&self, _failed: &ApiError) -> Result<Route, NoRoute> {
        Ok(self.route())
    }
}
