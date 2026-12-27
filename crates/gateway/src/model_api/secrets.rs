//! Credentials of model endpoints. They live in this process's memory only: never written to disk, never logged, never
//! part of a view. A gateway restart forgets them; the editor sends them again from its secret storage when it links.

use super::endpoints::{EndpointDef, FamilyId};
use codemcp_llm_api::Secret;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

/// Longest credential accepted, in bytes.
pub const MAX_SECRET_BYTES: usize = 4096;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Checks a credential the owner sends. The text is for the owner and never contains the value.
pub fn check_secret(value: &str) -> Result<Secret, String> {
    if value.is_empty() {
        return Err("the credential is empty".to_owned());
    }
    if value.len() > MAX_SECRET_BYTES {
        return Err("the credential is too long".to_owned());
    }
    if value.chars().any(char::is_control) {
        return Err("the credential contains control characters".to_owned());
    }
    Ok(Secret::new(value))
}

/// Where a credential was given for: the only place it may be sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Destination {
    /// Normalized base URL.
    pub url: String,
    /// Wire protocol.
    pub family: FamilyId,
}

impl Destination {
    /// Where the endpoint sends now.
    #[cfg(test)]
    pub fn of(def: &EndpointDef) -> Self {
        Self {
            url: def.base_url.clone(),
            family: def.family,
        }
    }
}

struct Held {
    value: Secret,
    revision: u64,
    at: Destination,
}

impl Held {
    fn goes_to(&self, def: &EndpointDef) -> bool {
        self.at.url == def.base_url && self.at.family == def.family
    }
}

type Map = Mutex<HashMap<(String, String), Held>>;

/// (endpoint, account label) -> API key and (endpoint, header name) -> header value. Each is bound to the destination
/// it was given for: a definition with another one does not see it.
#[derive(Default)]
pub struct SecretStore {
    keys: Map,
    headers: Map,
    revision: AtomicU64,
}

impl SecretStore {
    fn set(&self, map: &Map, id: (String, String), at: Destination, value: Secret) -> bool {
        let mut map = lock(map);
        if map
            .get(&id)
            .is_some_and(|h| h.at == at && h.value.same(&value))
        {
            return false;
        }
        let revision = self.revision.fetch_add(1, Ordering::Relaxed);
        map.insert(
            id,
            Held {
                value,
                revision,
                at,
            },
        );
        true
    }

    fn held<T>(
        map: &Map,
        def: &EndpointDef,
        name: &str,
        read: impl FnOnce(&Held) -> T,
    ) -> Option<T> {
        lock(map)
            .get(&(def.id.clone(), name.to_owned()))
            .filter(|h| h.goes_to(def))
            .map(read)
    }

    /// Stores the key of an account. False when it is the key already held: the editor sends keys again when it
    /// reconnects, and that must not count as a new credential.
    pub fn set_key(&self, endpoint: &str, account: &str, at: Destination, key: Secret) -> bool {
        let id = (endpoint.to_owned(), account.to_owned());
        self.set(&self.keys, id, at, key)
    }

    /// Forgets the key of an account. True when there was one.
    pub fn clear_key(&self, endpoint: &str, account: &str) -> bool {
        lock(&self.keys)
            .remove(&(endpoint.to_owned(), account.to_owned()))
            .is_some()
    }

    /// The key of an account.
    pub fn key(&self, def: &EndpointDef, account: &str) -> Option<Secret> {
        Self::held(&self.keys, def, account, |h| h.value.clone())
    }

    /// Changes whenever the key of the account is set again (the value itself is never readable here).
    pub fn key_revision(&self, def: &EndpointDef, account: &str) -> Option<u64> {
        Self::held(&self.keys, def, account, |h| h.revision)
    }

    /// Whether the account has a key.
    pub fn has_key(&self, def: &EndpointDef, account: &str) -> bool {
        Self::held(&self.keys, def, account, |_| ()).is_some()
    }

    /// Stores a header value. False when it is the value already held.
    pub fn set_header(&self, endpoint: &str, name: &str, at: Destination, value: Secret) -> bool {
        let id = (endpoint.to_owned(), name.to_ascii_lowercase());
        self.set(&self.headers, id, at, value)
    }

    /// Forgets a header value. True when there was one.
    pub fn clear_header(&self, endpoint: &str, name: &str) -> bool {
        lock(&self.headers)
            .remove(&(endpoint.to_owned(), name.to_ascii_lowercase()))
            .is_some()
    }

    /// Whether the header has a value.
    pub fn has_header(&self, def: &EndpointDef, name: &str) -> bool {
        Self::held(&self.headers, def, &name.to_ascii_lowercase(), |_| ()).is_some()
    }

    /// The values of the endpoint's headers that have one.
    pub fn header_values(&self, def: &EndpointDef) -> BTreeMap<String, (Secret, u64)> {
        def.headers
            .iter()
            .filter_map(|x| {
                let lower = x.name.to_ascii_lowercase();
                Self::held(&self.headers, def, &lower, |h| {
                    (h.value.clone(), h.revision)
                })
                .map(|v| (lower, v))
            })
            .collect()
    }

    /// Forgets everything of an endpoint.
    pub fn remove_endpoint(&self, endpoint: &str) {
        lock(&self.keys).retain(|(e, _), _| e != endpoint);
        lock(&self.headers).retain(|(e, _), _| e != endpoint);
    }

    /// Forgets the keys of accounts that no longer exist.
    pub fn retain_accounts(&self, endpoint: &str, labels: &[&str]) {
        lock(&self.keys).retain(|(e, a), _| e != endpoint || labels.contains(&a.as_str()));
    }

    /// Forgets the values of headers that no longer exist.
    pub fn retain_headers(&self, endpoint: &str, names: &[String]) {
        lock(&self.headers).retain(|(e, n), _| e != endpoint || names.contains(n));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn def(url: &str) -> EndpointDef {
        serde_json::from_value(serde_json::json!({
            "id": "a", "label": "a", "family": "openai-chat", "baseUrl": url,
            "headers": [{"name": "openai-organization"}],
            "accounts": [{"label": "main"}],
        }))
        .unwrap()
    }

    #[test]
    fn credentials_are_checked_and_scoped_to_their_endpoint_and_destination() {
        assert!(check_secret("").is_err());
        assert!(check_secret("a\nb").is_err());
        assert!(check_secret(&"x".repeat(MAX_SECRET_BYTES + 1)).is_err());
        let s = SecretStore::default();
        let here = def("https://one.example/v1");
        let there = def("https://two.example/v1");
        s.set_key(
            "a",
            "main",
            Destination::of(&here),
            check_secret("k").unwrap(),
        );
        s.set_header(
            "a",
            "OpenAI-Organization",
            Destination::of(&here),
            Secret::new("org"),
        );
        assert!(s.has_key(&here, "main"));
        assert!(s.has_header(&here, "openai-organization"));
        // The same endpoint and account at another address holds nothing.
        assert!(s.key(&there, "main").is_none());
        assert!(s.key_revision(&there, "main").is_none());
        assert!(!s.has_header(&there, "openai-organization"));
        assert!(s.header_values(&there).is_empty());
        s.remove_endpoint("a");
        assert!(!s.has_key(&here, "main"));
        assert!(!s.has_header(&here, "openai-organization"));
    }

    #[test]
    fn debug_output_never_shows_a_value() {
        let s = check_secret("sk-very-secret").unwrap();
        assert!(!format!("{s:?} {s}").contains("sk-very-secret"));
    }
}
