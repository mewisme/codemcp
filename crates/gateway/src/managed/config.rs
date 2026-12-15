//! Backend-neutral owner configuration of managed agents (`managed/config.json`, version 2): non-secret, atomically
//! written, validated on every change. Each backend keeps its own settings in `managed/backends/<id>.json`.

use codemcp_agents::managed::FanoutMode;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

/// Hard ceiling of agents running at once across all backends.
pub const MAX_AGENTS_LIMIT: usize = 4;
/// Version written to `config.json`. A file without `version` is the single-backend layout of earlier releases.
pub const VERSION: u64 = 2;

/// A rejected setting, in words for the owner.
#[derive(Debug, PartialEq, Eq)]
pub struct ConfigError(pub String);

/// `Err(ConfigError)` with this message.
pub fn bad<T>(m: &str) -> Result<T, ConfigError> {
    Err(ConfigError(m.to_owned()))
}

/// The settings that belong to no backend.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreConfig {
    /// How eagerly the advisory `agent_fanout` tool suggests splitting work across children.
    pub fanout_mode: FanoutMode,
    /// Agents that may run at once across all backends (1..=4).
    pub max_agents: usize,
    /// While a managed agent waits to be claimed, effectful calls of sessions that are not bound to an agent still
    /// ask the owner even in the modes that skip the prompt (the one connector has the owner's rights until the
    /// child proves itself with the claim).
    pub claim_guard: bool,
    /// Backend ids in the owner's order of preference. A spawn that names no backend runs on the first of them that is
    /// ready and may fail over along the list; a backend not listed is never chosen automatically. Empty: every backend
    /// is a candidate, in registration order.
    pub routing_order: Vec<String>,
    /// A spawn that names a backend may fail over to the other ready backends of the routing order. Off by default:
    /// naming a backend means that backend.
    pub routing_spillover: bool,
    /// Path patterns no managed agent may ever read or write (gitignore-style, relative to the workspace root).
    pub path_deny: Vec<String>,
}

impl Default for CoreConfig {
    fn default() -> Self {
        Self {
            fanout_mode: FanoutMode::Auto,
            max_agents: MAX_AGENTS_LIMIT,
            claim_guard: true,
            routing_order: Vec::new(),
            routing_spillover: false,
            path_deny: Vec::new(),
        }
    }
}

impl CoreConfig {
    /// The file shape.
    pub fn to_json(&self) -> Value {
        json!({
            "version": VERSION,
            "fanoutMode": self.fanout_mode.as_str(),
            "maxAgents": self.max_agents,
            "claimGuard": self.claim_guard,
            "routingOrder": self.routing_order,
            "routingSpillover": self.routing_spillover,
            "pathDeny": self.path_deny,
        })
    }

    /// Reads the file; a missing or unreadable file is the default. A stored value that no longer validates falls back
    /// to its default. A file of the earlier layout (no `version`) contributes only its fan-out mode: its other
    /// settings belong to a backend.
    pub fn load(path: &Path) -> Self {
        let mut c = Self::default();
        let Some(v) = read_object(path) else {
            return c;
        };
        let mut patch = Map::new();
        if let Some(m) = v.get("fanoutMode") {
            patch.insert("fanoutMode".to_owned(), m.clone());
        }
        if v.get("version").and_then(Value::as_u64) >= Some(VERSION) {
            for key in [
                "maxAgents",
                "claimGuard",
                "routingOrder",
                "routingSpillover",
                "pathDeny",
            ] {
                if let Some(n) = v.get(key) {
                    patch.insert(key.to_owned(), n.clone());
                }
            }
        }
        for (k, val) in patch {
            let mut one = Map::new();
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
            return bad("the settings must be an object");
        };
        let mut c = self.clone();
        for (k, v) in p {
            match k.as_str() {
                "fanoutMode" => match v.as_str().and_then(FanoutMode::parse) {
                    Some(m) => c.fanout_mode = m,
                    None => {
                        return bad("fanoutMode must be off, auto, conservative or aggressive");
                    }
                },
                "maxAgents" => match v.as_u64().and_then(|n| usize::try_from(n).ok()) {
                    Some(n) if (1..=MAX_AGENTS_LIMIT).contains(&n) => c.max_agents = n,
                    _ => return bad("maxAgents must be between 1 and 4"),
                },
                "claimGuard" => match v.as_bool() {
                    Some(b) => c.claim_guard = b,
                    None => return bad("claimGuard must be true or false"),
                },
                "routingSpillover" => match v.as_bool() {
                    Some(b) => c.routing_spillover = b,
                    None => return bad("routingSpillover must be true or false"),
                },
                "routingOrder" => c.routing_order = id_list(v, "routingOrder", 16, 64)?,
                "pathDeny" => c.path_deny = id_list(v, "pathDeny", 64, 256)?,
                _ => return bad("unknown setting"),
            }
        }
        Ok(c)
    }
}

/// A list of at most `max` distinct non-empty strings of at most `len` bytes without control characters.
fn id_list(v: &Value, what: &str, max: usize, len: usize) -> Result<Vec<String>, ConfigError> {
    let Some(list) = v.as_array() else {
        return bad(&format!("{what} must be a list of strings"));
    };
    let mut out: Vec<String> = Vec::new();
    for item in list {
        match item.as_str() {
            Some(s) if !s.is_empty() && s.len() <= len && !s.chars().any(char::is_control) => {
                if !out.iter().any(|o| o == s) {
                    out.push(s.to_owned());
                }
            }
            _ => return bad(&format!("{what} holds an invalid entry")),
        }
    }
    if out.len() > max {
        return bad(&format!("{what} holds too many entries"));
    }
    Ok(out)
}

/// The file of one backend's settings.
pub fn backend_config_path(dir: &Path, backend: &str) -> PathBuf {
    dir.join("backends").join(format!("{backend}.json"))
}

/// Reads a JSON file whose root is an object.
pub fn read_object(path: &Path) -> Option<Map<String, Value>> {
    let text = std::fs::read_to_string(path).ok()?;
    match serde_json::from_str::<Value>(&text).ok()? {
        Value::Object(o) => Some(o),
        _ => None,
    }
}

/// Writes a JSON file atomically (temporary file, then rename), creating its folder.
pub fn write_json_atomic(path: &Path, value: &Value) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(value)?)?;
    std::fs::rename(&tmp, path)
}

/// One-time, forward-only migration of the single-backend layout: everything except the fan-out mode moves to the
/// settings file of `legacy_backend` (when that file does not exist yet), the original is kept as `config.json.v1`
/// and `config.json` becomes version 2. Each step is atomic and skipped when already done, so an interrupted run
/// continues and a second run changes nothing.
pub fn migrate_v1(dir: &Path, legacy_backend: &str) -> std::io::Result<()> {
    let path = dir.join("config.json");
    let Some(mut v1) = read_object(&path) else {
        return Ok(());
    };
    if v1.contains_key("version") {
        return Ok(());
    }
    let fanout = v1.remove("fanoutMode");
    let backend = backend_config_path(dir, legacy_backend);
    if !backend.exists() {
        write_json_atomic(&backend, &Value::Object(v1))?;
    }
    let keep = dir.join("config.json.v1");
    if !keep.exists() {
        std::fs::copy(&path, &keep)?;
    }
    let core = CoreConfig {
        fanout_mode: fanout
            .as_ref()
            .and_then(Value::as_str)
            .and_then(FanoutMode::parse)
            .unwrap_or(FanoutMode::Auto),
        ..CoreConfig::default()
    };
    core.save(&path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("cm-core-cfg-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn the_core_settings_are_validated_and_unknown_keys_refused() {
        let c = CoreConfig::default();
        assert_eq!(c.apply(&json!({"maxAgents": 2})).unwrap().max_agents, 2);
        assert!(c.apply(&json!({"maxAgents": 0})).is_err());
        assert!(c.apply(&json!({"maxAgents": 5})).is_err());
        assert!(c.apply(&json!({"fanoutMode": "bogus"})).is_err());
        assert!(c.apply(&json!({"connectorName": "x"})).is_err());
        assert!(c.apply(&json!({"enabled": true})).is_err());
    }

    #[test]
    fn a_v1_file_moves_to_a_backend_file_keeps_its_original_and_migrates_once() {
        let dir = temp("v1");
        let v1 = json!({
            "enabled": true, "termsAcknowledgedMs": 1234, "connectorName": "PC", "adapter": "installed",
            "maxAgents": 3, "responseGraceMs": 8000, "noCompletionGraceMs": 30000, "fanoutMode": "aggressive",
        });
        std::fs::write(dir.join("config.json"), v1.to_string()).unwrap();
        migrate_v1(&dir, "some-backend").unwrap();

        let moved = read_object(&backend_config_path(&dir, "some-backend")).unwrap();
        assert_eq!(moved["enabled"], true);
        assert_eq!(
            moved["termsAcknowledgedMs"], 1234,
            "the acknowledgement is kept"
        );
        assert_eq!(moved["connectorName"], "PC");
        assert_eq!(moved["maxAgents"], 3);
        assert!(!moved.contains_key("fanoutMode"));
        let core = read_object(&dir.join("config.json")).unwrap();
        assert_eq!(core["version"], VERSION);
        assert_eq!(core["fanoutMode"], "aggressive");
        assert!(!core.contains_key("connectorName"));
        let original: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("config.json.v1")).unwrap())
                .unwrap();
        assert_eq!(
            original, v1,
            "the original stays byte for byte as it was written"
        );
        assert_eq!(
            CoreConfig::load(&dir.join("config.json")).fanout_mode,
            FanoutMode::Aggressive
        );

        // A second run changes nothing, even if the backend file was edited since.
        let edited = json!({"enabled": false});
        write_json_atomic(&backend_config_path(&dir, "some-backend"), &edited).unwrap();
        let before = std::fs::read_to_string(dir.join("config.json")).unwrap();
        migrate_v1(&dir, "some-backend").unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("config.json")).unwrap(),
            before
        );
        assert_eq!(
            read_object(&backend_config_path(&dir, "some-backend")).unwrap()["enabled"],
            false
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_interrupted_migration_continues_without_losing_the_original() {
        let dir = temp("resume");
        std::fs::write(
            dir.join("config.json"),
            json!({"enabled": true, "termsAcknowledgedMs": 9}).to_string(),
        )
        .unwrap();
        // The backend file was written, then the run stopped before config.json became version 2.
        write_json_atomic(
            &backend_config_path(&dir, "b"),
            &json!({"enabled": true, "termsAcknowledgedMs": 9}),
        )
        .unwrap();
        migrate_v1(&dir, "b").unwrap();
        assert_eq!(
            read_object(&dir.join("config.json")).unwrap()["version"],
            VERSION
        );
        assert!(dir.join("config.json.v1").exists());
        assert_eq!(
            read_object(&backend_config_path(&dir, "b")).unwrap()["termsAcknowledgedMs"],
            9
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_v1_file_that_was_not_migrated_does_not_set_the_global_ceiling() {
        let dir = temp("unmigrated");
        std::fs::write(
            dir.join("config.json"),
            json!({"maxAgents": 1, "fanoutMode": "off"}).to_string(),
        )
        .unwrap();
        let c = CoreConfig::load(&dir.join("config.json"));
        assert_eq!(c.max_agents, MAX_AGENTS_LIMIT);
        assert_eq!(c.fanout_mode, FanoutMode::Off);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
