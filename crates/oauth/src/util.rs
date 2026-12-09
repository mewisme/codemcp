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

/// In-memory sliding-window rate limiter keyed by string.
#[derive(Debug)]
pub(crate) struct RateLimiter {
    max: usize,
    window_ms: i64,
    map: Mutex<HashMap<String, VecDeque<i64>>>,
}

const MAX_LIMITER_KEYS: usize = 4096;

impl RateLimiter {
    pub(crate) fn new(max: u32, window_ms: i64) -> Self {
        Self {
            max: max as usize,
            window_ms,
            map: Mutex::new(HashMap::new()),
        }
    }

    /// Records an attempt; false when the key is over its limit.
    pub(crate) fn allow(&self, key: &str, now: i64) -> bool {
        let mut m = self.map.lock().unwrap_or_else(PoisonError::into_inner);
        if m.len() >= MAX_LIMITER_KEYS && !m.contains_key(key) {
            let w = self.window_ms;
            m.retain(|_, q| q.back().is_some_and(|t| now - *t < w));
            if m.len() >= MAX_LIMITER_KEYS {
                return false;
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
