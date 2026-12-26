//! What each account's model list said, kept for a day. An entry belongs to one destination, protocol and credential
//! generation: a fetch that finishes after any of them changed is thrown away. Nothing here is secret, and nothing is
//! written to disk.

use super::endpoints::FamilyId;
use codemcp_agent_runtime::Clock;
use codemcp_llm_api::{ApiError, CancellationToken, ErrorClass, ModelClient, ModelInfo};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::watch;

/// How long a model list is current.
pub const CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
/// How long after a failed attempt nothing is asked again unless the owner does.
const RETRY_AFTER_FAILURE: Duration = Duration::from_secs(60);
/// Most models kept from one discovery.
const MAX_DISCOVERED: usize = 500;

/// The context a list was fetched in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheKey {
    /// Normalized base URL.
    pub url: String,
    /// Wire protocol.
    pub family: FamilyId,
    /// Revisions of the key and the header values sent.
    pub generation: Vec<u64>,
}

/// Endpoint id and account label.
type Id = (String, String);

/// How one fetch ended: the number of models, or why none.
pub type Outcome = Result<usize, ApiError>;

/// Resolves to the outcome when the fetch ends.
pub type Flight = watch::Receiver<Option<Outcome>>;

struct Data {
    models: Arc<Vec<ModelInfo>>,
    /// The list is the whole catalogue, so absence from it means something.
    complete: bool,
    at: Instant,
    at_ms: u64,
}

struct Slot {
    key: CacheKey,
    data: Option<Data>,
    error: Option<ApiError>,
    /// The provider refused the credential.
    denied: bool,
    attempted: Option<Instant>,
    /// The fetch whose answer is still wanted.
    flight: Option<(u64, Flight)>,
    /// A fetch in this context has succeeded, so this credential may list.
    listed: bool,
}

impl Slot {
    fn new(key: CacheKey) -> Self {
        Self {
            key,
            data: None,
            error: None,
            denied: false,
            attempted: None,
            flight: None,
            listed: false,
        }
    }
}

/// What is known about one account's models.
#[derive(Default)]
pub struct Snapshot {
    /// The list, while one is held.
    pub models: Option<Arc<Vec<ModelInfo>>>,
    /// The list is the whole catalogue.
    pub complete: bool,
    /// When it was fetched (Unix milliseconds).
    pub fetched_ms: Option<u64>,
    /// A held list that is old or that the last attempt could not renew.
    pub stale: bool,
    /// A fetch is under way.
    pub loading: bool,
    /// Why the last attempt failed.
    pub error: Option<ApiError>,
    /// The provider refused the credential.
    pub denied: bool,
}

impl Snapshot {
    /// The list contains `model`.
    pub fn lists(&self, model: &str) -> bool {
        self.models
            .as_ref()
            .is_some_and(|l| l.iter().any(|m| m.id == model))
    }
}

/// Every model the accounts of an endpoint have listed at one destination.
struct Seen {
    url: String,
    family: FamilyId,
    models: Arc<HashSet<String>>,
}

#[derive(Default)]
struct State {
    slots: HashMap<Id, Slot>,
    /// By endpoint id; outlives the keys and accounts that listed the models.
    seen: HashMap<String, Seen>,
}

impl State {
    fn remember(&mut self, endpoint: &str, key: &CacheKey, listed: &[ModelInfo]) {
        let seen = self
            .seen
            .entry(endpoint.to_owned())
            .or_insert_with(|| Seen {
                url: key.url.clone(),
                family: key.family,
                models: Arc::default(),
            });
        if seen.url != key.url || seen.family != key.family {
            seen.url.clone_from(&key.url);
            seen.family = key.family;
            seen.models = Arc::default();
        }
        if listed.iter().any(|m| !seen.models.contains(&m.id)) {
            Arc::make_mut(&mut seen.models).extend(listed.iter().map(|m| m.id.clone()));
        }
    }
}

/// The cache of every account.
pub struct MetaCache {
    state: Arc<Mutex<State>>,
    next_flight: Mutex<u64>,
    clock: Arc<dyn Clock>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0))
}

/// The provider could not answer just now; what it said before still holds.
fn transient(c: &ErrorClass) -> bool {
    matches!(
        c,
        ErrorClass::RateLimited { .. }
            | ErrorClass::Overloaded
            | ErrorClass::Server
            | ErrorClass::Network
            | ErrorClass::Timeout
            | ErrorClass::Cancelled
    )
}

fn apply(slot: &mut Slot, result: Result<Vec<ModelInfo>, ApiError>, now: Instant) -> Outcome {
    match result {
        Ok(mut models) => {
            let complete = !models.is_empty() && models.len() <= MAX_DISCOVERED;
            models.truncate(MAX_DISCOVERED);
            let count = models.len();
            slot.listed = true;
            slot.data = Some(Data {
                models: Arc::new(models),
                complete,
                at: now,
                at_ms: epoch_ms(),
            });
            slot.error = None;
            slot.denied = false;
            Ok(count)
        }
        Err(e) => {
            if !transient(&e.class) {
                // Access that was there and is refused now is lost; a key that may not list at all is not.
                slot.denied = e.class == ErrorClass::Auth
                    || (e.class == ErrorClass::PermissionDenied && slot.listed);
                slot.data = None;
            }
            slot.error = Some(e.clone());
            Err(e)
        }
    }
}

impl MetaCache {
    /// An empty cache.
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            state: Arc::default(),
            next_flight: Mutex::new(0),
            clock,
        }
    }

    /// What is known about an account in the context `key`.
    pub fn snapshot(&self, endpoint: &str, account: &str, key: &CacheKey) -> Snapshot {
        let state = lock(&self.state);
        let Some(slot) = state.slots.get(&(endpoint.to_owned(), account.to_owned())) else {
            return Snapshot::default();
        };
        if slot.key != *key {
            return Snapshot::default();
        }
        let now = self.clock.now();
        Snapshot {
            models: slot.data.as_ref().map(|d| d.models.clone()),
            complete: slot.data.as_ref().is_some_and(|d| d.complete),
            fetched_ms: slot.data.as_ref().map(|d| d.at_ms),
            stale: slot.data.as_ref().is_some_and(|d| {
                slot.error.is_some() || now.saturating_duration_since(d.at) >= CACHE_TTL
            }),
            loading: slot.flight.is_some(),
            error: slot.error.clone(),
            denied: slot.denied,
        }
    }

    /// Every model listed at this destination by any account the endpoint has had.
    pub fn seen(&self, endpoint: &str, url: &str, family: FamilyId) -> Arc<HashSet<String>> {
        lock(&self.state)
            .seen
            .get(endpoint)
            .filter(|s| s.url == url && s.family == family)
            .map_or_else(Arc::default, |s| s.models.clone())
    }

    /// Nothing current is held for the account and nothing is being fetched.
    pub fn wants_refresh(&self, endpoint: &str, account: &str, key: &CacheKey) -> bool {
        let state = lock(&self.state);
        let Some(slot) = state.slots.get(&(endpoint.to_owned(), account.to_owned())) else {
            return true;
        };
        if slot.key != *key {
            return true;
        }
        if slot.flight.is_some() {
            return false;
        }
        let now = self.clock.now();
        if slot.error.is_some() {
            // A refused credential stays refused until it changes.
            return !slot.denied
                && slot
                    .attempted
                    .is_none_or(|t| now.saturating_duration_since(t) >= RETRY_AFTER_FAILURE);
        }
        slot.data
            .as_ref()
            .is_none_or(|d| now.saturating_duration_since(d.at) >= CACHE_TTL)
    }

    /// Fetches the list of an account, joining the fetch of the same context that is under way. `None` outside an
    /// async runtime, where nothing can be fetched.
    pub fn fetch(
        &self,
        endpoint: &str,
        account: &str,
        key: CacheKey,
        client: Arc<dyn ModelClient>,
    ) -> Option<Flight> {
        let runtime = tokio::runtime::Handle::try_current().ok()?;
        let id = (endpoint.to_owned(), account.to_owned());
        let mut state = lock(&self.state);
        let slot = state
            .slots
            .entry(id.clone())
            .or_insert_with(|| Slot::new(key.clone()));
        if slot.key != key {
            *slot = Slot::new(key);
        }
        if let Some((_, rx)) = &slot.flight {
            return Some(rx.clone());
        }
        let flight = {
            let mut n = lock(&self.next_flight);
            *n += 1;
            *n
        };
        let (tx, rx) = watch::channel(None);
        slot.flight = Some((flight, rx.clone()));
        slot.attempted = Some(self.clock.now());
        drop(state);
        let state = self.state.clone();
        let clock = self.clock.clone();
        runtime.spawn(async move {
            let result = client.list_models(&CancellationToken::new()).await;
            let outcome = {
                let mut state = lock(&state);
                match state.slots.get_mut(&id) {
                    Some(slot) if slot.flight.as_ref().is_some_and(|(n, _)| *n == flight) => {
                        slot.flight = None;
                        let outcome = apply(slot, result, clock.now());
                        if outcome.is_ok()
                            && let Some(data) = &slot.data
                        {
                            let (key, models) = (slot.key.clone(), data.models.clone());
                            state.remember(&id.0, &key, &models);
                        }
                        outcome
                    }
                    _ => Err(ApiError::new(
                        ErrorClass::Cancelled,
                        "the profile changed while its models were loading",
                    )),
                }
            };
            let _ = tx.send(Some(outcome));
        });
        Some(rx)
    }

    /// Drops what an account's credential fetched; a fetch under way is no longer wanted.
    pub fn invalidate(&self, endpoint: &str, account: &str) {
        if let Some(slot) = lock(&self.state)
            .slots
            .get_mut(&(endpoint.to_owned(), account.to_owned()))
        {
            *slot = Slot::new(slot.key.clone());
        }
    }

    /// Forgets the accounts of an endpoint that `keep` refuses.
    pub fn retain(&self, endpoint: &str, keep: impl Fn(&str) -> bool) {
        lock(&self.state)
            .slots
            .retain(|(e, a), _| e != endpoint || keep(a));
    }

    /// Forgets everything of an endpoint: it is gone, or sends somewhere else now.
    pub fn forget(&self, endpoint: &str) {
        let mut state = lock(&self.state);
        state.slots.retain(|(e, _), _| e != endpoint);
        state.seen.remove(endpoint);
    }
}
