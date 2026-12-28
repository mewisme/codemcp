//! The live side of the model endpoints: clients built lazily from configuration and in-memory credentials, one key
//! pool per endpoint (its cooldown state survives edits that do not change what a request would send), the model
//! lists of the accounts and the router built from the owner's policy.

use super::cache::{CacheKey, Flight, MetaCache, Outcome, Snapshot};
use super::endpoints::{
    AccountDef, EndpointDef, EndpointsDoc, FamilyId, MAX_ENDPOINTS, MAX_REFS, MAX_TEMPLATES,
    ManualModel, PolicyDef, RefDef, TemplateDef, creation_id, revision,
};
use super::secrets::{Destination, SecretStore};
use super::store::StoreFault;
use codemcp_agent_runtime::{
    Access, AccountSpec, Clock, Endpoint, Health, KeyPool, PoolConfig, RouteRequest, Router,
    SystemClock, Workload,
};
use codemcp_llm_api::{
    AnthropicMessages, ApiError, CancellationToken, Config, ErrorClass, ModelClient, ModelInfo,
    OpenAiChat, OpenAiResponses, Secret,
};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};
use std::time::Duration;

/// The kinds of work, under their names in the policy.
pub(super) const WORKLOADS: [(&str, Workload); 4] = [
    ("light", Workload::Light),
    ("coding", Workload::Coding),
    ("reasoning", Workload::Reasoning),
    ("multimodal", Workload::Multimodal),
];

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
    /// The routing was changed since the editor read it.
    Conflict,
    /// A secret was typed for an address or protocol the profile no longer has.
    Moved,
    /// The definition was changed since the writer read it.
    Stale,
    /// The stored settings could not be used; nothing may be written over them.
    Unavailable(StoreFault),
}

/// How a definition is written: as a new one, or over the one with the revision the writer read. A replacement never
/// creates, so a deleted definition stays deleted.
#[derive(Debug, Clone, Copy)]
pub enum Write<'a> {
    /// Refuses an id that exists.
    Create,
    /// Refuses a missing id and a definition that no longer has this revision.
    Replace(&'a str),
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

fn client_config(def: &EndpointDef, key: Secret, headers: BTreeMap<String, Secret>) -> Config {
    let mut cfg = Config::new(def.base_url.clone(), key);
    cfg.headers = headers;
    cfg.timeout = Duration::from_millis(def.timeout_ms);
    // A slow model may also be silent for as long as the owner lets it take to answer.
    cfg.idle_timeout = cfg.idle_timeout.max(cfg.timeout);
    cfg.api_version = def.anthropic_version.clone();
    // A proxy is never wanted between the gateway and a server on this machine.
    cfg.use_system_proxy = !is_loopback(&def.base_url);
    cfg
}

/// A client for one account of an endpoint.
pub fn build_client(
    def: &EndpointDef,
    key: Secret,
    headers: BTreeMap<String, Secret>,
) -> Result<Arc<dyn ModelClient>, ApiError> {
    let cfg = client_config(def, key, headers);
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
    /// What each account sends to be recognised: where it is unchanged, so is the account.
    sent: HashMap<String, CacheKey>,
    pool: KeyPool,
    clients: Clients,
}

/// Endpoints, credentials and their live state.
pub struct ModelEndpoints {
    path: PathBuf,
    /// Why the stored settings are not used. There are no endpoints then, and no change is accepted.
    fault: Option<StoreFault>,
    doc: RwLock<EndpointsDoc>,
    /// In-memory credentials.
    pub secrets: SecretStore,
    pools: Mutex<HashMap<String, PoolEntry>>,
    cache: MetaCache,
    /// Held while the document is read, changed and stored.
    edit: Mutex<()>,
    pub(super) clock: Arc<dyn Clock>,
}

fn has_overrides(m: &ManualModel) -> bool {
    m.context_window.is_some()
        || m.max_output.is_some()
        || m.capabilities.tools.is_some()
        || m.capabilities.images.is_some()
        || m.capabilities.thinking.is_some()
        || m.capabilities.effort_levels.is_some()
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
    if let Some(levels) = &m.capabilities.effort_levels {
        info.capabilities.effort = Some(!levels.is_empty());
        info.capabilities.effort_levels = Some(levels.clone());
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
    #[cfg(test)]
    pub fn open(dir: &Path) -> Self {
        Self::open_after(dir, Ok(()))
    }

    /// Opens the endpoint file in `dir` after `adopted`, the outcome of taking over the file of an earlier release.
    pub fn open_after(dir: &Path, adopted: Result<(), StoreFault>) -> Self {
        Self::build(dir, adopted, Arc::new(SystemClock))
    }

    #[cfg(test)]
    pub(super) fn with_clock(dir: &Path, clock: Arc<dyn Clock>) -> Self {
        Self::build(dir, Ok(()), clock)
    }

    fn build(dir: &Path, adopted: Result<(), StoreFault>, clock: Arc<dyn Clock>) -> Self {
        let path = dir.join("endpoints.json");
        let (doc, fault) = match adopted.and_then(|()| EndpointsDoc::read(&path)) {
            Ok(doc) => (doc, None),
            Err(f) => (EndpointsDoc::default(), Some(f)),
        };
        Self {
            doc: RwLock::new(doc),
            fault,
            path,
            secrets: SecretStore::default(),
            pools: Mutex::default(),
            cache: MetaCache::new(clock.clone()),
            edit: Mutex::default(),
            clock,
        }
    }

    /// Why the stored settings are not used, when they are not.
    pub fn fault(&self) -> Option<&StoreFault> {
        self.fault.as_ref()
    }

    /// A copy of the document.
    pub fn doc(&self) -> EndpointsDoc {
        self.doc
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Stores and adopts the document; the caller holds `edit`.
    fn commit(&self, mut next: EndpointsDoc) -> Result<(), EndpointError> {
        if let Some(f) = &self.fault {
            return Err(EndpointError::Unavailable(f.clone()));
        }
        {
            let now = self.doc.read().unwrap_or_else(PoisonError::into_inner);
            next.revision = now.revision + u64::from(now.policy != next.policy);
        }
        next.save(&self.path).map_err(|_| EndpointError::Storage)?;
        *self.doc.write().unwrap_or_else(PoisonError::into_inner) = next;
        Ok(())
    }

    /// Adds or replaces an endpoint. Credentials of accounts and headers that no longer exist are forgotten, and all
    /// of them when the destination or the protocol changes: a key is never sent somewhere it was not given for.
    /// `template` is recorded on a new profile as it is now.
    pub fn upsert(
        &self,
        def: EndpointDef,
        write: Write<'_>,
        template: Option<&str>,
    ) -> Result<(), EndpointError> {
        let mut def = def.validated().map_err(EndpointError::Invalid)?;
        let _edit = lock(&self.edit);
        let mut doc = self.doc();
        let old = doc.endpoint(&def.id).cloned();
        def.template = match (&old, write) {
            (Some(_), Write::Create) => return invalid("a profile with this id already exists"),
            (Some(o), Write::Replace(seen)) => {
                if revision(o) != seen {
                    return Err(EndpointError::Stale);
                }
                o.template.clone()
            }
            (None, Write::Replace(_)) => return invalid("no such endpoint"),
            (None, Write::Create) => match template {
                None => None,
                Some(id) => {
                    let Some(t) = TemplateDef::builtin(id)
                        .or_else(|| doc.templates.iter().find(|t| t.id == id).cloned())
                    else {
                        return invalid("no such gateway template");
                    };
                    if t.base_url != def.base_url || t.family != def.family {
                        return invalid("the profile does not match its gateway template");
                    }
                    // A copy of the address, not the gateway template itself.
                    Some(TemplateDef {
                        creation_id: String::new(),
                        ..t
                    })
                }
            },
        };
        def.creation_id = match &old {
            Some(o) => o.creation_id.clone(),
            None => creation_id().ok_or(EndpointError::Storage)?,
        };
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
        if old.is_some_and(|o| o.base_url != def.base_url || o.family != def.family) {
            self.secrets.remove_endpoint(&def.id);
            self.cache.forget(&def.id);
            lock(&self.pools).remove(&def.id);
        } else {
            let labels: Vec<&str> = def.accounts.iter().map(|a| a.label.as_str()).collect();
            self.secrets.retain_accounts(&def.id, &labels);
            self.cache.retain(&def.id, |a| labels.contains(&a));
            let names: Vec<String> = def.headers.iter().map(|h| h.name.clone()).collect();
            self.secrets.retain_headers(&def.id, &names);
        }
        Ok(())
    }

    /// Removes an endpoint, its credentials and the routing entries that named it. `seen` is the revision the writer
    /// read and `routing` the routing revision its removal preview showed, when it says.
    pub fn remove(
        &self,
        id: &str,
        seen: Option<&str>,
        routing: Option<u64>,
    ) -> Result<(), EndpointError> {
        let _edit = lock(&self.edit);
        let mut doc = self.doc();
        if routing.is_some_and(|r| r != doc.revision) {
            return Err(EndpointError::Conflict);
        }
        let Some(at) = doc.endpoints.iter().position(|e| e.id == id) else {
            return invalid("no such endpoint");
        };
        if seen.is_some_and(|r| revision(&doc.endpoints[at]) != r) {
            return Err(EndpointError::Stale);
        }
        doc.endpoints.remove(at);
        for refs in doc.policy.workloads.values_mut() {
            refs.retain(|r| r.endpoint != id);
        }
        doc.policy.workloads.retain(|_, refs| !refs.is_empty());
        self.commit(doc)?;
        self.secrets.remove_endpoint(id);
        lock(&self.pools).remove(id);
        self.cache.forget(id);
        Ok(())
    }

    /// Replaces the routing policy; `revision` is what the editor read, when it says.
    pub fn set_policy(
        &self,
        policy: PolicyDef,
        revision: Option<u64>,
    ) -> Result<(), EndpointError> {
        let _edit = lock(&self.edit);
        let mut doc = self.doc();
        if revision.is_some_and(|r| r != doc.revision) {
            return Err(EndpointError::Conflict);
        }
        let ids: Vec<String> = doc.endpoints.iter().map(|e| e.id.clone()).collect();
        doc.policy = policy
            .validated(|id| ids.iter().any(|i| i == id))
            .map_err(EndpointError::Invalid)?;
        self.commit(doc)
    }

    /// Adds or replaces a gateway template. Profiles made from it keep what they copied.
    pub fn upsert_template(&self, t: TemplateDef, write: Write<'_>) -> Result<(), EndpointError> {
        let mut t = t.validated().map_err(EndpointError::Invalid)?;
        if TemplateDef::builtin(&t.id).is_some() {
            return invalid("that id belongs to a built-in provider");
        }
        let _edit = lock(&self.edit);
        let mut doc = self.doc();
        match (doc.templates.iter().position(|o| o.id == t.id), write) {
            (Some(_), Write::Create) => return invalid("a gateway with this id already exists"),
            (Some(at), Write::Replace(seen)) => {
                if revision(&doc.templates[at]) != seen {
                    return Err(EndpointError::Stale);
                }
                t.creation_id.clone_from(&doc.templates[at].creation_id);
                doc.templates[at] = t;
            }
            (None, Write::Replace(_)) => return invalid("no such gateway template"),
            (None, Write::Create) if doc.templates.len() >= MAX_TEMPLATES => {
                return invalid("too many gateways");
            }
            (None, Write::Create) => {
                t.creation_id = creation_id().ok_or(EndpointError::Storage)?;
                doc.templates.push(t);
            }
        }
        self.commit(doc)
    }

    /// Removes a saved gateway template. `seen` is the revision the writer read, when it says.
    pub fn remove_template(&self, id: &str, seen: Option<&str>) -> Result<(), EndpointError> {
        if TemplateDef::builtin(id).is_some() {
            return invalid("a built-in provider cannot be removed");
        }
        let _edit = lock(&self.edit);
        let mut doc = self.doc();
        let Some(at) = doc.templates.iter().position(|t| t.id == id) else {
            return invalid("no such gateway template");
        };
        if seen.is_some_and(|r| revision(&doc.templates[at]) != r) {
            return Err(EndpointError::Stale);
        }
        doc.templates.remove(at);
        self.commit(doc)
    }

    pub(super) fn find(&self, id: &str) -> Result<EndpointDef, EndpointError> {
        match self.doc().endpoint(id) {
            Some(e) => Ok(e.clone()),
            None => invalid("no such endpoint"),
        }
    }

    /// The endpoint a secret typed for `typed_for` may be stored on; the caller holds `edit`.
    fn destined(
        &self,
        endpoint: &str,
        typed_for: &Destination,
    ) -> Result<EndpointDef, EndpointError> {
        let def = self.find(endpoint)?;
        if def.base_url != typed_for.url || def.family != typed_for.family {
            return Err(EndpointError::Moved);
        }
        Ok(def)
    }

    /// Stores the key of an account, typed for `typed_for`.
    pub fn set_credential(
        &self,
        endpoint: &str,
        account: &str,
        typed_for: Destination,
        key: Secret,
    ) -> Result<(), EndpointError> {
        let _edit = lock(&self.edit);
        let def = self.destined(endpoint, &typed_for)?;
        if !def.accounts.iter().any(|a| a.label == account) {
            return invalid("no such account");
        }
        if self.secrets.set_key(endpoint, account, typed_for, key) {
            self.refresh(&def, account);
        }
        Ok(())
    }

    /// The revision of every key and header value a request could carry now, by endpoint and by what holds it. An entry
    /// goes or changes when the value was cleared or replaced, or no longer goes to where it was given for.
    pub fn held_secrets(&self) -> HashMap<(String, String), u64> {
        let mut out = HashMap::new();
        for def in &self.doc().endpoints {
            for a in &def.accounts {
                if let Some(r) = self.secrets.key_revision(def, &a.label) {
                    out.insert((def.id.clone(), format!("account {}", a.label)), r);
                }
            }
            for (name, (_, r)) in self.secrets.header_values(def) {
                out.insert((def.id.clone(), format!("header {name}")), r);
            }
        }
        out
    }

    /// Forgets the key of an account.
    pub fn clear_credential(&self, endpoint: &str, account: &str) -> Result<(), EndpointError> {
        let _edit = lock(&self.edit);
        let def = self.find(endpoint)?;
        if !def.accounts.iter().any(|a| a.label == account) {
            return invalid("no such account");
        }
        self.secrets.clear_key(endpoint, account);
        self.cache.invalidate(endpoint, account);
        Ok(())
    }

    /// Stores the value of a configured header, typed for `typed_for`.
    pub fn set_header(
        &self,
        endpoint: &str,
        name: &str,
        typed_for: Destination,
        value: Secret,
    ) -> Result<(), EndpointError> {
        let _edit = lock(&self.edit);
        let def = self.destined(endpoint, &typed_for)?;
        if !def
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case(name))
        {
            return invalid("no such header");
        }
        if self.secrets.set_header(endpoint, name, typed_for, value) {
            self.refresh_stale();
        }
        Ok(())
    }

    /// Forgets the value of a header.
    pub fn clear_header(&self, endpoint: &str, name: &str) -> Result<(), EndpointError> {
        let _edit = lock(&self.edit);
        let def = self.find(endpoint)?;
        if !def
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case(name))
        {
            return invalid("no such header");
        }
        self.secrets.clear_header(endpoint, name);
        self.refresh_stale();
        Ok(())
    }

    pub(super) fn keyed<'a>(&self, def: &'a EndpointDef) -> Vec<&'a AccountDef> {
        def.accounts
            .iter()
            .filter(|a| self.secrets.has_key(def, &a.label))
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
        let headers = self.secrets.header_values(def);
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
                    .key_revision(def, &a.label)
                    .unwrap_or(0)
                    .to_string(),
            );
        }
        h.finalize().to_vec()
    }

    /// The pool and clients of an endpoint, `None` while no account has a key.
    pub(super) fn entry(&self, def: &EndpointDef) -> Option<(KeyPool, Clients)> {
        let fp = self.fingerprint(def);
        let mut pools = lock(&self.pools);
        if let Some(e) = pools.get(&def.id)
            && e.fingerprint == fp
        {
            return Some((e.pool.clone(), e.clients.clone()));
        }
        let headers: BTreeMap<String, Secret> = self
            .secrets
            .header_values(def)
            .into_iter()
            .map(|(n, (v, _))| (n, v))
            .collect();
        let mut specs = Vec::new();
        let mut clients: Clients = Vec::new();
        let mut sent = HashMap::new();
        for a in self.keyed(def) {
            sent.extend(self.cache_key(def, &a.label).map(|k| (a.label.clone(), k)));
            let Some(key) = self.secrets.key(def, &a.label) else {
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
        let pool = match pools.get(&def.id) {
            Some(old) => old.pool.replaced_by(specs, |label| {
                sent.get(label)
                    .is_some_and(|k| old.sent.get(label) == Some(k))
            }),
            None => KeyPool::new(specs, PoolConfig::default(), self.clock.clone()),
        };
        pools.insert(
            def.id.clone(),
            PoolEntry {
                fingerprint: fp,
                sent,
                pool: pool.clone(),
                clients: clients.clone(),
            },
        );
        Some((pool, clients))
    }

    /// The context a list of this account would be fetched in now, `None` while it has no key.
    fn cache_key(&self, def: &EndpointDef, account: &str) -> Option<CacheKey> {
        let mut generation = vec![self.secrets.key_revision(def, account)?];
        generation.extend(
            self.secrets
                .header_values(def)
                .into_values()
                .map(|(_, rev)| rev),
        );
        Some(CacheKey {
            url: def.base_url.clone(),
            family: def.family,
            generation,
        })
    }

    /// What is known about one account's models.
    pub(super) fn snapshot(&self, def: &EndpointDef, account: &str) -> Snapshot {
        self.cache_key(def, account)
            .map_or_else(Snapshot::default, |key| {
                self.cache.snapshot(&def.id, account, &key)
            })
    }

    /// Fetches the model list of one account (or joins the fetch under way).
    fn refresh(&self, def: &EndpointDef, account: &str) -> Option<Flight> {
        let key = self.cache_key(def, account)?;
        let (_, clients) = self.entry(def)?;
        let (_, client) = clients.into_iter().find(|(l, _)| l == account)?;
        self.cache.fetch(&def.id, account, key, client)
    }

    /// Starts, without waiting, a fetch for every account whose list is missing or a day old.
    pub fn refresh_stale(&self) {
        for def in &self.doc().endpoints {
            for a in self.keyed(def) {
                if self
                    .cache_key(def, &a.label)
                    .is_some_and(|k| self.cache.wants_refresh(&def.id, &a.label, &k))
                {
                    self.refresh(def, &a.label);
                }
            }
        }
    }

    /// The models of an endpoint: what its accounts listed, plus the owner's entries and overrides.
    pub fn models(&self, def: &EndpointDef) -> Vec<(ModelInfo, &'static str)> {
        let mut found: Vec<ModelInfo> = Vec::new();
        let mut ids = HashSet::new();
        for a in self.keyed(def) {
            for m in self
                .snapshot(def, &a.label)
                .models
                .iter()
                .flat_map(|l| l.iter())
            {
                if ids.insert(m.id.clone()) {
                    found.push(m.clone());
                }
            }
        }
        merge_models(def, &found)
    }

    /// Which keyed accounts of an endpoint may serve each model. An account is left out when the provider refused it,
    /// or when its list lacks a model that another account lists, or that was listed before and no longer is (unless
    /// the owner entered it by hand), also by an account whose key is gone since. An id no account ever listed stays
    /// with every account: providers accept aliases they do not list.
    pub(super) fn access(&self, def: &EndpointDef) -> Access {
        let accounts: Vec<(String, Snapshot)> = self
            .keyed(def)
            .into_iter()
            .map(|a| (a.label.clone(), self.snapshot(def, &a.label)))
            .collect();
        let manual: HashSet<String> = def.models.iter().map(|m| m.id.clone()).collect();
        let seen = self.cache.seen(&def.id, &def.base_url, def.family);
        Arc::new(move |model: &str| {
            let listed = accounts.iter().any(|(_, s)| s.lists(model));
            let open = !listed && (manual.contains(model) || !seen.contains(model));
            let allowed: Vec<String> = accounts
                .iter()
                .filter(|(_, s)| !s.denied && (open || s.lists(model) || !s.complete))
                .map(|(l, _)| l.clone())
                .collect();
            (allowed.len() != accounts.len()).then_some(allowed)
        })
    }

    /// The policy the router runs: the owner's, with every empty workload filled by the gateway. Its choice is the
    /// models the owner routed for other work, then those entered by hand, then listed ones known to accept tools.
    fn routing_policy(&self, doc: &EndpointsDoc) -> PolicyDef {
        let mut policy = doc.policy.clone();
        if WORKLOADS
            .iter()
            .all(|(w, _)| policy.workloads.get(*w).is_some_and(|l| !l.is_empty()))
        {
            return policy;
        }
        let mut pool: Vec<(RefDef, Option<bool>)> = Vec::new();
        let mut add = |endpoint: &str, model: &str, vision: Option<bool>| {
            if !pool
                .iter()
                .any(|(r, _)| r.endpoint == endpoint && r.model == model)
            {
                pool.push((
                    RefDef {
                        endpoint: endpoint.to_owned(),
                        model: model.to_owned(),
                        effort: None,
                    },
                    vision,
                ));
            }
        };
        let known: Vec<_> = doc
            .endpoints
            .iter()
            .filter(|d| !self.keyed(d).is_empty())
            .map(|d| (d, self.models(d), self.access(d)))
            .collect();
        let usable = |endpoint: &str, model: &str| {
            known.iter().any(|(d, models, access)| {
                d.id == endpoint
                    && access(model).is_none_or(|a| !a.is_empty())
                    && models
                        .iter()
                        .all(|(m, _)| m.id != model || m.capabilities.tools != Some(false))
            })
        };
        let vision = |endpoint: &str, model: &str| {
            known
                .iter()
                .filter(|(d, ..)| d.id == endpoint)
                .flat_map(|(_, models, _)| models)
                .find(|(m, _)| m.id == model)
                .and_then(|(m, _)| m.capabilities.vision)
        };
        for r in doc.policy.workloads.values().flatten() {
            if usable(&r.endpoint, &r.model) {
                add(&r.endpoint, &r.model, vision(&r.endpoint, &r.model));
            }
        }
        for manual_pass in [true, false] {
            for (def, models, _) in &known {
                for (m, source) in models {
                    let manual = *source == "manual" || def.models.iter().any(|x| x.id == m.id);
                    if manual == manual_pass
                        && (manual || m.capabilities.tools == Some(true))
                        && usable(&def.id, &m.id)
                    {
                        add(&def.id, &m.id, m.capabilities.vision);
                    }
                }
            }
        }
        for (name, workload) in WORKLOADS {
            if policy.workloads.get(name).is_none_or(Vec::is_empty) {
                let chosen: Vec<RefDef> = pool
                    .iter()
                    .filter(|(_, v)| workload != Workload::Multimodal || *v != Some(false))
                    .map(|(r, _)| r.clone())
                    .take(MAX_REFS)
                    .collect();
                policy.workloads.insert(name.to_owned(), chosen);
            }
        }
        policy
    }

    /// A router over the endpoints that have a credential, from what is known now (no network).
    pub fn router(&self) -> Router {
        let doc = self.doc();
        let mut router = Router::new(self.routing_policy(&doc).to_policy());
        for def in &doc.endpoints {
            if let Some((pool, _)) = self.entry(def) {
                let models = self.models(def).into_iter().map(|(m, _)| m).collect();
                router = router
                    .with_endpoint(def.id.clone(), Endpoint { pool, models })
                    .with_access(def.id.clone(), self.access(def));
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
        WORKLOADS.into_iter().any(|(_, workload)| {
            router
                .plan(&RouteRequest {
                    explicit: None,
                    workload,
                    needs_tools: true,
                    needs_images: false,
                    effort: None,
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

    /// Lists the models of every keyed account (or of one) again and waits for the answers.
    pub async fn discover(
        &self,
        id: &str,
        account: Option<&str>,
    ) -> Result<Vec<(String, Outcome)>, EndpointError> {
        let def = self.find(id)?;
        // Refuses an account without a key, and an endpoint without any.
        self.client(&def, account)?;
        let flights: Vec<(String, Option<Flight>)> = self
            .keyed(&def)
            .into_iter()
            .filter(|a| account.is_none_or(|x| x == a.label))
            .map(|a| (a.label.clone(), self.refresh(&def, &a.label)))
            .collect();
        let mut out = Vec::new();
        for (label, flight) in flights {
            let lost = || ApiError::new(ErrorClass::Cancelled, "the models could not be listed");
            let outcome = match flight {
                Some(mut rx) => rx
                    .wait_for(Option::is_some)
                    .await
                    .ok()
                    .and_then(|v| v.clone())
                    .unwrap_or_else(|| Err(lost())),
                None => Err(lost()),
            };
            if outcome.is_ok() {
                self.revive(id, &label);
            }
            out.push((label, outcome));
        }
        Ok(out)
    }

    /// The provider just accepted the account's key: a run that was refused earlier no longer keeps it out.
    fn revive(&self, endpoint: &str, account: &str) {
        if let Some(e) = lock(&self.pools).get(endpoint)
            && e.pool
                .statuses()
                .iter()
                .any(|s| s.label == account && matches!(s.health, Health::Disabled(_)))
        {
            e.pool.reset(account);
        }
    }

    /// Creates the endpoint, or replaces it as it is now (tests that are not about concurrent writers).
    #[cfg(test)]
    pub fn put(&self, def: EndpointDef) -> Result<(), EndpointError> {
        match self.find(&def.id) {
            Ok(old) => self.upsert(def, Write::Replace(&revision(&old)), None),
            Err(_) => self.upsert(def, Write::Create, None),
        }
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

    fn upsert(s: &ModelEndpoints, d: EndpointDef) -> Result<(), EndpointError> {
        s.put(d)
    }

    /// The document as it is on disk.
    fn stored(dir: &Path) -> EndpointsDoc {
        EndpointsDoc::read(&dir.join("endpoints.json")).unwrap()
    }

    fn main_revision(s: &ModelEndpoints) -> String {
        revision(&s.find("main").unwrap())
    }

    /// One writer's change to the definition it read: the profile editor renames, the model editor sets a context.
    fn rename(mut d: EndpointDef) -> EndpointDef {
        d.label = "Changed".to_owned();
        d
    }

    fn set_context(mut d: EndpointDef) -> EndpointDef {
        d.models[1].context_window = Some(64_000);
        d
    }

    #[test]
    fn a_stale_save_is_refused_in_both_orders_and_both_changes_survive_the_reread() {
        type Change = fn(EndpointDef) -> EndpointDef;
        let orders: [(&str, Change, Change); 2] = [
            ("profile-first", rename, set_context),
            ("model-first", set_context, rename),
        ];
        for (name, first, second) in orders {
            let (s, dir) = state(name);
            upsert(&s, def("Main")).unwrap();
            let read = s.find("main").unwrap();
            let seen = revision(&read);
            s.upsert(first(read.clone()), Write::Replace(&seen), None)
                .unwrap();
            let after_first = stored(&dir);
            assert_eq!(
                s.upsert(second(read), Write::Replace(&seen), None),
                Err(EndpointError::Stale)
            );
            assert_eq!(stored(&dir), after_first, "{name}: nothing was overwritten");
            let fresh = s.find("main").unwrap();
            let seen = revision(&fresh);
            s.upsert(second(fresh), Write::Replace(&seen), None)
                .unwrap();
            let end = stored(&dir);
            assert_eq!(end.endpoints[0].label, "Changed", "{name}");
            assert_eq!(
                end.endpoints[0].models[1].context_window,
                Some(64_000),
                "{name}"
            );
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn a_save_after_the_delete_does_not_bring_the_endpoint_back() {
        let (s, dir) = state("deleted");
        upsert(&s, def("Main")).unwrap();
        let seen = main_revision(&s);
        s.remove("main", None, None).unwrap();
        assert_eq!(
            s.upsert(def("Changed"), Write::Replace(&seen), None),
            Err(EndpointError::Invalid("no such endpoint".to_owned()))
        );
        assert!(stored(&dir).endpoints.is_empty());
        // Neither does a secret typed before the delete.
        assert!(set_key(&s, "main", "a", "k").is_err());
        assert!(set_header(&s, "x-org", "v").is_err());
        assert!(s.clear_credential("main", "a").is_err());
        assert!(s.clear_header("main", "x-org").is_err());
        assert!(stored(&dir).endpoints.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_delete_of_a_definition_changed_meanwhile_is_refused() {
        let (s, dir) = state("stale-remove");
        upsert(&s, def("Main")).unwrap();
        let seen = main_revision(&s);
        upsert(&s, def("Changed")).unwrap();
        assert_eq!(
            s.remove("main", Some(&seen), None),
            Err(EndpointError::Stale)
        );
        assert_eq!(stored(&dir).endpoints[0].label, "Changed");
        s.remove("main", Some(&main_revision(&s)), None).unwrap();
        assert!(stored(&dir).endpoints.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_definition_made_again_with_the_same_fields_is_not_the_one_that_was_read() {
        let (s, dir) = state("recreated");
        let template = TemplateDef {
            id: "lab".to_owned(),
            label: "Lab".to_owned(),
            family: FamilyId::OpenAiChat,
            base_url: "https://lab.example/v1".to_owned(),
            creation_id: String::new(),
        };
        upsert(&s, def("Main")).unwrap();
        s.upsert_template(template.clone(), Write::Create).unwrap();
        let seen = main_revision(&s);
        let seen_template = revision(&stored(&dir).templates[0]);
        s.remove("main", None, None).unwrap();
        s.remove_template("lab", None).unwrap();
        upsert(&s, def("Main")).unwrap();
        s.upsert_template(template.clone(), Write::Create).unwrap();
        assert_eq!(
            s.upsert(def("Changed"), Write::Replace(&seen), None),
            Err(EndpointError::Stale)
        );
        assert_eq!(
            s.remove("main", Some(&seen), None),
            Err(EndpointError::Stale)
        );
        assert_eq!(
            s.upsert_template(template.clone(), Write::Replace(&seen_template)),
            Err(EndpointError::Stale)
        );
        assert_eq!(
            s.remove_template("lab", Some(&seen_template)),
            Err(EndpointError::Stale)
        );
        // A replacement keeps the id it was made with, whatever the writer sent, and so does a restart.
        let made = stored(&dir);
        assert!(!made.endpoints[0].creation_id.is_empty());
        assert!(!made.templates[0].creation_id.is_empty());
        upsert(&s, def("Changed")).unwrap();
        s.upsert_template(template, Write::Replace(&revision(&made.templates[0])))
            .unwrap();
        let reopened = ModelEndpoints::open(&dir).doc();
        assert_eq!(
            reopened.endpoints[0].creation_id,
            made.endpoints[0].creation_id
        );
        assert_eq!(
            reopened.templates[0].creation_id,
            made.templates[0].creation_id
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn templates_follow_the_same_rule() {
        let (s, dir) = state("template-revision");
        let template = |label: &str| TemplateDef {
            id: "lab".to_owned(),
            label: label.to_owned(),
            family: FamilyId::OpenAiChat,
            base_url: "https://lab.example/v1".to_owned(),
            creation_id: String::new(),
        };
        s.upsert_template(template("Lab"), Write::Create).unwrap();
        let seen = revision(&stored(&dir).templates[0]);
        s.upsert_template(template("Second"), Write::Replace(&seen))
            .unwrap();
        assert_eq!(
            s.upsert_template(template("Third"), Write::Replace(&seen)),
            Err(EndpointError::Stale)
        );
        assert_eq!(
            s.remove_template("lab", Some(&seen)),
            Err(EndpointError::Stale)
        );
        assert_eq!(stored(&dir).templates[0].label, "Second");
        s.remove_template("lab", None).unwrap();
        assert!(
            s.upsert_template(template("Third"), Write::Replace(&seen))
                .is_err()
        );
        assert!(stored(&dir).templates.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn of_concurrent_writers_of_one_revision_exactly_one_wins_and_retries_lose_nothing() {
        const WRITERS: usize = 8;
        let (s, dir) = state("concurrent");
        upsert(&s, def("Main")).unwrap();
        let read = s.find("main").unwrap();
        let seen = revision(&read);
        let start = std::sync::Barrier::new(WRITERS);
        let add = |mut d: EndpointDef, i: usize| {
            d.models
                .push(serde_json::from_value(json!({"id": format!("added-{i}")})).unwrap());
            d
        };
        let won: Vec<bool> = std::thread::scope(|scope| {
            let writers: Vec<_> = (0..WRITERS)
                .map(|i| {
                    let (s, read, seen, start) = (&s, &read, &seen, &start);
                    scope.spawn(move || {
                        start.wait();
                        let first = s.upsert(add(read.clone(), i), Write::Replace(seen), None);
                        let won = first.is_ok();
                        let mut result = first;
                        while result == Err(EndpointError::Stale) {
                            let fresh = s.find("main").unwrap();
                            let seen = revision(&fresh);
                            result = s.upsert(add(fresh, i), Write::Replace(&seen), None);
                        }
                        result.unwrap();
                        won
                    })
                })
                .collect();
            // Credentials are written while the definitions change; the accounts stay, so none is refused.
            set_key(&s, "main", "a", "k").unwrap();
            set_header(&s, "x-org", "v").unwrap();
            writers.into_iter().map(|w| w.join().unwrap()).collect()
        });
        assert_eq!(won.iter().filter(|w| **w).count(), 1);
        let models = &stored(&dir).endpoints[0].models;
        for i in 0..WRITERS {
            assert!(models.iter().any(|m| m.id == format!("added-{i}")), "{i}");
        }
        assert!(s.secrets.has_key(&s.find("main").unwrap(), "a"));
        let _ = std::fs::remove_dir_all(dir);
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

    fn set_key(
        s: &ModelEndpoints,
        id: &str,
        account: &str,
        key: &str,
    ) -> Result<(), EndpointError> {
        let at = Destination::of(&def("Main"));
        s.set_credential(id, account, at, Secret::new(key))
    }

    fn set_header(s: &ModelEndpoints, name: &str, value: &str) -> Result<(), EndpointError> {
        let at = Destination::of(&def("Main"));
        s.set_header("main", name, at, Secret::new(value))
    }

    #[tokio::test]
    async fn cooldown_survives_edits_that_do_not_change_what_a_request_sends() {
        let (s, dir) = state("cooldown");
        upsert(&s, def("Main")).unwrap();
        set_key(&s, "main", "a", "k1").unwrap();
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
        upsert(&s, edited).unwrap();
        assert!(cooling(&s));
        // Sending the key already held again (the editor does when it reconnects) changes nothing either.
        set_key(&s, "main", "a", "k1").unwrap();
        assert!(cooling(&s));
        // Neither does another timeout, or the key of another account.
        let mut slower = s.find("main").unwrap();
        slower.timeout_ms = 90_000;
        upsert(&s, slower).unwrap();
        assert!(cooling(&s));
        set_key(&s, "main", "b", "k").unwrap();
        assert!(cooling(&s));
        // A new key for the account changes what a request sends: the pool starts fresh.
        set_key(&s, "main", "a", "k2").unwrap();
        assert!(!cooling(&s));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn requests_in_flight_still_count_after_the_key_of_another_account_changed() {
        let (s, dir) = state("in-flight");
        upsert(&s, def("Main")).unwrap();
        set_key(&s, "main", "a", "k1").unwrap();
        let in_flight = |s: &ModelEndpoints| {
            let all = s.pool("main").unwrap().statuses();
            all.iter().find(|a| a.label == "a").unwrap().in_flight
        };
        let lease = s.pool("main").unwrap().acquire().await.unwrap();
        for key in ["k2", "k3"] {
            set_key(&s, "main", "b", key).unwrap();
            assert_eq!(in_flight(&s), 1, "{key}");
        }
        s.clear_credential("main", "b").unwrap();
        assert_eq!(in_flight(&s), 1);
        drop(lease);
        assert_eq!(in_flight(&s), 0);
        // A header goes with the requests of every account.
        let _lease = s.pool("main").unwrap().acquire().await.unwrap();
        set_header(&s, "x-org", "v").unwrap();
        assert_eq!(in_flight(&s), 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_model_may_be_silent_as_long_as_the_owner_lets_it_take_to_answer() {
        let mut slow = def("Slow");
        let idle = |d: &EndpointDef| {
            client_config(d, Secret::new("k"), BTreeMap::new())
                .idle_timeout
                .as_secs()
        };
        assert_eq!(idle(&slow), 120, "a short timeout does not shorten it");
        slow.timeout_ms = 600_000;
        assert_eq!(idle(&slow), 600);
    }

    #[test]
    fn views_show_whether_a_secret_exists_and_never_the_secret() {
        let (s, dir) = state("view");
        upsert(&s, def("Main")).unwrap();
        set_key(&s, "main", "a", "sk-top-secret").unwrap();
        set_header(&s, "X-Org", "org-secret").unwrap();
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
        upsert(&s, def("Main")).unwrap();
        assert_eq!(s.capacity(), 0);
        assert!(!s.has_credential());
        set_key(&s, "main", "a", "k").unwrap();
        assert_eq!(s.capacity(), 2);
        set_key(&s, "main", "b", "k").unwrap();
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
        upsert(&s, def("Main")).unwrap();
        set_key(&s, "main", "a", "k").unwrap();
        s.set_policy(
            serde_json::from_value(
                json!({"workloads": {"coding": [{"endpoint": "main", "model": "manual-only"}]}}),
            )
            .unwrap(),
            None,
        )
        .unwrap();
        assert!(s.routable());
        s.remove("main", None, None).unwrap();
        assert!(s.doc().policy.workloads.is_empty());
        assert!(!s.secrets.has_key(&def("Main"), "a"));
        assert!(!s.routable());
        assert_eq!(
            s.remove("main", None, None),
            Err(EndpointError::Invalid("no such endpoint".to_owned()))
        );
        // The change was stored.
        assert!(
            EndpointsDoc::read(&dir.join("endpoints.json"))
                .unwrap()
                .endpoints
                .is_empty()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_credential_of_an_unknown_account_is_refused() {
        let (s, dir) = state("unknown");
        upsert(&s, def("Main")).unwrap();
        assert!(set_key(&s, "main", "zzz", "k").is_err());
        assert!(set_key(&s, "none", "a", "k").is_err());
        assert!(set_header(&s, "authorization", "k").is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
