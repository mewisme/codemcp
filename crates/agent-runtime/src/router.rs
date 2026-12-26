//! Owner policy to ordered candidates, and the [`RouteSource`] that walks them.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use codemcp_llm_api::{ApiError, ModelInfo};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::pool::KeyPool;
use crate::route::{Route, RouteLabel, RouteSource};

/// What a run needs a model for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Workload {
    /// Cheap, quick tasks.
    Light,
    /// Code changes.
    Coding,
    /// Hard reasoning.
    Reasoning,
    /// Work with images.
    Multimodal,
}

impl Workload {
    fn name(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Coding => "coding",
            Self::Reasoning => "reasoning",
            Self::Multimodal => "multimodal",
        }
    }
}

/// An owner-chosen model on a named endpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelRef {
    /// Endpoint name.
    pub endpoint: String,
    /// Model id (whatever the endpoint accepts).
    pub model: String,
    /// Reasoning effort for this model; `default_effort` applies when unset. It is sent only when the model lists it.
    #[serde(default)]
    pub effort: Option<String>,
}

/// Owner routing configuration. There is no built-in model table: an empty policy routes
/// nothing.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ModelPolicy {
    /// Ordered preference list per workload.
    #[serde(default)]
    pub workloads: BTreeMap<Workload, Vec<ModelRef>>,
    /// Effort used when a [`ModelRef`] has none.
    #[serde(default)]
    pub default_effort: Option<String>,
}

/// What a run asks the router for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteRequest {
    /// A model the caller named; wins over the workload mapping and is never substituted.
    pub explicit: Option<ModelRef>,
    /// Workload class.
    pub workload: Workload,
    /// The run offers tools.
    pub needs_tools: bool,
    /// The run sends images.
    pub needs_images: bool,
    /// Effort the caller asked for; wins over the effort of the route and the policy default.
    pub effort: Option<String>,
}

/// Which accounts of an endpoint may be used for a model: `None` means any, an empty list means none.
pub type Access = Arc<dyn Fn(&str) -> Option<Vec<String>> + Send + Sync>;

/// The effort to send for `model` when `requested` is asked for: only a level the model is known to list.
/// Unknown models and unknown levels get none, so the provider decides.
pub fn effective_effort(model: Option<&ModelInfo>, requested: Option<&str>) -> Option<String> {
    let caps = &model?.capabilities;
    let wanted = requested?;
    (caps.effort != Some(false)
        && caps
            .effort_levels
            .as_ref()
            .is_some_and(|l| l.iter().any(|x| x == wanted)))
    .then(|| wanted.to_owned())
}

/// A configured endpoint: its account pool and the models it is known to offer.
#[derive(Clone)]
pub struct Endpoint {
    /// Accounts.
    pub pool: KeyPool,
    /// Discovered or manually entered models; a model missing here is still routable with
    /// unknown capabilities.
    pub models: Vec<ModelInfo>,
}

/// One routable (endpoint, model) choice.
#[derive(Debug, Clone)]
pub struct Candidate {
    /// Endpoint name.
    pub endpoint: String,
    /// Model id.
    pub model: String,
    /// Effort for this candidate.
    pub effort: Option<String>,
    /// The endpoint's pool.
    pub pool: KeyPool,
    /// The accounts that may serve this model; `None` for any.
    pub accounts: Option<Vec<String>>,
    /// Context window when known.
    pub context_window: Option<u64>,
}

/// Why nothing matched.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum RouteError {
    /// No candidate survived; `reason` lists what was skipped and why.
    #[error("no route: {reason}")]
    NoRoute {
        /// Human readable explanation.
        reason: String,
    },
}

/// Turns the policy and the live endpoints into candidates.
pub struct Router {
    policy: ModelPolicy,
    endpoints: HashMap<String, Endpoint>,
    access: HashMap<String, Access>,
}

impl Router {
    /// A router with no endpoints.
    pub fn new(policy: ModelPolicy) -> Self {
        Self {
            policy,
            endpoints: HashMap::new(),
            access: HashMap::new(),
        }
    }

    /// Restrict which accounts of `name` may serve each model.
    pub fn with_access(mut self, name: impl Into<String>, access: Access) -> Self {
        self.access.insert(name.into(), access);
        self
    }

    /// Register (or replace) an endpoint.
    pub fn with_endpoint(mut self, name: impl Into<String>, endpoint: Endpoint) -> Self {
        self.endpoints.insert(name.into(), endpoint);
        self
    }

    /// Candidates in preference order. Filtering uses known capabilities only: a known
    /// `false` for tools or vision excludes, `None` does not. Endpoints that are not
    /// configured or whose pool is fully disabled are skipped.
    pub fn plan(&self, req: &RouteRequest) -> Result<Vec<Candidate>, RouteError> {
        let (refs, origin): (Vec<&ModelRef>, String) = match &req.explicit {
            Some(m) => (vec![m], "explicit model".into()),
            None => match self.policy.workloads.get(&req.workload) {
                Some(l) if !l.is_empty() => (l.iter().collect(), req.workload.name().into()),
                _ => {
                    return Err(RouteError::NoRoute {
                        reason: format!(
                            "no models configured for workload {}",
                            req.workload.name()
                        ),
                    });
                }
            },
        };
        let mut out = Vec::new();
        let mut skipped = Vec::new();
        for r in refs {
            let who = format!("{}/{}", r.endpoint, r.model);
            let Some(ep) = self.endpoints.get(&r.endpoint) else {
                skipped.push(format!("{who}: endpoint is not configured"));
                continue;
            };
            if ep.pool.is_fully_disabled() {
                skipped.push(format!("{who}: every account is disabled"));
                continue;
            }
            let accounts = self.access.get(&r.endpoint).and_then(|a| a(&r.model));
            if accounts.as_ref().is_some_and(Vec::is_empty) {
                skipped.push(format!("{who}: no account has access to this model"));
                continue;
            }
            let info = ep.models.iter().find(|m| m.id == r.model);
            if let Some(info) = info {
                if req.needs_tools && info.capabilities.tools == Some(false) {
                    skipped.push(format!("{who}: model does not support tools"));
                    continue;
                }
                if req.needs_images && info.capabilities.vision == Some(false) {
                    skipped.push(format!("{who}: model does not accept images"));
                    continue;
                }
            }
            out.push(Candidate {
                endpoint: r.endpoint.clone(),
                model: r.model.clone(),
                effort: effective_effort(
                    info,
                    req.effort
                        .as_deref()
                        .or(r.effort.as_deref())
                        .or(self.policy.default_effort.as_deref()),
                ),
                pool: ep.pool.clone(),
                accounts,
                context_window: info.and_then(|i| i.context_window),
            });
        }
        if out.is_empty() {
            return Err(RouteError::NoRoute {
                reason: format!("{origin}: {}", skipped.join("; ")),
            });
        }
        Ok(out)
    }

    /// [`Router::plan`] wrapped in a [`RouteSource`].
    pub fn source(&self, req: &RouteRequest) -> Result<CandidateSource, RouteError> {
        Ok(CandidateSource::new(self.plan(req)?))
    }
}

/// A [`RouteSource`] over an ordered candidate list. `first` starts at the best candidate;
/// `next` moves to the following one and wraps around, so a lone candidate is retried. A
/// candidate whose pool cannot lease an account (all cooling, all disabled, none) is skipped.
pub struct CandidateSource {
    candidates: Vec<Candidate>,
    cursor: Mutex<usize>,
}

impl CandidateSource {
    /// A source over `candidates` (order = preference).
    pub fn new(candidates: Vec<Candidate>) -> Self {
        Self {
            candidates,
            cursor: Mutex::new(0),
        }
    }

    async fn from(&self, start: usize) -> Option<Route> {
        let n = self.candidates.len();
        for step in 0..n {
            let i = (start + step) % n;
            let c = &self.candidates[i];
            let allowed = |label: &str| {
                c.accounts
                    .as_ref()
                    .is_none_or(|a| a.iter().any(|x| x == label))
            };
            let Ok(lease) = c.pool.acquire_where(allowed).await else {
                continue;
            };
            *self.cursor.lock().unwrap_or_else(|e| e.into_inner()) = i;
            return Some(Route {
                label: RouteLabel {
                    endpoint: c.endpoint.clone(),
                    account: lease.label().to_owned(),
                    model: c.model.clone(),
                    effort: c.effort.clone(),
                },
                client: lease.client(),
                context_window: c.context_window,
                lease: Some(lease),
            });
        }
        None
    }
}

#[async_trait]
impl RouteSource for CandidateSource {
    async fn first(&self) -> Option<Route> {
        self.from(0).await
    }

    async fn next(&self, _failed: &ApiError) -> Option<Route> {
        let cur = *self.cursor.lock().unwrap_or_else(|e| e.into_inner());
        self.from(cur + 1).await
    }
}
