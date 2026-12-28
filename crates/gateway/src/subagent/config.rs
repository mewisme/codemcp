//! Settings of subagents (`subagent/config.json`): non-secret, atomically written, validated on every change. Off by
//! default; the scope ceiling never includes `control` and defaults to `read`.

use super::policy::RunPolicy;
use crate::model_api::store::{StoreFault, adopt, read_json, write_json_atomic};
use codemcp_agent_runtime::Budget;
use codemcp_path_policy::PolicySpec;
use codemcp_protocol::Category;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

/// Version of the file shape.
pub const FILE_VERSION: u64 = 1;
/// Most runs at once, whatever the owner sets.
pub const MAX_RUNNING: usize = 4;
/// Most denied path patterns.
const MAX_PATH_DENY: usize = 64;

/// A rejected setting, in words for the owner.
#[derive(Debug, PartialEq, Eq)]
pub struct ConfigError(pub String);

/// Defaults of the budget every run is held to (a request may ask for other values up to the hard limits).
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
pub struct SubagentConfig {
    /// The owner turned subagents on.
    pub enabled: bool,
    /// The most a run may be granted. Never `control`.
    pub scope_ceiling: Vec<Category>,
    /// Budget defaults.
    pub budget: BudgetDefaults,
    /// Runs at once (1..=[`MAX_RUNNING`]).
    pub max_running: usize,
    /// Path patterns no run may read or write (gitignore-style, relative to the workspace root).
    pub path_deny: Vec<String>,
}

impl Default for SubagentConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            scope_ceiling: vec![Category::Read],
            budget: BudgetDefaults::default(),
            max_running: MAX_RUNNING,
            path_deny: Vec::new(),
        }
    }
}

/// The delegable scope named by `s`.
pub fn parse_scope(s: &str) -> Option<Category> {
    match s {
        "read" => Some(Category::Read),
        "write" => Some(Category::Write),
        "execute" => Some(Category::Execute),
        "network" => Some(Category::Network),
        _ => None,
    }
}

/// The settings earlier releases kept for the same thing: `managed/backends/model-api.json` (on, scopes, budget) and
/// `managed/config.json` (agents at once and denied paths; only its version 2 has them). `None` when there are none.
fn legacy(managed_dir: &Path) -> Result<Option<Value>, StoreFault> {
    let backend = read_json(&managed_dir.join("backends").join("model-api.json"), 0)?;
    let core = read_json(&managed_dir.join("config.json"), 2)?
        .filter(|v| v.get("version").and_then(Value::as_u64) == Some(2));
    if backend.is_none() && core.is_none() {
        return Ok(None);
    }
    let mut patch = serde_json::Map::new();
    for (from, key, to) in [
        (&backend, "enabled", "enabled"),
        (&backend, "scopeCeiling", "scopeCeiling"),
        (&backend, "budget", "budget"),
        (&core, "maxAgents", "maxRunning"),
        (&core, "pathDeny", "pathDeny"),
    ] {
        if let Some(v) = from.as_ref().and_then(|o| o.get(key)) {
            patch.insert(to.to_owned(), v.clone());
        }
    }
    let c = SubagentConfig::default()
        .apply(&Value::Object(patch))
        .map_err(|e| StoreFault::Malformed(e.0))?;
    Ok(Some(c.to_json()))
}

/// Loads `<state>/subagent/config.json`, taking over the settings of earlier releases once.
pub fn open(state_dir: &Path) -> Result<SubagentConfig, StoreFault> {
    let path = file(state_dir);
    let old = match legacy(&state_dir.join("managed")) {
        Ok(v) => v,
        // Settings already taken over no longer depend on the old files.
        Err(_) if path.exists() && adopt(&path, None, FILE_VERSION).is_ok() => None,
        Err(e) => return Err(e),
    };
    adopt(&path, old.as_ref(), FILE_VERSION)?;
    SubagentConfig::load(&path)
}

/// The settings file.
pub fn file(state_dir: &Path) -> std::path::PathBuf {
    state_dir.join("subagent").join("config.json")
}

fn path_patterns(v: &Value) -> Result<Vec<String>, ConfigError> {
    let list = v
        .as_array()
        .ok_or_else(|| ConfigError("pathDeny must be a list of strings".to_owned()))?;
    let mut out: Vec<String> = Vec::new();
    for item in list {
        let s = item
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
            .ok_or_else(|| ConfigError("pathDeny holds an invalid entry".to_owned()))?;
        if !out.iter().any(|o| o == s) {
            out.push(s.to_owned());
        }
    }
    if out.len() > MAX_PATH_DENY {
        return Err(ConfigError("pathDeny holds too many entries".to_owned()));
    }
    Ok(out)
}

impl SubagentConfig {
    /// The file shape.
    pub fn to_json(&self) -> Value {
        json!({
            "version": FILE_VERSION,
            "enabled": self.enabled,
            "scopeCeiling": self.scope_ceiling.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
            "budget": self.budget.to_json(),
            "maxRunning": self.max_running,
            "pathDeny": self.path_deny,
        })
    }

    /// The digest of these settings. A writer sends back the one it showed the owner, so that a decision made on other
    /// settings changes nothing.
    pub fn revision(&self) -> String {
        crate::model_api::endpoints::revision(&self.to_json())
    }

    /// The denied paths as a policy layer.
    pub fn denied(&self) -> PolicySpec {
        PolicySpec {
            read: None,
            write: None,
            deny: self.path_deny.clone(),
            roots: None,
        }
    }

    /// What the owner's windows read: the file shape without its version.
    pub fn view(&self) -> Value {
        let mut v = self.to_json();
        if let Some(o) = v.as_object_mut() {
            o.remove("version");
        }
        v
    }

    /// A pattern that does not compile would refuse every run instead of protecting a path.
    pub fn check_paths(&self) -> Result<(), ConfigError> {
        let mut p = RunPolicy::default();
        p.path_layers.push(self.denied());
        p.validate()
            .map_err(|e| ConfigError(format!("pathDeny: {e}")))
    }

    /// Reads the file. A missing file is the default; an invalid one is a fault: guessing could lift a restriction the
    /// owner set. With a denied path that is no pattern (earlier releases saved those) subagents are off, and the owner
    /// can take it out.
    pub fn load(path: &Path) -> Result<Self, StoreFault> {
        let Some(mut v) = read_json(path, FILE_VERSION)? else {
            return Ok(Self::default());
        };
        if let Some(o) = v.as_object_mut() {
            o.remove("version");
        }
        let mut c = Self::default()
            .apply(&v)
            .map_err(|e| StoreFault::Malformed(e.0))?;
        c.enabled &= c.check_paths().is_ok();
        Ok(c)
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
                "maxRunning" => {
                    c.max_running = v
                        .as_u64()
                        .and_then(|n| usize::try_from(n).ok())
                        .filter(|n| (1..=MAX_RUNNING).contains(n))
                        .ok_or_else(|| {
                            ConfigError(format!("maxRunning must be between 1 and {MAX_RUNNING}"))
                        })?;
                }
                "pathDeny" => c.path_deny = path_patterns(v)?,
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
        let c = SubagentConfig::default();
        assert!(!c.enabled);
        assert_eq!(c.scope_ceiling, vec![Category::Read]);
        assert!(c.budget.to_budget().validate().is_ok());
    }

    #[test]
    fn patches_are_validated_as_a_whole() {
        let c = SubagentConfig::default();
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
            json!({"maxRunning": 0}),
            json!({"maxRunning": 5}),
            json!({"pathDeny": [""]}),
            json!({"pathDeny": "secret/**"}),
            json!({"unknown": 1}),
            json!({"enabled": "yes"}),
        ] {
            assert!(c.apply(&bad).is_err(), "{bad}");
        }
    }

    struct State(std::path::PathBuf);

    impl Drop for State {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn state(name: &str) -> State {
        let d = std::env::temp_dir().join(format!("codemcp-subcfg-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("managed").join("backends")).unwrap();
        State(d)
    }

    #[test]
    fn the_file_round_trips_and_a_damaged_one_is_a_fault() {
        let s = state("trip");
        let path = file(&s.0);
        let c = SubagentConfig::default()
            .apply(&json!({"enabled": true, "scopeCeiling": ["read", "network"], "maxRunning": 2, "pathDeny": ["a/**"]}))
            .unwrap();
        c.save(&path).unwrap();
        assert_eq!(SubagentConfig::load(&path), Ok(c));
        std::fs::write(&path, r#"{"version": 1, "pathDeny": 3}"#).unwrap();
        assert!(SubagentConfig::load(&path).is_err());
    }

    #[test]
    fn earlier_settings_are_taken_over_once_with_their_restrictions() {
        let s = state("old");
        let managed = s.0.join("managed");
        let backend = managed.join("backends").join("model-api.json");
        std::fs::write(
            &backend,
            r#"{"enabled": true, "scopeCeiling": ["read", "write"], "budget": {"maxTurns": 7}}"#,
        )
        .unwrap();
        std::fs::write(
            managed.join("config.json"),
            r#"{"version": 2, "maxAgents": 2, "pathDeny": ["secret/**"], "claimGuard": true}"#,
        )
        .unwrap();
        let c = open(&s.0).unwrap();
        assert!(c.enabled);
        assert_eq!(c.scope_ceiling, vec![Category::Read, Category::Write]);
        assert_eq!((c.budget.max_turns, c.max_running), (7, 2));
        assert_eq!(c.path_deny, vec!["secret/**".to_owned()]);

        let mine = c.apply(&json!({"enabled": false})).unwrap();
        mine.save(&file(&s.0)).unwrap();
        assert_eq!(open(&s.0), Ok(mine.clone()), "the owner's change stays");
        std::fs::write(&backend, "{").unwrap();
        assert_eq!(open(&s.0), Ok(mine), "the old files no longer matter");
    }

    #[test]
    fn a_denied_path_that_is_no_pattern_leaves_subagents_off_and_stays_listed() {
        let many: Vec<String> = (0..60)
            .map(|i| format!("{i}/{}", "x".repeat(240)))
            .collect();
        for (i, bad) in [vec!["../x".to_owned()], vec!["!x".to_owned()], many]
            .into_iter()
            .enumerate()
        {
            let s = state(&format!("pattern-{i}"));
            let managed = s.0.join("managed");
            std::fs::write(
                managed.join("backends").join("model-api.json"),
                r#"{"enabled": true}"#,
            )
            .unwrap();
            std::fs::write(
                managed.join("config.json"),
                json!({"version": 2, "pathDeny": bad}).to_string(),
            )
            .unwrap();
            let c = open(&s.0).unwrap();
            assert!(!c.enabled, "{i}");
            assert_eq!(c.path_deny, bad);
            assert!(c.check_paths().is_err());
        }
    }

    #[test]
    fn damaged_earlier_settings_are_a_fault_and_nothing_is_written() {
        let s = state("bad");
        std::fs::write(s.0.join("managed").join("config.json"), "{").unwrap();
        assert!(open(&s.0).is_err());
        assert!(!file(&s.0).exists());
    }

    #[test]
    fn a_fresh_install_is_off_and_writes_nothing() {
        let s = state("fresh");
        assert_eq!(open(&s.0), Ok(SubagentConfig::default()));
        assert!(!file(&s.0).exists());
    }
}
