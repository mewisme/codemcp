//! Legacy-era sessions: bounded, expiring, opaque ids. Modern requests never use them.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_SESSIONS: usize = 256;
const TTL: Duration = Duration::from_secs(60 * 60);

struct Entry {
    created: Instant,
    last_seen: Instant,
    initialized: bool,
    version: String,
    /// The principal that created the session; another principal can never use it.
    owner: String,
}

/// Session table.
#[derive(Default)]
pub struct SessionStore {
    inner: Mutex<HashMap<String, Entry>>,
}

/// Why a session lookup failed.
#[derive(Debug, PartialEq, Eq)]
pub enum SessionError {
    /// Unknown, expired or owned by another principal.
    Unknown,
    /// `notifications/initialized` has not been received yet.
    NotInitialized,
}

fn new_id() -> String {
    let mut b = [0u8; 24];
    getrandom::fill(&mut b).expect("OS randomness is available");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

impl SessionStore {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Entry>> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Creates a session for `owner` negotiated at `version`. Evicts the oldest when full.
    pub fn create(&self, owner: &str, version: &str) -> String {
        let mut g = self.lock();
        let now = Instant::now();
        g.retain(|_, e| now.duration_since(e.last_seen) < TTL);
        if g.len() >= MAX_SESSIONS
            && let Some(oldest) = g
                .iter()
                .min_by_key(|(_, e)| e.created)
                .map(|(k, _)| k.clone())
        {
            g.remove(&oldest);
        }
        let id = new_id();
        g.insert(
            id.clone(),
            Entry {
                created: now,
                last_seen: now,
                initialized: false,
                version: version.to_owned(),
                owner: owner.to_owned(),
            },
        );
        id
    }

    /// Ends every session owned by `owner`; returns how many existed.
    pub fn end_all_for(&self, owner: &str) -> usize {
        let mut g = self.lock();
        let before = g.len();
        g.retain(|_, e| e.owner != owner);
        before - g.len()
    }

    /// Marks the session initialized (`notifications/initialized`).
    pub fn mark_initialized(&self, id: &str, owner: &str) -> Result<(), SessionError> {
        let mut g = self.lock();
        match g.get_mut(id) {
            Some(e) if e.owner == owner => {
                e.initialized = true;
                e.last_seen = Instant::now();
                Ok(())
            }
            _ => Err(SessionError::Unknown),
        }
    }

    /// Looks up a usable session; returns its negotiated version.
    pub fn touch(&self, id: &str, owner: &str) -> Result<String, SessionError> {
        let mut g = self.lock();
        let now = Instant::now();
        match g.get_mut(id) {
            Some(e) if e.owner == owner && now.duration_since(e.last_seen) < TTL => {
                e.last_seen = now;
                if e.initialized {
                    Ok(e.version.clone())
                } else {
                    Err(SessionError::NotInitialized)
                }
            }
            _ => Err(SessionError::Unknown),
        }
    }

    /// Terminates a session. Returns whether it existed and belonged to `owner`.
    pub fn end(&self, id: &str, owner: &str) -> bool {
        let mut g = self.lock();
        if g.get(id).is_some_and(|e| e.owner == owner) {
            g.remove(id);
            return true;
        }
        false
    }

    /// Number of live sessions.
    pub fn len(&self) -> usize {
        self.lock().len()
    }

    /// Whether no sessions exist.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}
