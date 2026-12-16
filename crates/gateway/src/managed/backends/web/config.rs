//! Owner configuration of one managed web backend (`managed/backends/<id>.json`, for ChatGPT `chatgpt-web.json`):
//! non-secret, atomically written, validated on every change. The site's wording and its checks come from the
//! [`SiteProfile`].

use super::SiteProfile;
use crate::managed::config::{ConfigError, write_json_atomic};
use serde_json::{Value, json};
use std::path::Path;

/// Settings of earlier releases that name a browser other than Camoufox (or the connector app id); an old file that
/// still holds them loads without them.
const LEGACY_KEYS: [&str; 4] = ["adapter", "chromePath", "userDataDir", "connectorAppId"];

/// Hard ceiling of agents of this backend running at once.
pub const MAX_AGENTS_LIMIT: usize = 4;
/// Default time the runtime keeps the tab after a completion, so the model's final message can finish rendering.
pub const DEFAULT_RESPONSE_GRACE_MS: u64 = 8_000;
/// Default time a final answer without `agent_complete` is given before the attempt counts as ended without one.
pub const DEFAULT_NO_COMPLETION_GRACE_MS: u64 = 30_000;

/// The settings. `connector_name` is the name of the owner's connector as the site shows it; unless the profile names
/// a default it has none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebConfig {
    /// Managed agents of this backend are on (the owner acknowledged the terms-of-service risk).
    pub enabled: bool,
    /// When the owner acknowledged the risk, epoch ms.
    pub terms_acknowledged_ms: Option<u64>,
    /// Name of the connector in the site's composer. Empty means not configured.
    pub connector_name: String,
    /// Agents that may run at once (1..=4).
    pub max_agents: usize,
    /// Time the tab stays after a completion.
    pub response_grace_ms: u64,
    /// Time a final answer without a completion waits for a late `agent_complete`.
    pub no_completion_grace_ms: u64,
    /// The most capable model tier a spawn may pick (1 small .. 4 flagship; a model whose name says nothing about its
    /// tier is always allowed). A subagent rarely needs a flagship, so the default stops at 3.
    pub max_model_tier: u8,
    /// The highest reasoning effort a spawn may pick, by its common name (`low`, `medium`, `high`, `extra-high`, `max`...).
    pub max_effort: String,
}

/// Default ceiling of the model tier: balanced reasoning, not the flagship.
pub const DEFAULT_MAX_MODEL_TIER: u8 = 3;
/// Default ceiling of the reasoning effort.
pub const DEFAULT_MAX_EFFORT: &str = "high";

impl WebConfig {
    /// The settings of a backend nobody configured yet: off, with the profile's connector defaults.
    pub fn defaults(profile: &SiteProfile) -> Self {
        Self {
            enabled: false,
            terms_acknowledged_ms: None,
            connector_name: profile.default_connector_name.to_owned(),
            max_agents: 2,
            response_grace_ms: DEFAULT_RESPONSE_GRACE_MS,
            no_completion_grace_ms: DEFAULT_NO_COMPLETION_GRACE_MS,
            max_model_tier: DEFAULT_MAX_MODEL_TIER,
            max_effort: DEFAULT_MAX_EFFORT.to_owned(),
        }
    }
}

fn bad<T>(m: &str) -> Result<T, ConfigError> {
    Err(ConfigError(m.to_owned()))
}

impl WebConfig {
    /// The file shape (camelCase, no secrets).
    pub fn to_json(&self) -> Value {
        json!({
            "enabled": self.enabled,
            "termsAcknowledgedMs": self.terms_acknowledged_ms,
            "connectorName": self.connector_name,
            "maxAgents": self.max_agents,
            "responseGraceMs": self.response_grace_ms,
            "noCompletionGraceMs": self.no_completion_grace_ms,
            "maxModelTier": self.max_model_tier,
            "maxEffort": self.max_effort,
        })
    }

    /// Reads the file; a missing or unreadable file is the default (managed agents off). Stored values that no longer
    /// validate fall back to the defaults of their field rather than being trusted.
    pub fn load(path: &Path, profile: &SiteProfile) -> Self {
        let mut c = Self::defaults(profile);
        let Ok(text) = std::fs::read_to_string(path) else {
            return c;
        };
        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            return c;
        };
        let mut patch = v.clone();
        if let Some(o) = patch.as_object_mut() {
            o.remove("enabled");
            o.remove("termsAcknowledgedMs");
            // Keys of the removed browser choices (Integrated Browser, installed Chrome, connector app id) are dropped;
            // the rest of an old file still loads. The old Chrome profile directory is never touched.
            for legacy in LEGACY_KEYS {
                o.remove(legacy);
            }
        }
        if let Ok(valid) = c.apply(&patch, profile) {
            c = valid;
        }
        if v["enabled"].as_bool() == Some(true) && v["termsAcknowledgedMs"].as_u64().is_some() {
            c.enabled = true;
            c.terms_acknowledged_ms = v["termsAcknowledgedMs"].as_u64();
        }
        c
    }

    /// Writes the file atomically (temporary file, then rename).
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        write_json_atomic(path, &self.to_json())
    }

    /// A copy with the fields of `patch` applied and validated. Enabling needs `acknowledgeTerms: true`.
    pub fn apply(&self, patch: &Value, profile: &SiteProfile) -> Result<Self, ConfigError> {
        let Some(p) = patch.as_object() else {
            return bad("the settings must be an object");
        };
        let mut c = self.clone();
        for k in p.keys() {
            if !matches!(
                k.as_str(),
                "enabled"
                    | "connectorName"
                    | "maxAgents"
                    | "acknowledgeTerms"
                    | "responseGraceMs"
                    | "noCompletionGraceMs"
                    | "maxModelTier"
                    | "maxEffort"
            ) {
                return bad("unknown setting");
            }
        }
        if let Some(v) = p.get("connectorName") {
            let name = v.as_str().map(str::trim).unwrap_or("\0");
            if name.len() > 64 || name.contains(['\0', '\n', '\r']) {
                return bad("connectorName must be text of at most 64 characters");
            }
            c.connector_name = name.to_owned();
        }
        if let Some(v) = p.get("maxAgents") {
            match v.as_u64().and_then(|n| usize::try_from(n).ok()) {
                Some(n) if (1..=MAX_AGENTS_LIMIT).contains(&n) => c.max_agents = n,
                _ => return bad("maxAgents must be between 1 and 4"),
            }
        }
        if let Some(v) = p.get("responseGraceMs") {
            match v.as_u64() {
                Some(n) if n <= 60_000 => c.response_grace_ms = n,
                _ => return bad("responseGraceMs must be at most 60000"),
            }
        }
        if let Some(v) = p.get("noCompletionGraceMs") {
            match v.as_u64() {
                Some(n) if n <= 300_000 => c.no_completion_grace_ms = n,
                _ => return bad("noCompletionGraceMs must be at most 300000"),
            }
        }
        if let Some(v) = p.get("maxModelTier") {
            match v.as_u64() {
                Some(n @ 1..=4) => {
                    c.max_model_tier = u8::try_from(n).unwrap_or(DEFAULT_MAX_MODEL_TIER)
                }
                _ => return bad("maxModelTier must be between 1 (small) and 4 (flagship)"),
            }
        }
        if let Some(v) = p.get("maxEffort") {
            match v.as_str().map(str::trim) {
                Some(s) if codemcp_web_agent::effort_rank(s) > 0 => c.max_effort = s.to_owned(),
                _ => {
                    return bad(
                        "maxEffort must be one of none, minimal, instant, light, low, medium, high, extra-high, max, ultra, pro, persistent",
                    );
                }
            }
        }
        if let Some(v) = p.get("enabled") {
            let Some(on) = v.as_bool() else {
                return bad("enabled must be true or false");
            };
            if on && !self.enabled {
                if p.get("acknowledgeTerms").and_then(Value::as_bool) != Some(true) {
                    return bad(&format!(
                        "enabling needs acknowledgeTerms:true: managed {} agents {}; this is your decision and your risk",
                        profile.site().label(),
                        profile.automation_risk("automate")
                    ));
                }
                c.terms_acknowledged_ms = Some(now_ack_ms());
            }
            c.enabled = on;
        }
        Ok(c)
    }

    /// Why the configuration cannot run an agent, when it cannot.
    pub fn missing(&self, profile: &SiteProfile) -> Option<String> {
        if self.connector_name.trim().is_empty() {
            return Some(format!(
                "no connector name is configured: set the name of your CodeMCP connector as {} shows it (Settings > Managed agents)",
                profile.site().name()
            ));
        }
        None
    }
}

fn now_ack_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_with_removed_browser_keys_still_loads_the_rest() {
        let p = SiteProfile::chatgpt();
        let dir = std::env::temp_dir().join(format!("cm-web-cfg-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("chatgpt-web.json");
        std::fs::write(
            &file,
            json!({"adapter": "installed", "chromePath": "C:\\x\\chrome.exe", "userDataDir": "C:\\p",
                   "connectorAppId": "app://x", "connectorName": "Mine", "maxAgents": 3})
            .to_string(),
        )
        .unwrap();
        let c = WebConfig::load(&file, &p);
        assert_eq!((c.connector_name.as_str(), c.max_agents), ("Mine", 3));
        let saved = c.to_json();
        for k in LEGACY_KEYS {
            assert!(saved.get(k).is_none(), "{k} is no longer written");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn enabling_needs_the_acknowledgement_and_unknown_keys_are_refused() {
        let p = SiteProfile::chatgpt();
        let c = WebConfig::defaults(&p);
        assert!(c.apply(&json!({"enabled": true}), &p).is_err());
        let on = c
            .apply(&json!({"enabled": true, "acknowledgeTerms": true}), &p)
            .unwrap();
        assert!(on.enabled && on.terms_acknowledged_ms.is_some());
        assert!(c.apply(&json!({"bogus": 1}), &p).is_err());
        assert!(c.apply(&json!({"maxAgents": 5}), &p).is_err());
        assert!(c.apply(&json!({"maxAgents": 0}), &p).is_err());
        assert_eq!(c.apply(&json!({"maxAgents": 4}), &p).unwrap().max_agents, 4);
        assert_eq!((c.max_model_tier, c.max_effort.as_str()), (3, "high"));
        let raised = c
            .apply(&json!({"maxModelTier": 4, "maxEffort": "extra-high"}), &p)
            .unwrap();
        assert_eq!(
            (raised.max_model_tier, raised.max_effort.as_str()),
            (4, "extra-high")
        );
        assert!(c.apply(&json!({"maxModelTier": 5}), &p).is_err());
        assert!(c.apply(&json!({"maxModelTier": 0}), &p).is_err());
        assert!(c.apply(&json!({"maxEffort": "turbo"}), &p).is_err());
        for gone in ["adapter", "chromePath", "userDataDir", "connectorAppId"] {
            assert!(c.apply(&json!({gone: "x"}), &p).is_err(), "{gone}");
        }
        let err = c.apply(&json!({"enabled": true}), &p).unwrap_err().0;
        assert_eq!(
            err,
            "enabling needs acknowledgeTerms:true: managed ChatGPT Web agents automate chatgpt.com, which OpenAI's terms do not permit; this is your decision and your risk"
        );
    }

    #[test]
    fn a_stored_enabled_flag_without_an_acknowledgement_is_not_trusted() {
        let dir = std::env::temp_dir().join(format!("cm-mcfg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let file = dir.join("config.json");
        let p = SiteProfile::chatgpt();
        let mut c = WebConfig {
            enabled: true,
            ..WebConfig::defaults(&p)
        };
        c.save(&file).unwrap();
        assert!(!WebConfig::load(&file, &p).enabled);
        c.terms_acknowledged_ms = Some(5);
        c.save(&file).unwrap();
        assert!(WebConfig::load(&file, &p).enabled);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
