//! Credentials of model endpoints. They live in this process's memory only: never written to disk, never logged, never
//! part of a view. A gateway restart forgets them; the editor sends them again from its secret storage when it links.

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

/// (endpoint, account label) -> API key and (endpoint, header name) -> header value.
#[derive(Default)]
pub struct SecretStore {
    keys: Mutex<HashMap<(String, String), (Secret, u64)>>,
    headers: Mutex<HashMap<(String, String), (Secret, u64)>>,
    revision: AtomicU64,
}

impl SecretStore {
    /// Stores the key of an account.
    pub fn set_key(&self, endpoint: &str, account: &str, key: Secret) {
        let rev = self.revision.fetch_add(1, Ordering::Relaxed);
        lock(&self.keys).insert((endpoint.to_owned(), account.to_owned()), (key, rev));
    }

    /// Forgets the key of an account. True when there was one.
    pub fn clear_key(&self, endpoint: &str, account: &str) -> bool {
        lock(&self.keys)
            .remove(&(endpoint.to_owned(), account.to_owned()))
            .is_some()
    }

    /// The key of an account.
    pub fn key(&self, endpoint: &str, account: &str) -> Option<Secret> {
        lock(&self.keys)
            .get(&(endpoint.to_owned(), account.to_owned()))
            .map(|(k, _)| k.clone())
    }

    /// Changes whenever the key of the account is set again (the value itself is never readable here).
    pub fn key_revision(&self, endpoint: &str, account: &str) -> Option<u64> {
        lock(&self.keys)
            .get(&(endpoint.to_owned(), account.to_owned()))
            .map(|(_, r)| *r)
    }

    /// Whether the account has a key.
    pub fn has_key(&self, endpoint: &str, account: &str) -> bool {
        lock(&self.keys).contains_key(&(endpoint.to_owned(), account.to_owned()))
    }

    /// Stores a header value.
    pub fn set_header(&self, endpoint: &str, name: &str, value: Secret) {
        let rev = self.revision.fetch_add(1, Ordering::Relaxed);
        lock(&self.headers).insert(
            (endpoint.to_owned(), name.to_ascii_lowercase()),
            (value, rev),
        );
    }

    /// Forgets a header value. True when there was one.
    pub fn clear_header(&self, endpoint: &str, name: &str) -> bool {
        lock(&self.headers)
            .remove(&(endpoint.to_owned(), name.to_ascii_lowercase()))
            .is_some()
    }

    /// Whether the header has a value.
    pub fn has_header(&self, endpoint: &str, name: &str) -> bool {
        lock(&self.headers).contains_key(&(endpoint.to_owned(), name.to_ascii_lowercase()))
    }

    /// The values of the named headers that have one.
    pub fn header_values<'a>(
        &self,
        endpoint: &str,
        names: impl Iterator<Item = &'a str>,
    ) -> BTreeMap<String, (Secret, u64)> {
        let map = lock(&self.headers);
        names
            .filter_map(|n| {
                let lower = n.to_ascii_lowercase();
                map.get(&(endpoint.to_owned(), lower.clone()))
                    .map(|v| (lower, v.clone()))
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

    #[test]
    fn credentials_are_checked_and_scoped_to_their_endpoint() {
        assert!(check_secret("").is_err());
        assert!(check_secret("a\nb").is_err());
        assert!(check_secret(&"x".repeat(MAX_SECRET_BYTES + 1)).is_err());
        let s = SecretStore::default();
        s.set_key("a", "main", check_secret("k").unwrap());
        assert!(s.has_key("a", "main"));
        assert!(!s.has_key("b", "main"));
        s.set_header("a", "OpenAI-Organization", Secret::new("org"));
        assert!(s.has_header("a", "openai-organization"));
        s.remove_endpoint("a");
        assert!(!s.has_key("a", "main"));
        assert!(!s.has_header("a", "openai-organization"));
    }

    #[test]
    fn debug_output_never_shows_a_value() {
        let s = check_secret("sk-very-secret").unwrap();
        assert!(!format!("{s:?} {s}").contains("sk-very-secret"));
    }
}
