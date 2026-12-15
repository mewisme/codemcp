//! The live side of the model endpoints: clients built lazily from configuration and in-memory credentials, one key
//! pool per endpoint (its cooldown state survives edits that do not change what a request would send), the cache of
//! discovered models and the router built from the owner's policy.

use super::endpoints::{
    AccountDef, EndpointDef, EndpointsDoc, FamilyId, MAX_ENDPOINTS, ManualModel, PolicyDef,
};
use super::secrets::SecretStore;
use codemcp_agent_runtime::{
    AccountSpec, Clock, Endpoint, Health, KeyPool, PoolConfig, RouteRequest, Router, SystemClock,
    Workload,
};
use codemcp_llm_api::{
    AnthropicMessages, ApiError, CancellationToken, Config, ErrorClass, ModelClient, ModelInfo,
    OpenAiChat, OpenAiResponses, Secret,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};
use std::time::Duration;

/// Most models kept from one discovery.
const MAX_DISCOVERED: usize = 500;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Why a change was not made.
#[derive(Debug, PartialEq, Eq)]
pub enum EndpointError {
    /// The change is not valid; the text is for the owner.
    Invalid(String),
    /// The change was valid but could not be stored.
    Storage,
}

fn invalid<T>(m: &str) -> Result<T, EndpointError> {
    Err(EndpointError::Invalid(m.to_owned()))
}

fn is_loopback(url: &str) -> bool {
    match url::Url::parse(url)
        .ok()
        .and_then(|u| u.host().map(|h| h.to_owned()))
    {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// A client for one account of an endpoint.
pub fn build_client(
    def: &EndpointDef,
    key: Secret,
    headers: BTreeMap<String, Secret>,
) -> Result<Arc<dyn ModelClient>, ApiError> {
    let mut cfg = Config::new(def.base_url.clone(), key);
    cfg.headers = headers;
    cfg.timeout = Duration::from_millis(def.timeout_ms);
    cfg.api_version = def.anthropic_version.clone();
    // A proxy is never wanted between the gateway and a server on this machine.
    cfg.use_system_proxy = !is_loopback(&def.base_url);
    Ok(match def.family {
        FamilyId::OpenAiChat => Arc::new(OpenAiChat::new(cfg)?),
        FamilyId::OpenAiResponses => Arc::new(OpenAiResponses::new(cfg)?),
        FamilyId::Anthropic => Arc::new(AnthropicMessages::new(cfg)?),
    })
}

/// A short stable word for an error class.
pub fn class_name(c: &ErrorClass) -> &'static str {
    match c {
        ErrorClass::RateLimited { .. } => "rate_limited",
        ErrorClass::Auth => "auth",
        ErrorClass::PermissionDenied => "permission_denied",
        ErrorClass::NotFound => "not_found",
        ErrorClass::ContextLength => "context_length",
        ErrorClass::InvalidRequest => "invalid_request",
        ErrorClass::Overloaded => "overloaded",
        ErrorClass::Server => "server",
        ErrorClass::Network => "network",
        ErrorClass::Timeout => "timeout",
        ErrorClass::Cancelled => "cancelled",
        ErrorClass::Protocol => "protocol",
    }
}

type Clients = Vec<(String, Arc<dyn ModelClient>)>;

struct PoolEntry {
    fingerprint: Vec<u8>,
    pool: KeyPool,
    clients: Clients,
}

/// Endpoints, credentials and their live state.
pub struct ModelEndpoints {
    path: PathBuf,
    doc: RwLock<EndpointsDoc>,
    /// In-memory credentials.
    pub secrets: SecretStore,
    pools: Mutex<HashMap<String, PoolEntry>>,
    discovered: Mutex<HashMap<String, Vec<ModelInfo>>>,
    clock: Arc<dyn Clock>,
}

fn has_overrides(m: &ManualModel) -> bool {
    m.context_window.is_some()
        || m.max_output.is_some()
        || m.capabilities.tools.is_some()
        || m.capabilities.images.is_some()
        || m.capabilities.thinking.is_some()
}

fn apply_manual(info: &mut ModelInfo, m: &ManualModel) {
    if m.context_window.is_some() {
        info.context_window = m.context_window;
    }
    if m.max_output.is_some() {
        info.max_output = m.max_output;
    }
    if m.capabilities.tools.is_some() {
        info.capabilities.tools = m.capabilities.tools;
    }
    if m.capabilities.images.is_some() {
        info.capabilities.vision = m.capabilities.images;
    }
    if m.capabilities.thinking.is_some() {
        info.capabilities.thinking = m.capabilities.thinking;
    }
}

/// The models of an endpoint: discovered ones, the owner's manual entries and their overrides. No built-in table.
pub fn merge_models(def: &EndpointDef, discovered: &[ModelInfo]) -> Vec<(ModelInfo, &'static str)> {
    let mut out: Vec<(ModelInfo, &'static str)> = discovered
        .iter()
        .map(|m| (m.clone(), "discovered"))
        .collect();
    for man in &def.models {
        match out.iter_mut().find(|(m, _)| m.id == man.id) {
            Some((m, src)) => {
                if has_overrides(man) {
                    apply_manual(m, man);
                    *src = "override";
                }
            }
            None => {
                let mut m = ModelInfo::manual(man.id.clone());
                apply_manual(&mut m, man);
                out.push((m, "manual"));
            }
        }
    }
    out
}

impl ModelEndpoints {
    /// Opens the endpoint file in `dir`.
    pub fn open(dir: &Path) -> Self {
        Self::with_clock(dir, Arc::new(SystemClock))
    }

    fn with_clock(dir: &Path, clock: Arc<dyn Clock>) -> Self {
        let path = dir.join("endpoints.json");
        Self {
            doc: RwLock::new(EndpointsDoc::load(&path)),
            path,
            secrets: SecretStore::default(),
            pools: Mutex::default(),
            discovered: Mutex::default(),
            clock,
        }
    }

    /// A copy of the document.
    pub fn doc(&self) -> EndpointsDoc {
        self.doc
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn commit(&self, next: EndpointsDoc) -> Result<(), EndpointError> {
        next.save(&self.path).map_err(|_| EndpointError::Storage)?;
        *self.doc.write().unwrap_or_else(PoisonError::into_inner) = next;
        Ok(())
    }

    /// Adds or replaces an endpoint. Credentials of accounts and headers that no longer exist are forgotten.
    pub fn upsert(&self, def: EndpointDef) -> Result<(), EndpointError> {
        let def = def.validated().map_err(EndpointError::Invalid)?;
        let mut doc = self.doc();
        let old = doc.endpoint(&def.id).cloned();
        match doc.endpoints.iter_mut().find(|e| e.id == def.id) {
            Some(slot) => *slot = def.clone(),
            None => {
                if doc.endpoints.len() >= MAX_ENDPOINTS {
                    return invalid("too many endpoints");
                }
                doc.endpoints.push(def.clone());
            }
        }
        self.commit(doc)?;
        let labels: Vec<&str> = def.accounts.iter().map(|a| a.label.as_str()).collect();
        self.secrets.retain_accounts(&def.id, &labels);
        let names: Vec<String> = def.headers.iter().map(|h| h.name.clone()).collect();
        self.secrets.retain_headers(&def.id, &names);
        if old.is_some_and(|o| o.base_url != def.base_url || o.family != def.family) {
            lock(&self.discovered).remove(&def.id);
        }
        Ok(())
    }

    /// Removes an endpoint, its credentials and the routing entries that named it.
    pub fn remove(&self, id: &str) -> Result<(), EndpointError> {
        let mut doc = self.doc();
        let before = doc.endpoints.len();
        doc.endpoints.retain(|e| e.id != id);
        if doc.endpoints.len() == before {
            return invalid("no such endpoint");
        }
        for refs in doc.policy.workloads.values_mut() {
            refs.retain(|r| r.endpoint != id);
        }
        doc.policy.workloads.retain(|_, refs| !refs.is_empty());
        self.commit(doc)?;
        self.secrets.remove_endpoint(id);
        lock(&self.pools).remove(id);
        lock(&self.discovered).remove(id);
        Ok(())
    }

    /// Replaces the routing policy.
    pub fn set_policy(&self, policy: PolicyDef) -> Result<(), EndpointError> {
        let mut doc = self.doc();
        let ids: Vec<String> = doc.endpoints.iter().map(|e| e.id.clone()).collect();
        doc.policy = policy
            .validated(|id| ids.iter().any(|i| i == id))
            .map_err(EndpointError::Invalid)?;
        self.commit(doc)
    }

    fn find(&self, id: &str) -> Result<EndpointDef, EndpointError> {
        match self.doc().endpoint(id) {
            Some(e) => Ok(e.clone()),
            None => invalid("no such endpoint"),
        }
    }

    /// Stores the key of an account.
    pub fn set_credential(
        &self,
        endpoint: &str,
        account: &str,
        key: Secret,
    ) -> Result<(), EndpointError> {
        let def = self.find(endpoint)?;
        if !def.accounts.iter().any(|a| a.label == account) {
            return invalid("no such account");
        }
        self.secrets.set_key(endpoint, account, key);
        Ok(())
    }

    /// Forgets the key of an account.
    pub fn clear_credential(&self, endpoint: &str, account: &str) -> Result<(), EndpointError> {
        let def = self.find(endpoint)?;
        if !def.accounts.iter().any(|a| a.label == account) {
            return invalid("no such account");
        }
        self.secrets.clear_key(endpoint, account);
        Ok(())
    }

    /// Stores the value of a configured header.
    pub fn set_header(
        &self,
        endpoint: &str,
        name: &str,
        value: Secret,
    ) -> Result<(), EndpointError> {
        let def = self.find(endpoint)?;
        if !def
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case(name))
        {
            return invalid("no such header");
        }
        self.secrets.set_header(endpoint, name, value);
        Ok(())
    }

    /// Forgets the value of a header.
    pub fn clear_header(&self, endpoint: &str, name: &str) -> Result<(), EndpointError> {
        let def = self.find(endpoint)?;
        if !def
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case(name))
        {
            return invalid("no such header");
        }
        self.secrets.clear_header(endpoint, name);
        Ok(())
    }

    fn keyed<'a>(&self, def: &'a EndpointDef) -> Vec<&'a AccountDef> {
        def.accounts
            .iter()
            .filter(|a| self.secrets.has_key(&def.id, &a.label))
            .collect()
    }

    /// Hash of everything a request would send: a pool is rebuilt only when this changes.
    fn fingerprint(&self, def: &EndpointDef) -> Vec<u8> {
        let mut h = Sha256::new();
        let mut part = |s: &str| {
            h.update(s.len().to_le_bytes());
            h.update(s.as_bytes());
        };
        part(&def.base_url);
        part(&format!(
            "{:?}|{}|{:?}",
            def.family, def.timeout_ms, def.anthropic_version
        ));
        let headers = self
            .secrets
            .header_values(&def.id, def.headers.iter().map(|x| x.name.as_str()));
        for (name, (_, rev)) in &headers {
            part(name);
            part(&rev.to_string());
        }
        for a in self.keyed(def) {
            part(&a.label);
            part(&a.max_concurrent.to_string());
            part(
                &self
                    .secrets
                    .key_revision(&def.id, &a.label)
                    .unwrap_or(0)
                    .to_string(),
            );
        }
        h.finalize().to_vec()
    }

    /// The pool and clients of an endpoint, `None` while no account has a key.
    fn entry(&self, def: &EndpointDef) -> Option<(KeyPool, Clients)> {
        let fp = self.fingerprint(def);
        let mut pools = lock(&self.pools);
        if let Some(e) = pools.get(&def.id)
            && e.fingerprint == fp
        {
            return Some((e.pool.clone(), e.clients.clone()));
        }
        let headers: BTreeMap<String, Secret> = self
            .secrets
            .header_values(&def.id, def.headers.iter().map(|x| x.name.as_str()))
            .into_iter()
            .map(|(n, (v, _))| (n, v))
            .collect();
        let mut specs = Vec::new();
        let mut clients: Clients = Vec::new();
        for a in self.keyed(def) {
            let Some(key) = self.secrets.key(&def.id, &a.label) else {
                continue;
            };
            let Ok(client) = build_client(def, key, headers.clone()) else {
                continue;
            };
            specs.push(AccountSpec::new(
                a.label.clone(),
                client.clone(),
                a.max_concurrent,
            ));
            clients.push((a.label.clone(), client));
        }
        if specs.is_empty() {
            pools.remove(&def.id);
            return None;
        }
        let pool = KeyPool::new(specs, PoolConfig::default(), self.clock.clone());
        pools.insert(
            def.id.clone(),
            PoolEntry {
                fingerprint: fp,
                pool: pool.clone(),
                clients: clients.clone(),
            },
        );
        Some((pool, clients))
    }

    /// The models of an endpoint as routing sees them.
    pub fn models(&self, def: &EndpointDef) -> Vec<(ModelInfo, &'static str)> {
        let found = lock(&self.discovered)
            .get(&def.id)
            .cloned()
            .unwrap_or_default();
        merge_models(def, &found)
    }

    /// A router over the endpoints that have a credential and the owner's policy.
    pub fn router(&self) -> Router {
        let doc = self.doc();
        let mut router = Router::new(doc.policy.to_policy());
        for def in &doc.endpoints {
            if let Some((pool, _)) = self.entry(def) {
                let models = self.models(def).into_iter().map(|(m, _)| m).collect();
                router = router.with_endpoint(def.id.clone(), Endpoint { pool, models });
            }
        }
        router
    }

    /// Requests that may run at once: the accounts that have a key and are not disabled.
    pub fn capacity(&self) -> usize {
        let doc = self.doc();
        let mut total = 0;
        for def in &doc.endpoints {
            let Some((pool, _)) = self.entry(def) else {
                continue;
            };
            for st in pool.statuses() {
                if !matches!(st.health, Health::Disabled(_))
                    && let Some(a) = def.accounts.iter().find(|a| a.label == st.label)
                {
                    total += a.max_concurrent;
                }
            }
        }
        total
    }

    /// At least one account of some endpoint has a key.
    pub fn has_credential(&self) -> bool {
        let doc = self.doc();
        doc.endpoints.iter().any(|d| !self.keyed(d).is_empty())
    }

    /// Whether some workload resolves to at least one candidate (no network).
    pub fn routable(&self) -> bool {
        let router = self.router();
        [
            Workload::Light,
            Workload::Coding,
            Workload::Reasoning,
            Workload::Multimodal,
        ]
        .into_iter()
        .any(|workload| {
            router
                .plan(&RouteRequest {
                    explicit: None,
                    workload,
                    needs_tools: true,
                    needs_images: false,
                })
                .is_ok()
        })
    }

    /// A client of the endpoint: the named account, or the first one that has a key.
    fn client(
        &self,
        def: &EndpointDef,
        account: Option<&str>,
    ) -> Result<Arc<dyn ModelClient>, EndpointError> {
        let Some((_, clients)) = self.entry(def) else {
            return invalid("no account of this endpoint has a credential");
        };
        match account {
            Some(a) => clients
                .into_iter()
                .find(|(l, _)| l == a)
                .map(|(_, c)| c)
                .ok_or(EndpointError::Invalid(
                    "that account has no credential".to_owned(),
                )),
            None => clients
                .into_iter()
                .next()
                .map(|(_, c)| c)
                .ok_or(EndpointError::Invalid("no credential".to_owned())),
        }
    }

    /// Lists the models of an endpoint (one request), without keeping anything.
    pub async fn test(
        &self,
        id: &str,
        account: Option<&str>,
    ) -> Result<Result<usize, ApiError>, EndpointError> {
        let def = self.find(id)?;
        let client = self.client(&def, account)?;
        Ok(client
            .list_models(&CancellationToken::new())
            .await
            .map(|m| m.len()))
    }

    /// Refreshes the model cache of an endpoint.
    pub async fn discover(&self, id: &str) -> Result<Result<(), ApiError>, EndpointError> {
        let def = self.find(id)?;
        let client = self.client(&def, None)?;
        Ok(client
            .list_models(&CancellationToken::new())
            .await
            .map(|mut m| {
                m.truncate(MAX_DISCOVERED);
                lock(&self.discovered).insert(def.id.clone(), m);
            }))
    }

    fn health_view(&self, def: &EndpointDef) -> HashMap<String, Value> {
        let mut out = HashMap::new();
        let Some((pool, _)) = self.entry(def) else {
            return out;
        };
        let now = self.clock.now();
        let epoch = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0));
        for st in pool.statuses() {
            let v = match &st.health {
                Health::Healthy => json!({"state": "healthy", "inFlight": st.in_flight}),
                Health::Cooling { until } => {
                    let left = until.saturating_duration_since(now);
                    let ms = u64::try_from(left.as_millis()).unwrap_or(0);
                    json!({"state": "cooling", "until": epoch.saturating_add(ms), "inFlight": st.in_flight})
                }
                Health::Disabled(why) => {
                    json!({"state": "disabled", "reason": why, "inFlight": st.in_flight})
                }
            };
            out.insert(st.label, v);
        }
        out
    }

    /// `managed.endpoint.list`'s endpoints: never a credential, only whether there is one.
    pub fn endpoints_view(&self) -> Vec<Value> {
        let doc = self.doc();
        doc.endpoints
            .iter()
            .map(|def| {
                let health = self.health_view(def);
                json!({
                    "id": def.id,
                    "label": def.label,
                    "family": def.family,
                    "baseUrl": def.base_url,
                    "headers": def.headers.iter().map(|h| json!({
                        "name": h.name,
                        "hasSecret": self.secrets.has_header(&def.id, &h.name),
                    })).collect::<Vec<_>>(),
                    "accounts": def.accounts.iter().map(|a| {
                        let has_key = self.secrets.has_key(&def.id, &a.label);
                        let h = health.get(&a.label).cloned().unwrap_or_else(|| {
                            json!({"state": if has_key { "healthy" } else { "nokey" }, "inFlight": 0})
                        });
                        json!({"label": a.label, "maxConcurrent": a.max_concurrent, "hasKey": has_key, "health": h})
                    }).collect::<Vec<_>>(),
                    "models": self.models(def).iter().map(|(m, source)| json!({
                        "id": m.id,
                        "source": source,
                        "contextWindow": m.context_window,
                        "maxOutput": m.max_output,
                        "capabilities": {
                            "tools": m.capabilities.tools,
                            "images": m.capabilities.vision,
                            "thinking": m.capabilities.thinking,
                        },
                    })).collect::<Vec<_>>(),
                    "timeoutMs": def.timeout_ms,
                })
            })
            .collect()
    }

    /// A summary for `managed.status`: per endpoint how many accounts are usable, cooling, disabled or without a key.
    pub fn health_summary(&self) -> Vec<Value> {
        self.endpoints_view()
            .into_iter()
            .map(|e| {
                let count = |state: &str| {
                    e["accounts"].as_array().map_or(0, |l| {
                        l.iter().filter(|a| a["health"]["state"] == state).count()
                    })
                };
                json!({
                    "id": e["id"],
                    "label": e["label"],
                    "healthy": count("healthy"),
                    "cooling": count("cooling"),
                    "disabled": count("disabled"),
                    "noKey": count("nokey"),
                })
            })
            .collect()
    }

    /// The pool of an endpoint (tests look at its health).
    #[cfg(test)]
    pub fn pool(&self, id: &str) -> Option<KeyPool> {
        let def = self.find(id).ok()?;
        self.entry(&def).map(|(p, _)| p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codemcp_agent_runtime::ManualClock;
    use serde_json::json;

    fn def(label: &str) -> EndpointDef {
        serde_json::from_value::<EndpointDef>(json!({
            "id": "main", "label": label, "family": "openai-chat",
            "baseUrl": "http://127.0.0.1:9/v1",
            "headers": [{"name": "x-org"}],
            "accounts": [{"label": "a", "maxConcurrent": 2}, {"label": "b", "maxConcurrent": 3}],
            "models": [{"id": "m1", "capabilities": {"tools": false}}, {"id": "manual-only", "contextWindow": 1000}],
        }))
        .unwrap()
    }

    fn state(name: &str) -> (ModelEndpoints, PathBuf) {
        let dir = std::env::temp_dir().join(format!("codemcp-state-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        (
            ModelEndpoints::with_clock(&dir, Arc::new(ManualClock::new())),
            dir,
        )
    }

    #[tokio::test]
    async fn cooldown_survives_edits_that_do_not_change_what_a_request_sends() {
        let (s, dir) = state("cooldown");
        s.upsert(def("Main")).unwrap();
        s.set_credential("main", "a", Secret::new("k1")).unwrap();
        let lease = s.pool("main").unwrap().acquire().await.unwrap();
        lease.failure(&ApiError::new(
            ErrorClass::RateLimited {
                retry_after: Some(Duration::from_secs(60)),
            },
            "slow",
        ));
        let cooling = |s: &ModelEndpoints| {
            s.pool("main")
                .unwrap()
                .statuses()
                .iter()
                .any(|st| matches!(st.health, Health::Cooling { .. }))
        };
        assert!(cooling(&s));
        // A label edit and a model edit keep the pool, and with it the cooldown.
        let mut edited = def("Renamed");
        edited.models.clear();
        s.upsert(edited).unwrap();
        assert!(cooling(&s));
        // A new key for the account changes what a request sends: the pool starts fresh.
        s.set_credential("main", "a", Secret::new("k2")).unwrap();
        assert!(!cooling(&s));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn views_show_whether_a_secret_exists_and_never_the_secret() {
        let (s, dir) = state("view");
        s.upsert(def("Main")).unwrap();
        s.set_credential("main", "a", Secret::new("sk-top-secret"))
            .unwrap();
        s.set_header("main", "X-Org", Secret::new("org-secret"))
            .unwrap();
        let text = serde_json::to_string(&s.endpoints_view()).unwrap();
        assert!(!text.contains("secret"));
        let v = &s.endpoints_view()[0];
        assert_eq!(v["accounts"][0]["hasKey"], true);
        assert_eq!(v["accounts"][1]["hasKey"], false);
        assert_eq!(v["accounts"][1]["health"]["state"], "nokey");
        assert_eq!(v["headers"][0]["hasSecret"], true);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn capacity_counts_the_accounts_that_have_a_key() {
        let (s, dir) = state("capacity");
        s.upsert(def("Main")).unwrap();
        assert_eq!(s.capacity(), 0);
        assert!(!s.has_credential());
        s.set_credential("main", "a", Secret::new("k")).unwrap();
        assert_eq!(s.capacity(), 2);
        s.set_credential("main", "b", Secret::new("k")).unwrap();
        assert_eq!(s.capacity(), 5);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn models_merge_discovered_manual_and_overrides_with_their_source() {
        let d = def("Main");
        let found = vec![ModelInfo::manual("m1"), ModelInfo::manual("m2")];
        let merged = merge_models(&d, &found);
        let get = |id: &str| merged.iter().find(|(m, _)| m.id == id).unwrap();
        assert_eq!(get("m1").1, "override");
        assert_eq!(get("m1").0.capabilities.tools, Some(false));
        assert_eq!(get("m2").1, "discovered");
        assert_eq!(get("manual-only").1, "manual");
        assert_eq!(get("manual-only").0.context_window, Some(1000));
    }

    #[test]
    fn removing_an_endpoint_drops_its_routing_credentials_and_models() {
        let (s, dir) = state("remove");
        s.upsert(def("Main")).unwrap();
        s.set_credential("main", "a", Secret::new("k")).unwrap();
        s.set_policy(
            serde_json::from_value(
                json!({"workloads": {"coding": [{"endpoint": "main", "model": "manual-only"}]}}),
            )
            .unwrap(),
        )
        .unwrap();
        assert!(s.routable());
        s.remove("main").unwrap();
        assert!(s.doc().policy.workloads.is_empty());
        assert!(!s.secrets.has_key("main", "a"));
        assert!(!s.routable());
        assert_eq!(
            s.remove("main"),
            Err(EndpointError::Invalid("no such endpoint".to_owned()))
        );
        // The change was stored.
        assert!(
            EndpointsDoc::load(&dir.join("endpoints.json"))
                .endpoints
                .is_empty()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_credential_of_an_unknown_account_is_refused() {
        let (s, dir) = state("unknown");
        s.upsert(def("Main")).unwrap();
        assert!(s.set_credential("main", "zzz", Secret::new("k")).is_err());
        assert!(s.set_credential("none", "a", Secret::new("k")).is_err());
        assert!(
            s.set_header("main", "authorization", Secret::new("k"))
                .is_err()
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
