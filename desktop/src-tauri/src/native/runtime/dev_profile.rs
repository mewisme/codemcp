//! Native-owned development preferences and bounded source verification for
//! Windows-hosted and WSL-hosted Go runtimes.
use serde::Serialize;
use std::{env, path::Path, time::Duration};

use super::{
    launcher::{validate_native_source_dir, verify_native_source_dir, CommandRuntimeLauncher},
    model::RuntimeTargetKind,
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
    /// Runtime host the verified source builds for: `native_windows` or `wsl`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<&'static str>,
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
        target: None,
    };
    if !prefs.enabled {
        profile.reason = Some("Developer Mode is disabled".into());
        return profile;
    }
    if !cfg!(target_os = "windows") {
        profile.reason = Some("Development restart requires Windows".into());
        return profile;
    }
    if preferences
        .selected()
        .is_some_and(|s| s.kind == RuntimeTargetKind::NativeWindows)
    {
        return resolve_native(profile, &prefs).await;
    }
    let selected = preferences.selected().and_then(|s| {
        if s.kind == super::model::RuntimeTargetKind::Wsl {
            s.distribution
        } else {
            None
        }
    });
    let Some(selected_distro) = selected.clone() else {
        profile.reason = Some("Select a Windows or WSL runtime target first".into());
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
            profile.target = Some("wsl");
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
                profile.target = Some("wsl");
                profile.reason = None;
                return profile;
            }
        }
    }
    profile.reason = Some(reason);
    profile
}

/// Candidate checkouts for a Windows-hosted runtime. Auto mode also offers the
/// checkout this launcher was compiled from, which is the developer's own tree.
fn native_candidates(prefs: &DeveloperProfilePreferences) -> Vec<String> {
    if prefs.manual {
        return match (&prefs.distribution, &prefs.source_dir) {
            (None, Some(path)) => vec![path.clone()],
            _ => vec![],
        };
    }
    let mut results = Vec::new();
    if let Ok(path) = env::var("CODEMCP_DESKTOP_NATIVE_DEV_ROOT") {
        results.push(path);
    }
    if let (None, Some(path)) = (&prefs.distribution, &prefs.source_dir) {
        results.push(path.clone());
    }
    if let Some(root) = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
    {
        results.push(root.to_string_lossy().into_owned());
    }
    results.dedup();
    results
}

async fn resolve_native(
    mut profile: DesktopDevProfile,
    prefs: &DeveloperProfilePreferences,
) -> DesktopDevProfile {
    profile.target = Some("native_windows");
    let mut reason = "No verified CodeMCP source tree found for the Windows runtime".to_owned();
    for root in native_candidates(prefs) {
        let Ok(path) = validate_native_source_dir(&root) else {
            reason = "Invalid absolute Windows source directory".into();
            continue;
        };
        let verified = tokio::task::spawn_blocking(move || verify_native_source_dir(&path))
            .await
            .unwrap_or(false);
        if verified {
            profile.distribution = None;
            profile.source_dir = Some(root);
            profile.verified = true;
            profile.reason = None;
            return profile;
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
    if let Some(d) = &distribution {
        super::launcher::validate_dev_distribution(d).map_err(|e| e.to_string())?;
    }
    if let Some(root) = &source_dir {
        // Without a distribution the source lives on the Windows host.
        if distribution.is_some() {
            if !valid_path(root) {
                return Err("WSL source directory must be an absolute, bounded path".into());
            }
        } else {
            validate_native_source_dir(root).map_err(|e| e.to_string())?;
        }
    }
    if mode == "manual" && source_dir.is_none() {
        return Err("manual mode requires source_dir (and distribution for WSL)".into());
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
    #[test]
    fn manual_native_profile_uses_only_the_saved_windows_path() {
        let prefs = DeveloperProfilePreferences {
            enabled: true,
            manual: true,
            distribution: None,
            source_dir: Some(r"C:\src\codemcp".into()),
        };
        assert_eq!(
            native_candidates(&prefs),
            vec![r"C:\src\codemcp".to_owned()]
        );
        let wsl = DeveloperProfilePreferences {
            distribution: Some("Ubuntu".into()),
            ..prefs
        };
        assert!(native_candidates(&wsl).is_empty());
    }
}
