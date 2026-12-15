//! Settings of the model-API backend (`managed/backends/model-api.json`): non-secret, atomically written, validated on
//! every change. Off by default; the scope ceiling never includes `control` and defaults to `read`.

use crate::managed::config::{ConfigError, write_json_atomic};
use codemcp_agent_runtime::Budget;
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

/// Defaults of the budget every agent of this backend runs under (a spawn may ask for other values up to the hard
/// limits).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BudgetDefaults {
    /// Model requests.
    pub max_turns: u32,
    /// Tool calls.
    pub max_tool_calls: u32,
    /// Total tokens.
    pub max_tokens: u64,
    /// Wall-clock seconds.
    pub max_wall_seconds: u64,
}

/// Hard limits no setting or request can exceed.
pub const HARD: BudgetDefaults = BudgetDefaults {
    max_turns: 500,
    max_tool_calls: 2_000,
    max_tokens: 50_000_000,
    max_wall_seconds: 6 * 3600,
};

impl Default for BudgetDefaults {
    fn default() -> Self {
        Self {
            max_turns: 30,
            max_tool_calls: 100,
            max_tokens: 1_000_000,
            max_wall_seconds: 20 * 60,
        }
    }
}

impl BudgetDefaults {
    /// The loop's form.
    pub fn to_budget(self) -> Budget {
        Budget {
            max_turns: self.max_turns,
            max_tool_calls: self.max_tool_calls,
            max_tokens: self.max_tokens,
            max_wall: Duration::from_secs(self.max_wall_seconds),
        }
    }

    /// The file and view shape.
    pub fn to_json(self) -> Value {
        json!({
            "maxTurns": self.max_turns,
            "maxToolCalls": self.max_tool_calls,
            "maxTokens": self.max_tokens,
            "maxWallSeconds": self.max_wall_seconds,
        })
    }

    /// These defaults with the fields of `patch` (an object of positive whole numbers) applied, none above the hard
    /// limits.
    pub fn apply(self, patch: &Value) -> Result<Self, ConfigError> {
        let Some(p) = patch.as_object() else {
            return Err(ConfigError("budget must be an object".to_owned()));
        };
        let mut b = self;
        for (k, v) in p {
            let n = v.as_u64().filter(|n| *n >= 1).ok_or_else(|| {
                ConfigError("budget values must be positive whole numbers".to_owned())
            })?;
            let over = || ConfigError(format!("budget {k} is above its limit"));
            match k.as_str() {
                "maxTurns" => {
                    b.max_turns = u32::try_from(n)
                        .ok()
                        .filter(|n| *n <= HARD.max_turns)
                        .ok_or_else(over)?;
                }
                "maxToolCalls" => {
                    b.max_tool_calls = u32::try_from(n)
                        .ok()
                        .filter(|n| *n <= HARD.max_tool_calls)
                        .ok_or_else(over)?;
                }
                "maxTokens" => {
                    b.max_tokens = Some(n).filter(|n| *n <= HARD.max_tokens).ok_or_else(over)?;
                }
                "maxWallSeconds" => {
                    b.max_wall_seconds = Some(n)
                        .filter(|n| *n <= HARD.max_wall_seconds)
                        .ok_or_else(over)?;
                }
                _ => return Err(ConfigError("unknown budget field".to_owned())),
            }
        }
        Ok(b)
    }
}

/// The settings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeConfig {
    /// The owner turned the backend on.
    pub enabled: bool,
    /// The most a spawn on this backend may be granted. Never `control`.
    pub scope_ceiling: Vec<Category>,
    /// Budget defaults.
    pub budget: BudgetDefaults,
}

impl Default for NativeConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            scope_ceiling: vec![Category::Read],
            budget: BudgetDefaults::default(),
        }
    }
}

fn parse_scope(s: &str) -> Option<Category> {
    match s {
        "read" => Some(Category::Read),
        "write" => Some(Category::Write),
        "execute" => Some(Category::Execute),
        "network" => Some(Category::Network),
        _ => None,
    }
}

impl NativeConfig {
    /// The file shape.
    pub fn to_json(&self) -> Value {
        json!({
            "enabled": self.enabled,
            "scopeCeiling": self.scope_ceiling.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
            "budget": self.budget.to_json(),
        })
    }

    /// Reads the file; a missing or invalid file (or field) is the default.
    pub fn load(path: &Path) -> Self {
        let mut c = Self::default();
        let Ok(text) = std::fs::read_to_string(path) else {
            return c;
        };
        let Ok(Value::Object(v)) = serde_json::from_str::<Value>(&text) else {
            return c;
        };
        for (k, val) in v {
            let mut one = serde_json::Map::new();
            one.insert(k, val);
            if let Ok(next) = c.apply(&Value::Object(one)) {
                c = next;
            }
        }
        c
    }

    /// Writes the file atomically.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        write_json_atomic(path, &self.to_json())
    }

    /// A copy with the fields of `patch` applied and validated.
    pub fn apply(&self, patch: &Value) -> Result<Self, ConfigError> {
        let Some(p) = patch.as_object() else {
            return Err(ConfigError("the settings must be an object".to_owned()));
        };
        let mut c = self.clone();
        for (k, v) in p {
            match k.as_str() {
                "enabled" => {
                    c.enabled = v
                        .as_bool()
                        .ok_or_else(|| ConfigError("enabled must be true or false".to_owned()))?;
                }
                "scopeCeiling" => {
                    let list = v
                        .as_array()
                        .ok_or_else(|| ConfigError("scopeCeiling must be a list".to_owned()))?;
                    let mut out = Vec::new();
                    for item in list {
                        let s = item.as_str().unwrap_or("");
                        if s == "control" {
                            return Err(ConfigError(
                                "the control scope is never delegated".to_owned(),
                            ));
                        }
                        let cat = parse_scope(s).ok_or_else(|| {
                            ConfigError(
                                "scopeCeiling holds read, write, execute and network".to_owned(),
                            )
                        })?;
                        if !out.contains(&cat) {
                            out.push(cat);
                        }
                    }
                    if out.is_empty() {
                        return Err(ConfigError("scopeCeiling must not be empty".to_owned()));
                    }
                    c.scope_ceiling = out;
                }
                "budget" => c.budget = c.budget.apply(v)?,
                _ => return Err(ConfigError("unknown setting".to_owned())),
            }
        }
        Ok(c)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_off_read_only_and_bounded() {
        let c = NativeConfig::default();
        assert!(!c.enabled);
        assert_eq!(c.scope_ceiling, vec![Category::Read]);
        assert!(c.budget.to_budget().validate().is_ok());
    }

    #[test]
    fn patches_are_validated_as_a_whole() {
        let c = NativeConfig::default();
        let next = c
            .apply(&json!({"enabled": true, "scopeCeiling": ["read", "write"], "budget": {"maxTurns": 5}}))
            .unwrap();
        assert!(next.enabled && next.budget.max_turns == 5);
        assert_eq!(next.budget.max_tool_calls, c.budget.max_tool_calls);
        for bad in [
            json!({"scopeCeiling": ["control"]}),
            json!({"scopeCeiling": []}),
            json!({"scopeCeiling": ["root"]}),
            json!({"budget": {"maxTurns": 0}}),
            json!({"budget": {"maxTurns": 100000}}),
            json!({"budget": {"speed": 1}}),
            json!({"unknown": 1}),
            json!({"enabled": "yes"}),
        ] {
            assert!(c.apply(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_file_round_trips() {
        let dir = std::env::temp_dir().join(format!("codemcp-nativecfg-{}", std::process::id()));
        let path = dir.join("model-api.json");
        let c = NativeConfig::default()
            .apply(&json!({"enabled": true, "scopeCeiling": ["read", "network"]}))
            .unwrap();
        c.save(&path).unwrap();
        assert_eq!(NativeConfig::load(&path), c);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
