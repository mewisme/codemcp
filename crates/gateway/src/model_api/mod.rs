//! Model APIs: the endpoints the owner configured (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages),
//! their accounts, model lists and routing. Independent of what runs on them. Credentials live in memory only; the
//! editor keeps them in its secret storage and sends them for the destination they were typed for.

mod cache;
pub(crate) mod endpoints;
mod ipc;
mod secrets;
pub(crate) mod state;
pub mod store;
#[cfg(test)]
mod tests;
mod views;

use codemcp_protocol::ProtocolError;
use endpoints::{EndpointsDoc, FILE_VERSION};
use serde_json::Value;
use state::ModelEndpoints;
use std::path::Path;
use std::sync::Arc;
use store::StoreFault;

/// The model endpoints of this gateway.
pub struct ModelApiService {
    endpoints: Arc<ModelEndpoints>,
}

impl ModelApiService {
    /// Loads `<state>/model-api/endpoints.json`, adopting `<state>/managed/endpoints.json` of earlier releases once.
    /// Nothing is contacted. When the settings cannot be used the service has no endpoints and refuses every change.
    pub fn open(state_dir: &Path) -> Arc<Self> {
        let dir = state_dir.join("model-api");
        let adopted = adopt_endpoints(&state_dir.join("managed"), &dir);
        Arc::new(Self {
            endpoints: Arc::new(ModelEndpoints::open_after(&dir, adopted)),
        })
    }

    /// The endpoints and their live state.
    pub fn endpoints(&self) -> &Arc<ModelEndpoints> {
        &self.endpoints
    }

    /// Whether this service answers an owner request.
    pub fn answers(method: &str) -> bool {
        ipc::METHODS.contains(&method)
    }

    /// Runs one owner request (`model.*`, window only).
    pub async fn owner(&self, method: &str, payload: &Value) -> Result<Value, ProtocolError> {
        ipc::owner(&self.endpoints, method, payload).await
    }
}

fn adopt_endpoints(legacy_dir: &Path, dir: &Path) -> Result<(), StoreFault> {
    let target = dir.join("endpoints.json");
    let newest = u64::from(FILE_VERSION);
    // An adopted file no longer depends on the old one, whatever became of that.
    let old = store::read_json(&legacy_dir.join("endpoints.json"), newest).and_then(|v| {
        if let Some(v) = &v {
            EndpointsDoc::parse(v.clone())?;
        }
        Ok(v)
    });
    let legacy = match old {
        Ok(v) => v,
        Err(_) if store::adopt(&target, None, newest).is_ok() && target.exists() => None,
        Err(e) => return Err(e),
    };
    store::adopt(&target, legacy.as_ref(), newest)
}
