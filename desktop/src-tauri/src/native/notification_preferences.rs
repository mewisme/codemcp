use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const FILE_NAME: &str = "notification-preferences.json";
// Both notification callbacks and Settings commands use this lock. Keep reads
// and writes serialized so an in-flight preference update cannot show a toast.
static PREFERENCES_IO: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields)]
pub struct NotificationPreferences {
    pub enabled: bool,
    pub approval: bool,
    pub completion: bool,
    pub background: bool,
    pub suppress_when_focused: bool,
}

impl Default for NotificationPreferences {
    fn default() -> Self {
        Self {
            enabled: true,
            approval: true,
            completion: true,
            background: false,
            suppress_when_focused: true,
        }
    }
}

fn preferences_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|error| format!("resolve Desktop notification preferences: {error}"))?
        .join(FILE_NAME))
}

fn read_preferences(path: &Path) -> Result<NotificationPreferences, String> {
    match fs::read(path) {
        Ok(data) => serde_json::from_slice(&data)
            .map_err(|error| format!("decode Desktop notification preferences: {error}")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            // Restore the last valid preferences if Windows crashed between
            // moving the previous file aside and installing its replacement.
            let backup = path.with_extension("json.bak");
            match fs::read(backup) {
                Ok(data) => serde_json::from_slice(&data).map_err(|error| {
                    format!("decode backed up Desktop notification preferences: {error}")
                }),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    Ok(NotificationPreferences::default())
                }
                Err(error) => Err(format!(
                    "read backed up Desktop notification preferences: {error}"
                )),
            }
        }
        Err(error) => Err(format!("read Desktop notification preferences: {error}")),
    }
}

fn write_preferences(path: &Path, preferences: &NotificationPreferences) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "invalid Desktop notification preferences path".to_owned())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("create Desktop notification preferences directory: {error}"))?;
    let data = serde_json::to_vec_pretty(preferences)
        .map_err(|error| format!("encode Desktop notification preferences: {error}"))?;
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, data)
        .map_err(|error| format!("write Desktop notification preferences: {error}"))?;
    if let Err(error) = fs::rename(&temporary, path) {
        #[cfg(windows)]
        {
            // Windows does not replace an existing destination with rename.
            // Keep the previous preferences recoverable on a failed replacement.
            let previous = path.with_extension("json.bak");
            if path.exists() {
                if previous.exists() {
                    fs::remove_file(&previous).map_err(|remove_error| {
                        format!(
                            "clean stale Desktop notification preferences backup: {remove_error}"
                        )
                    })?;
                }
                fs::rename(path, &previous).map_err(|rename_error| {
                    format!("backup Desktop notification preferences: {rename_error}")
                })?;
            }
            if let Err(rename_error) = fs::rename(&temporary, path) {
                if previous.exists() {
                    let _ = fs::rename(&previous, path);
                }
                return Err(format!(
                    "replace Desktop notification preferences: {rename_error}"
                ));
            }
            if previous.exists() {
                let _ = fs::remove_file(previous);
            }
        }
        #[cfg(not(windows))]
        return Err(format!("replace Desktop notification preferences: {error}"));
        #[cfg(windows)]
        let _ = error;
    }
    Ok(())
}

pub fn load(app: &AppHandle) -> Result<NotificationPreferences, String> {
    let _lock = PREFERENCES_IO
        .lock()
        .map_err(|_| "Desktop notification preferences lock is poisoned".to_owned())?;
    read_preferences(&preferences_path(app)?)
}

#[tauri::command]
pub fn desktop_notification_preferences_get(
    app: AppHandle,
) -> Result<NotificationPreferences, String> {
    load(&app)
}

#[tauri::command]
pub fn desktop_notification_preferences_set(
    app: AppHandle,
    preferences: NotificationPreferences,
) -> Result<NotificationPreferences, String> {
    let _lock = PREFERENCES_IO
        .lock()
        .map_err(|_| "Desktop notification preferences lock is poisoned".to_owned())?;
    write_preferences(&preferences_path(&app)?, &preferences)?;
    Ok(preferences)
}

pub fn permits(settings: &NotificationPreferences, kind: &str, focused: bool) -> bool {
    if !settings.enabled || (settings.suppress_when_focused && focused) {
        return false;
    }
    match kind {
        "approval.pending" | "approval.resolved" | "approval.updated" => settings.approval,
        "completion.accepted" => settings.completion,
        "background.job.finished" => settings.background,
        _ => false,
    }
}

/// Only determines whether to show an OS toast; approvals and in-app dialogs
/// are owned by separate UI/runtime flows and are never suppressed here.
pub fn allows(app: &AppHandle, kind: &str) -> Result<bool, String> {
    let settings = load(app)?;
    let focused = app
        .get_window("main")
        .and_then(|window| window.is_focused().ok())
        .unwrap_or(false);
    Ok(permits(&settings, kind, focused))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_launcher_only_and_gate_each_notification_kind() {
        let defaults = NotificationPreferences::default();
        assert!(permits(&defaults, "approval.pending", false));
        assert!(permits(&defaults, "approval.resolved", false));
        assert!(permits(&defaults, "completion.accepted", false));
        assert!(!permits(&defaults, "background.job.finished", false));
        assert!(!permits(&defaults, "approval.pending", true));
        assert!(!permits(&defaults, "not-a-recognized-event", false));

        let mut preferences = defaults.clone();
        preferences.enabled = false;
        assert!(!permits(&preferences, "completion.accepted", false));
        preferences.enabled = true;
        preferences.completion = false;
        assert!(!permits(&preferences, "completion.accepted", false));
        assert!(permits(&preferences, "approval.pending", false));
        preferences.background = true;
        assert!(permits(&preferences, "background.job.finished", false));
        preferences.suppress_when_focused = false;
        assert!(permits(&preferences, "approval.pending", true));
    }

    #[test]
    fn preferences_persist_and_missing_fields_migrate_to_defaults() {
        let root = std::env::temp_dir().join(format!(
            "codemcp-notification-settings-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let file = root.join("notification-preferences.json");
        let preferences = NotificationPreferences {
            completion: false,
            ..NotificationPreferences::default()
        };
        write_preferences(&file, &preferences).unwrap();
        assert_eq!(read_preferences(&file).unwrap(), preferences);
        fs::write(&file, r#"{"enabled":false}"#).unwrap();
        let migrated = read_preferences(&file).unwrap();
        assert!(!migrated.enabled);
        assert!(migrated.approval);
        assert!(migrated.suppress_when_focused);
        fs::write(&file, r#"{"unknown":true}"#).unwrap();
        assert!(read_preferences(&file).is_err());
        fs::remove_file(&file).unwrap();
        fs::write(file.with_extension("json.bak"), r#"{"enabled":false}"#).unwrap();
        assert!(!read_preferences(&file).unwrap().enabled);
        let _ = fs::remove_dir_all(root);
    }
}
