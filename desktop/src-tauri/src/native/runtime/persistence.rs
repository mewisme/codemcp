use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use rand::RngCore;
use serde::{Deserialize, Serialize};

use crate::protocol::validate_id;

use super::model::SelectedRuntimeTarget;

const PREFERENCES_SCHEMA_VERSION: u32 = 1;
const ONBOARDING_SCHEMA_VERSION: u32 = 1;
const ONBOARDING_COMPLETION_VERSION: u32 = 1;
const ONBOARDING_STEPS: [&str; 11] = [
    "welcome",
    "system",
    "runtime",
    "access",
    "shell",
    "chatgpt",
    "clients",
    "integrations",
    "tunnel",
    "preferences",
    "finish",
];
const SKIPPABLE_SETUP_IDS: [&str; 6] = [
    "chatgpt",
    "clients",
    "preferences",
    "integration.rtk",
    "integration.codegraph",
    "integration.cf-tunnel",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LauncherOnboardingState {
    pub schema_version: u32,
    #[serde(default)]
    pub completed_ui_steps: Vec<String>,
    #[serde(default)]
    pub skipped_optional_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_target_id: Option<String>,
    pub last_step: String,
    pub completed: bool,
    pub completion_version: u32,
}

impl Default for LauncherOnboardingState {
    fn default() -> Self {
        Self {
            schema_version: ONBOARDING_SCHEMA_VERSION,
            completed_ui_steps: Vec::new(),
            skipped_optional_ids: Vec::new(),
            selected_target_id: None,
            last_step: "welcome".to_owned(),
            completed: false,
            completion_version: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LauncherPreferences {
    schema_version: u32,
    profile_id: String,
    #[serde(default)]
    profile_ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    primary_last_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    selected_target: Option<SelectedRuntimeTarget>,
    #[serde(default)]
    onboarding: LauncherOnboardingState,
    #[serde(default)]
    dev_profile: DeveloperProfilePreferences,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeveloperProfilePreferences {
    pub enabled: bool,
    #[serde(default)]
    pub manual: bool,
    pub distribution: Option<String>,
    pub source_dir: Option<String>,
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
                validate_onboarding(&value.onboarding)?;
                value
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => LauncherPreferences {
                schema_version: PREFERENCES_SCHEMA_VERSION,
                profile_id: new_profile_id(),
                profile_ready: false,
                primary_last_url: None,
                selected_target: None,
                onboarding: LauncherOnboardingState::default(),
                dev_profile: DeveloperProfilePreferences::default(),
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

    pub fn profile_ready(&self) -> bool {
        self.value
            .lock()
            .map(|value| value.profile_ready)
            .unwrap_or(false)
    }

    pub fn save_profile_ready(&self, ready: bool) -> Result<(), String> {
        {
            let mut value = self
                .value
                .lock()
                .map_err(|_| "Desktop launcher preferences lock is poisoned".to_owned())?;
            value.profile_ready = ready;
        }
        self.persist()
    }

    pub fn primary_last_url(&self) -> Option<String> {
        self.value
            .lock()
            .ok()
            .and_then(|value| value.primary_last_url.clone())
    }

    pub fn save_primary_last_url(&self, url: Option<String>) -> Result<(), String> {
        {
            let mut value = self
                .value
                .lock()
                .map_err(|_| "Desktop launcher preferences lock is poisoned".to_owned())?;
            if value.primary_last_url == url {
                return Ok(());
            }
            value.primary_last_url = url;
        }
        self.persist()
    }

    pub fn selected(&self) -> Option<SelectedRuntimeTarget> {
        self.value
            .lock()
            .ok()
            .and_then(|value| value.selected_target.clone())
    }

    pub fn dev_profile(&self) -> DeveloperProfilePreferences {
        self.value
            .lock()
            .map(|v| v.dev_profile.clone())
            .unwrap_or_default()
    }

    pub fn save_dev_profile(&self, profile: DeveloperProfilePreferences) -> Result<(), String> {
        let mut value = self
            .value
            .lock()
            .map_err(|_| "Desktop launcher preferences lock is poisoned".to_owned())?;
        let previous = value.dev_profile.clone();
        value.dev_profile = profile;
        // Preserve the previous persisted state on an I/O failure.
        let data = serde_json::to_vec_pretty(&*value).map_err(|error| error.to_string())?;
        if let Err(error) = write_preferences(&self.path, &data) {
            value.dev_profile = previous;
            return Err(error);
        }
        Ok(())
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

    pub fn onboarding(&self) -> LauncherOnboardingState {
        self.value
            .lock()
            .map(|value| value.onboarding.clone())
            .unwrap_or_default()
    }

    pub fn save_onboarding(
        &self,
        mut onboarding: LauncherOnboardingState,
    ) -> Result<LauncherOnboardingState, String> {
        normalize_onboarding(&mut onboarding)?;
        {
            let mut value = self
                .value
                .lock()
                .map_err(|_| "Desktop launcher preferences lock is poisoned".to_owned())?;
            value.onboarding = onboarding.clone();
        }
        self.persist()?;
        Ok(onboarding)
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

fn validate_onboarding(value: &LauncherOnboardingState) -> Result<(), String> {
    if value.schema_version != ONBOARDING_SCHEMA_VERSION {
        return Err(format!(
            "unsupported Desktop onboarding schema {}",
            value.schema_version
        ));
    }
    if !ONBOARDING_STEPS.contains(&value.last_step.as_str()) {
        return Err("Desktop onboarding last step is invalid".to_owned());
    }
    if value
        .completed_ui_steps
        .iter()
        .any(|step| !ONBOARDING_STEPS.contains(&step.as_str()))
    {
        return Err("Desktop onboarding completed step is invalid".to_owned());
    }
    if value
        .skipped_optional_ids
        .iter()
        .any(|step| !SKIPPABLE_SETUP_IDS.contains(&step.as_str()))
    {
        return Err("Desktop onboarding skipped step is invalid".to_owned());
    }
    if let Some(target_id) = &value.selected_target_id {
        validate_id("selected_target_id", target_id, "target", 8)
            .map_err(|error| error.to_string())?;
    }
    if value.completed && value.completion_version != ONBOARDING_COMPLETION_VERSION {
        return Err("Desktop onboarding completion version is invalid".to_owned());
    }
    if !value.completed && value.completion_version != 0 {
        return Err("incomplete Desktop onboarding must not carry a completion version".to_owned());
    }
    Ok(())
}

fn normalize_onboarding(value: &mut LauncherOnboardingState) -> Result<(), String> {
    value.schema_version = ONBOARDING_SCHEMA_VERSION;
    value.completed_ui_steps.sort_by_key(|step| {
        ONBOARDING_STEPS
            .iter()
            .position(|candidate| candidate == step)
            .unwrap_or(usize::MAX)
    });
    value.completed_ui_steps.dedup();
    value.skipped_optional_ids.sort();
    value.skipped_optional_ids.dedup();
    value.completion_version = if value.completed {
        ONBOARDING_COMPLETION_VERSION
    } else {
        0
    };
    validate_onboarding(value)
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
        assert!(!store.profile_ready());
        store.save_profile_ready(true).unwrap();
        assert!(store.primary_last_url().is_none());
        store
            .save_primary_last_url(Some("https://chatgpt.com/c/last".to_owned()))
            .unwrap();
        store
            .save_selected(SelectedRuntimeTarget {
                kind: RuntimeTargetKind::Wsl,
                distribution: Some("Ubuntu".to_owned()),
                target_id: Some("target_0123456789abcdef".to_owned()),
            })
            .unwrap();

        let encoded = fs::read_to_string(&path).unwrap();
        assert!(encoded.contains(&profile));
        assert!(encoded.contains("\"profile_ready\": true"));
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

        let reloaded = LauncherPreferencesStore::load(path.clone()).unwrap();
        assert_eq!(reloaded.profile_id(), profile);
        assert!(reloaded.profile_ready());
        assert_eq!(
            reloaded.primary_last_url().as_deref(),
            Some("https://chatgpt.com/c/last")
        );
        reloaded.save_primary_last_url(None).unwrap();
        assert!(LauncherPreferencesStore::load(path.clone())
            .unwrap()
            .primary_last_url()
            .is_none());
        assert_eq!(
            reloaded.selected().and_then(|selected| selected.target_id),
            Some("target_0123456789abcdef".to_owned())
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn onboarding_state_resumes_only_allowlisted_presentation_data() {
        let root =
            std::env::temp_dir().join(format!("codemcp-desktop-onboarding-{}", new_profile_id()));
        let path = root.join("launcher-state.json");
        let store = LauncherPreferencesStore::load(path.clone()).unwrap();
        let state = store
            .save_onboarding(LauncherOnboardingState {
                schema_version: 99,
                completed_ui_steps: vec!["welcome".to_owned(), "system".to_owned()],
                skipped_optional_ids: vec![
                    "integration.cf-tunnel".to_owned(),
                    "chatgpt".to_owned(),
                ],
                selected_target_id: Some("target_0123456789abcdef".to_owned()),
                last_step: "integrations".to_owned(),
                completed: false,
                completion_version: 42,
            })
            .unwrap();
        assert_eq!(state.schema_version, ONBOARDING_SCHEMA_VERSION);
        assert_eq!(state.completion_version, 0);

        let reloaded = LauncherPreferencesStore::load(path.clone()).unwrap();
        assert_eq!(reloaded.onboarding(), state);
        let encoded = fs::read_to_string(path).unwrap();
        for forbidden in ["ticket", "credential", "session_id", "runtime_id", "run_id"] {
            assert!(
                !encoded.contains(forbidden),
                "{forbidden} leaked to onboarding state"
            );
        }
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn onboarding_state_rejects_unbounded_frontend_strings() {
        let root =
            std::env::temp_dir().join(format!("codemcp-desktop-onboarding-{}", new_profile_id()));
        let store = LauncherPreferencesStore::load(root.join("launcher-state.json")).unwrap();
        let state = LauncherOnboardingState {
            skipped_optional_ids: vec!["secret_material_should_not_persist".to_owned()],
            ..LauncherOnboardingState::default()
        };
        assert!(store.save_onboarding(state).is_err());
        let _ = fs::remove_dir_all(root);
    }
}
