//! Native-owned development preferences and bounded WSL source verification.
use serde::Serialize;
use std::{env, time::Duration};

use super::{
    launcher::CommandRuntimeLauncher,
    persistence::{DeveloperProfilePreferences, LauncherPreferencesStore},
};

const VERIFY_TIMEOUT: Duration = Duration::from_secs(12);
const VERIFY_SCRIPT: &str = r#"
set -eu
source_dir="$1"
case "$source_dir" in /*) ;; *) exit 1;; esac
cd "$source_dir"
test -f go.mod && test -f desktop/package.json
grep -Eq '^module[[:space:]]+go\.mewis\.me/codemcp[[:space:]]*$' go.mod
"#;

#[derive(Debug, Clone, Serialize)]
pub struct DesktopDevProfile {
    pub enabled: bool,
    pub mode: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub distribution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_dir: Option<String>,
    pub verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn valid_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 4096
        && !path.chars().any(char::is_control)
        && !path.split('/').any(|part| part == "..")
}

fn candidates(
    prefs: &DeveloperProfilePreferences,
    selected: Option<String>,
) -> Vec<(String, String)> {
    if prefs.manual {
        return match (&prefs.distribution, &prefs.source_dir) {
            (Some(d), Some(p)) => vec![(d.clone(), p.clone())],
            _ => vec![],
        };
    }
    let mut results = Vec::new();
    if let (Ok(d), Ok(p)) = (
        env::var("CODEMCP_DESKTOP_WSL_DEV_DISTRIBUTION"),
        env::var("CODEMCP_DESKTOP_WSL_DEV_ROOT"),
    ) {
        results.push((d, p));
    }
    if let (Some(d), Some(p)) = (&prefs.distribution, &prefs.source_dir) {
        results.push((d.clone(), p.clone()));
    }
    if let Some(d) = selected {
        if let Some(home) = env::var("CODEMCP_DESKTOP_WSL_SOURCE_ROOT")
            .ok()
            .filter(|p| valid_path(p))
        {
            results.push((d.clone(), home));
        }
    }
    results.dedup();
    results.truncate(8);
    results
}

pub async fn resolve(
    launcher: &CommandRuntimeLauncher,
    preferences: &LauncherPreferencesStore,
) -> DesktopDevProfile {
    let prefs = preferences.dev_profile();
    let mode = if prefs.manual { "manual" } else { "auto" };
    let mut profile = DesktopDevProfile {
        enabled: prefs.enabled,
        mode,
        distribution: prefs.distribution.clone(),
        source_dir: prefs.source_dir.clone(),
        verified: false,
        reason: None,
    };
    if !prefs.enabled {
        profile.reason = Some("Developer Mode is disabled".into());
        return profile;
    }
    if !cfg!(target_os = "windows") {
        profile.reason = Some("WSL development restart requires Windows".into());
        return profile;
    }
    let selected = preferences.selected().and_then(|s| {
        if s.kind == super::model::RuntimeTargetKind::Wsl {
            s.distribution
        } else {
            None
        }
    });
    let Some(selected_distro) = selected.clone() else {
        profile.reason = Some("Select a WSL runtime target first".into());
        return profile;
    };
    let mut reason =
        "No verified CodeMCP source tree found in the selected WSL distribution".to_owned();
    // Prefer a configured explicit path without invoking an additional WSL
    // discovery process on every capability read.
    for (d, root) in candidates(&prefs, selected) {
        if d != selected_distro {
            reason = "Development distribution must match the selected WSL runtime".into();
            continue;
        }
        if super::launcher::validate_dev_distribution(&d).is_err() || !valid_path(&root) {
            reason = "Invalid WSL distribution or absolute source directory".into();
            continue;
        }
        if launcher
            .verify_dev_source(&d, &root, VERIFY_SCRIPT, VERIFY_TIMEOUT)
            .await
            .is_ok()
        {
            profile.distribution = Some(d);
            profile.source_dir = Some(root);
            profile.verified = true;
            profile.reason = None;
            return profile;
        }
    }
    if !prefs.manual {
        if let Ok(Some(root)) = launcher.discover_dev_source(&selected_distro).await {
            if valid_path(&root)
                && launcher
                    .verify_dev_source(&selected_distro, &root, VERIFY_SCRIPT, VERIFY_TIMEOUT)
                    .await
                    .is_ok()
            {
                profile.distribution = Some(selected_distro);
                profile.source_dir = Some(root);
                profile.verified = true;
                profile.reason = None;
                return profile;
            }
        }
    }
    profile.reason = Some(reason);
    profile
}

pub async fn update(
    launcher: &CommandRuntimeLauncher,
    preferences: &LauncherPreferencesStore,
    enabled: bool,
    mode: &str,
    distribution: Option<String>,
    source_dir: Option<String>,
) -> Result<DesktopDevProfile, String> {
    if mode != "auto" && mode != "manual" {
        return Err("development profile mode must be auto or manual".into());
    }
    if let Some(ref d) = distribution {
        super::launcher::validate_dev_distribution(d).map_err(|e| e.to_string())?;
    }
    if let Some(ref root) = source_dir {
        if !valid_path(root) {
            return Err("WSL source directory must be an absolute, bounded path".into());
        }
    }
    if mode == "manual" && (distribution.is_none() || source_dir.is_none()) {
        return Err("manual mode requires distribution and source_dir".into());
    }
    let updated = DeveloperProfilePreferences {
        enabled,
        manual: mode == "manual",
        distribution,
        source_dir,
    };
    preferences.save_dev_profile(updated)?;
    Ok(resolve(launcher, preferences).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unsafe_paths() {
        assert!(valid_path("/home/user/project"));
        for value in ["relative/path", "/home/../tmp", "/tmp\nunsafe", ""] {
            assert!(!valid_path(value));
        }
    }
    #[test]
    fn manual_never_falls_back_to_auto() {
        let prefs = DeveloperProfilePreferences {
            enabled: true,
            manual: true,
            distribution: None,
            source_dir: None,
        };
        assert!(candidates(&prefs, Some("Ubuntu".into())).is_empty());
    }
}
