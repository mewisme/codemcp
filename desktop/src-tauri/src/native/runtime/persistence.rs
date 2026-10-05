use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use rand::RngCore;
use serde::{Deserialize, Serialize};

use super::model::SelectedRuntimeTarget;

const PREFERENCES_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LauncherPreferences {
    schema_version: u32,
    profile_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    selected_target: Option<SelectedRuntimeTarget>,
}

pub struct LauncherPreferencesStore {
    path: PathBuf,
    value: Mutex<LauncherPreferences>,
}

impl std::fmt::Debug for LauncherPreferencesStore {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("LauncherPreferencesStore")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl LauncherPreferencesStore {
    pub fn load(path: PathBuf) -> Result<Self, String> {
        let value = match fs::read(&path) {
            Ok(data) => {
                let value: LauncherPreferences = serde_json::from_slice(&data)
                    .map_err(|error| format!("decode Desktop launcher preferences: {error}"))?;
                if value.schema_version != PREFERENCES_SCHEMA_VERSION {
                    return Err(format!(
                        "unsupported Desktop launcher preferences schema {}",
                        value.schema_version
                    ));
                }
                validate_profile_id(&value.profile_id)?;
                value
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => LauncherPreferences {
                schema_version: PREFERENCES_SCHEMA_VERSION,
                profile_id: new_profile_id(),
                selected_target: None,
            },
            Err(error) => {
                return Err(format!("read Desktop launcher preferences: {error}"));
            }
        };
        let store = Self {
            path,
            value: Mutex::new(value),
        };
        store.persist()?;
        Ok(store)
    }

    pub fn profile_id(&self) -> String {
        self.value
            .lock()
            .map(|value| value.profile_id.clone())
            .unwrap_or_else(|_| new_profile_id())
    }

    pub fn selected(&self) -> Option<SelectedRuntimeTarget> {
        self.value
            .lock()
            .ok()
            .and_then(|value| value.selected_target.clone())
    }

    pub fn save_selected(&self, selected: SelectedRuntimeTarget) -> Result<(), String> {
        {
            let mut value = self
                .value
                .lock()
                .map_err(|_| "Desktop launcher preferences lock is poisoned".to_owned())?;
            value.selected_target = Some(selected);
        }
        self.persist()
    }

    fn persist(&self) -> Result<(), String> {
        let data = {
            let value = self
                .value
                .lock()
                .map_err(|_| "Desktop launcher preferences lock is poisoned".to_owned())?;
            serde_json::to_vec_pretty(&*value)
                .map_err(|error| format!("encode Desktop launcher preferences: {error}"))?
        };
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("create Desktop launcher state directory: {error}"))?;
        }
        write_preferences(&self.path, &data)
    }
}

fn write_preferences(path: &Path, data: &[u8]) -> Result<(), String> {
    let mut payload = Vec::with_capacity(data.len() + 1);
    payload.extend_from_slice(data);
    payload.push(b'\n');
    fs::write(path, payload).map_err(|error| format!("write Desktop launcher preferences: {error}"))
}

fn new_profile_id() -> String {
    let mut bytes = [0_u8; 8];
    rand::rng().fill_bytes(&mut bytes);
    let mut encoded = String::with_capacity(16);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(encoded, "{byte:02x}");
    }
    format!("profile_{encoded}")
}

fn validate_profile_id(value: &str) -> Result<(), String> {
    let Some(hex) = value.strip_prefix("profile_") else {
        return Err("Desktop launcher profile identity is invalid".to_owned());
    };
    if hex.len() != 16
        || !hex
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("Desktop launcher profile identity is invalid".to_owned());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::runtime::model::RuntimeTargetKind;

    #[test]
    fn selected_target_persistence_contains_no_runtime_credentials_or_endpoints() {
        let root = std::env::temp_dir().join(format!("codemcp-desktop-prefs-{}", new_profile_id()));
        let path = root.join("launcher-state.json");
        let store = LauncherPreferencesStore::load(path.clone()).unwrap();
        let profile = store.profile_id();
        store
            .save_selected(SelectedRuntimeTarget {
                kind: RuntimeTargetKind::Wsl,
                distribution: Some("Ubuntu".to_owned()),
                target_id: Some("target_0123456789abcdef".to_owned()),
            })
            .unwrap();

        let encoded = fs::read_to_string(&path).unwrap();
        assert!(encoded.contains(&profile));
        assert!(encoded.contains("Ubuntu"));
        for forbidden in [
            "ticket",
            "credential",
            "session_id",
            "runtime_id",
            "run_id",
            "endpoint",
            "named_pipe",
            "wsl_tcp",
            "unix_socket",
        ] {
            assert!(
                !encoded.contains(forbidden),
                "{forbidden} leaked to preferences"
            );
        }

        let reloaded = LauncherPreferencesStore::load(path).unwrap();
        assert_eq!(reloaded.profile_id(), profile);
        assert_eq!(
            reloaded.selected().and_then(|selected| selected.target_id),
            Some("target_0123456789abcdef".to_owned())
        );
        let _ = fs::remove_dir_all(root);
    }
}
