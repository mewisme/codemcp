//! The browser configuration Camoufox reads from `CAMOU_CONFIG_<n>` environment variables: a JSON object cut into
//! chunks because one environment value is limited in length.

use serde_json::{Map, Value};
use std::collections::BTreeMap;

/// Longest chunk: Windows limits one value to 2047 characters.
#[cfg(windows)]
const CHUNK: usize = 2047;
/// Longest chunk elsewhere.
#[cfg(not(windows))]
const CHUNK: usize = 32767;

/// A Camoufox configuration object.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CamouConfig {
    values: Map<String, Value>,
}

impl CamouConfig {
    /// An empty configuration (the browser's own defaults).
    pub fn new() -> Self {
        Self::default()
    }

    /// Lets `mw:`-prefixed scripts run in the page's own JavaScript world. Off by default: the default world is
    /// isolated from page scripts, which is what keeps a hostile page from tampering with automation.
    #[must_use]
    pub fn allow_main_world(mut self, on: bool) -> Self {
        if on {
            self.values
                .insert("allowMainWorld".into(), Value::Bool(true));
        } else {
            self.values.remove("allowMainWorld");
        }
        self
    }

    /// Whether the configuration carries nothing.
    pub fn is_empty(&self) -> bool {
        self.values.is_empty()
    }

    /// The `CAMOU_CONFIG_<n>` variables for the browser's environment (none for an empty configuration).
    pub fn env(&self) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        if self.values.is_empty() {
            return out;
        }
        let text = Value::Object(self.values.clone()).to_string();
        let chars: Vec<char> = text.chars().collect();
        for (i, part) in chars.chunks(CHUNK).enumerate() {
            out.insert(format!("CAMOU_CONFIG_{}", i + 1), part.iter().collect());
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_object_is_chunked_without_gaps_and_reassembles() {
        let mut c = CamouConfig::new();
        assert!(c.env().is_empty());
        c = c.allow_main_world(true);
        let one = c.env();
        assert_eq!(one.len(), 1);
        assert_eq!(one["CAMOU_CONFIG_1"], r#"{"allowMainWorld":true}"#);
        c.values
            .insert("filler".into(), Value::String("x".repeat(CHUNK * 2 + 10)));
        let env = c.env();
        assert_eq!(env.len(), 3);
        let joined: String = (1..=3)
            .map(|i| env[&format!("CAMOU_CONFIG_{i}")].clone())
            .collect();
        let back: Value = serde_json::from_str(&joined).unwrap();
        assert_eq!(back["allowMainWorld"], true);
        let off = c
            .allow_main_world(false)
            .env()
            .into_values()
            .collect::<String>();
        assert!(!off.contains("allowMainWorld"));
    }
}
