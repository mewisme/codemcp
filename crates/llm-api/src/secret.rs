//! Credential wrapper with redacted formatting.

use std::fmt;

/// A credential that never prints itself.
///
/// `Debug` and `Display` render a fixed placeholder, so a `Config`, an error or a log line that
/// contains a `Secret` cannot leak it. The value is only readable inside this crate (the adapters
/// that put it on the wire).
#[derive(Clone)]
pub struct Secret(String);

impl Secret {
    /// Wrap a credential.
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// True when the credential is empty (no auth header is sent).
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Whether both hold the same value; says nothing about what it is.
    pub fn same(&self, other: &Self) -> bool {
        self.expose() == other.expose()
    }

    /// The raw value. Only adapters call this.
    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(<redacted>)")
    }
}

impl fmt::Display for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl From<String> for Secret {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for Secret {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}
