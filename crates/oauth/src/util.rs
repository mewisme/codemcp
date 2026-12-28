//! Small helpers: randomness, encodings, hashing, constant-time compare, sanitising.

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, PoisonError};
use subtle::ConstantTimeEq;

use crate::error::OAuthError;

/// Fills a fixed array from the operating system RNG; failure is an error, never a weak value.
pub(crate) fn rand_bytes<const N: usize>() -> Result<[u8; N], OAuthError> {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).map_err(|_| OAuthError::Internal)?;
    Ok(b)
}

/// Unpadded base64url.
pub(crate) fn b64url(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        out.push(char::from(T[(n >> 18) as usize & 63]));
        out.push(char::from(T[(n >> 12) as usize & 63]));
        if c.len() > 1 {
            out.push(char::from(T[(n >> 6) as usize & 63]));
        }
        if c.len() > 2 {
            out.push(char::from(T[n as usize & 63]));
        }
    }
    out
}

/// Lowercase hex.
pub(crate) fn hex(bytes: &[u8]) -> String {
    const H: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(char::from(H[usize::from(b >> 4)]));
        s.push(char::from(H[usize::from(b & 15)]));
    }
    s
}

/// SHA-256 digest bytes.
pub(crate) fn sha256(data: &[u8]) -> Vec<u8> {
    Sha256::digest(data).iter().copied().collect()
}

/// SHA-256 as lowercase hex.
pub(crate) fn sha256_hex(s: &str) -> String {
    hex(&sha256(s.as_bytes()))
}

/// Constant-time string equality (length differences are not secret here: all inputs are hashes
/// or fixed-size values).
pub(crate) fn ct_eq(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

/// The short code that names a pending consent to a person: the waiting browser page and the approval page both show
/// it, so the owner can tell their own request from one somebody else sent.
pub fn consent_code(consent_id: &str) -> String {
    // The two pages are compared by eye: no I, L, O, U, 0 or 1.
    const T: &[u8; 30] = b"ABCDEFGHJKMNPQRSTVWXYZ23456789";
    let mut out = String::with_capacity(9);
    for (i, b) in sha256(consent_id.as_bytes()).iter().take(8).enumerate() {
        if i == 4 {
            out.push('-');
        }
        out.push(char::from(T[usize::from(*b) % T.len()]));
    }
    out
}

/// PKCE S256 transform of a verifier.
/// RFC 7636 `S256` challenge for a verifier (useful for clients and tests).
pub fn pkce_challenge(verifier: &str) -> String {
    b64url(&sha256(verifier.as_bytes()))
}

/// RFC 7636 verifier/challenge syntax: 43–128 characters of `[A-Za-z0-9-._~]`.
pub(crate) fn valid_pkce_string(s: &str) -> bool {
    (43..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}

const QUERY_ENC: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// Percent-encodes one query component (space becomes `%20`).
pub(crate) fn enc(s: &str) -> String {
    utf8_percent_encode(s, QUERY_ENC).to_string()
}

fn is_hidden_format_char(c: char) -> bool {
    matches!(c,
        '\u{061C}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2064}'
        | '\u{2066}'..='\u{206F}' | '\u{FEFF}' | '\u{FFF9}'..='\u{FFFB}' | '\u{00AD}')
}

/// Makes untrusted text safe to show as plain text: drops control, bidi and zero-width
/// characters and markup-significant characters, collapses whitespace and caps the length.
pub fn sanitize_display(s: &str, max_chars: usize) -> String {
    let cleaned: String = s
        .chars()
        .filter(|c| !is_hidden_format_char(*c) && !matches!(c, '<' | '>' | '&' | '"' | '\'' | '`'))
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let mut out = String::new();
    for word in cleaned.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
        if out.chars().count() > max_chars {
            break;
        }
    }
    out.chars().take(max_chars).collect()
}

/// In-memory sliding-window rate limiter keyed by string. A full table makes room for a new key by evicting the keys
/// whose newest attempt is oldest, so a flood of distinct keys can never lock new keys out.
#[derive(Debug)]
pub(crate) struct RateLimiter {
    max: usize,
    window_ms: i64,
    keys: usize,
    map: Mutex<HashMap<String, VecDeque<i64>>>,
}

const MAX_LIMITER_KEYS: usize = 4096;

impl RateLimiter {
    pub(crate) fn new(max: u32, window_ms: i64) -> Self {
        Self::with_keys(max, window_ms, MAX_LIMITER_KEYS)
    }

    pub(crate) fn with_keys(max: u32, window_ms: i64, keys: usize) -> Self {
        Self {
            max: max as usize,
            window_ms,
            keys: keys.max(1),
            map: Mutex::new(HashMap::new()),
        }
    }

    /// Records an attempt; false when the key is over its limit.
    pub(crate) fn allow(&self, key: &str, now: i64) -> bool {
        let mut m = self.map.lock().unwrap_or_else(PoisonError::into_inner);
        if m.len() >= self.keys && !m.contains_key(key) {
            let w = self.window_ms;
            m.retain(|_, q| q.back().is_some_and(|t| now - *t < w));
            if m.len() >= self.keys {
                // Still full of live keys: drop the oldest sixteenth (at least one) in one pass.
                let mut by_age: Vec<(i64, String)> = m
                    .iter()
                    .map(|(k, q)| (q.back().copied().unwrap_or(i64::MIN), k.clone()))
                    .collect();
                by_age.sort_unstable();
                for (_, k) in by_age.into_iter().take((self.keys / 16).max(1)) {
                    m.remove(&k);
                }
            }
        }
        let q = m.entry(key.to_owned()).or_default();
        while q.front().is_some_and(|t| now - *t >= self.window_ms) {
            q.pop_front();
        }
        if q.len() >= self.max {
            return false;
        }
        q.push_back(now);
        true
    }

    pub(crate) fn prune(&self, now: i64) {
        let w = self.window_ms;
        let mut m = self.map.lock().unwrap_or_else(PoisonError::into_inner);
        m.retain(|_, q| q.back().is_some_and(|t| now - *t < w));
    }
}

/// The limiter key of a remote address: an IPv6 address counts as its /64 (one subscriber owns a whole /64 and can
/// rotate inside it freely), an IPv4-mapped one as the IPv4 address; anything unparsable is used as given, bounded.
pub(crate) fn remote_key(remote: &str) -> String {
    use std::net::{IpAddr, Ipv6Addr};
    match remote.parse::<IpAddr>() {
        Ok(IpAddr::V6(v6)) => match v6.to_ipv4_mapped() {
            Some(v4) => v4.to_string(),
            None => {
                let s = v6.segments();
                format!("{}/64", Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0))
            }
        },
        Ok(IpAddr::V4(v4)) => v4.to_string(),
        Err(_) => remote.chars().take(128).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_table_evicts_the_oldest_keys_instead_of_locking_new_ones_out() {
        let l = RateLimiter::with_keys(2, 60_000, 32);
        for i in 0..200 {
            assert!(l.allow(&format!("flood{i}"), 1000 + i), "key {i}");
        }
        // a brand-new key is always admitted, and its own limit still holds
        assert!(l.allow("honest", 2000));
        assert!(l.allow("honest", 2000));
        assert!(!l.allow("honest", 2000));
        assert!(l.map.lock().unwrap().len() <= 32);
    }

    #[test]
    fn ipv6_remotes_share_their_slash_64() {
        assert_eq!(
            remote_key("2001:db8:1:2:aaaa:bbbb:cccc:dddd"),
            remote_key("2001:db8:1:2::1")
        );
        assert_ne!(remote_key("2001:db8:1:2::1"), remote_key("2001:db8:1:3::1"));
        assert_eq!(remote_key("::ffff:10.0.0.1"), "10.0.0.1");
        assert_eq!(remote_key("127.0.0.1"), "127.0.0.1");
    }
}
