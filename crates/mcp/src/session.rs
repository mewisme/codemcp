//! Legacy-era sessions: bounded, expiring, opaque ids. Modern requests never use them.

use crate::mode::McpMode;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_SESSIONS: usize = 256;
/// Sessions of one principal; beyond it a new one replaces another of the same principal.
const MAX_PER_OWNER: usize = 64;
const TTL: Duration = Duration::from_secs(60 * 60);
/// How long a new session may take to send `notifications/initialized` before it counts as abandoned.
const HANDSHAKE: Duration = Duration::from_secs(10);

struct Entry {
    last_seen: Instant,
    initialized: bool,
    /// The mode in force at `initialize`: the instructions the client holds describe it, so the session keeps it.
    mode: McpMode,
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

    /// Creates a session for `owner` pinned to `mode`. When the table or the owner's share is full, an abandoned handshake
    /// makes room, else the session unused for longest.
    pub fn create(&self, owner: &str, mode: McpMode) -> String {
        let mut g = self.lock();
        let now = Instant::now();
        g.retain(|_, e| now.duration_since(e.last_seen) < TTL);
        let own = g.values().filter(|e| e.owner == owner).count() >= MAX_PER_OWNER;
        if (own || g.len() >= MAX_SESSIONS)
            && let Some(out) = g
                .iter()
                .filter(|(_, e)| !own || e.owner == owner)
                .min_by_key(|(_, e)| {
                    let live = e.initialized || now.duration_since(e.last_seen) < HANDSHAKE;
                    (live, e.last_seen)
                })
                .map(|(k, _)| k.clone())
        {
            g.remove(&out);
        }
        let id = new_id();
        g.insert(
            id.clone(),
            Entry {
                last_seen: now,
                initialized: false,
                mode,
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

    /// The owner of every live session, once per session.
    pub fn owners(&self) -> Vec<String> {
        let now = Instant::now();
        self.lock()
            .values()
            .filter(|e| now.duration_since(e.last_seen) < TTL)
            .map(|e| e.owner.clone())
            .collect()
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

    /// Live sessions pinned to a mode other than `mode`.
    pub fn pinned_elsewhere(&self, mode: McpMode) -> usize {
        let now = Instant::now();
        self.lock()
            .values()
            .filter(|e| e.mode != mode && now.duration_since(e.last_seen) < TTL)
            .count()
    }

    /// Looks up a usable session; returns the mode it is pinned to.
    pub fn touch(&self, id: &str, owner: &str) -> Result<McpMode, SessionError> {
        let mut g = self.lock();
        let now = Instant::now();
        match g.get_mut(id) {
            Some(e) if e.owner == owner && now.duration_since(e.last_seen) < TTL => {
                e.last_seen = now;
                if e.initialized {
                    Ok(e.mode)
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
