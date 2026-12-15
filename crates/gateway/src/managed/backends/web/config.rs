//! Owner configuration of one managed web backend (`managed/backends/<id>.json`, for ChatGPT `chatgpt-web.json`):
//! non-secret, atomically written, validated on every change. The site's wording and its checks come from the
//! [`SiteProfile`].

use super::SiteProfile;
use crate::managed::config::{ConfigError, write_json_atomic};
use serde_json::{Value, json};
use std::path::{Component, Path, PathBuf};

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
    /// Optional app id of the connector, used as an extra way to recognise its mention chip.
    pub connector_app_id: Option<String>,
    /// `camoufox` (default: CodeMCP's Camoufox browser on the provider's own durable profile), or the deprecated
    /// `integrated` (the editor's Integrated Browser) and `installed` (an installed Chrome), kept for configurations that
    /// name them until they are removed.
    pub adapter: String,
    /// Agents that may run at once (1..=4).
    pub max_agents: usize,
    /// Time the tab stays after a completion.
    pub response_grace_ms: u64,
    /// Time a final answer without a completion waits for a late `agent_complete`.
    pub no_completion_grace_ms: u64,
    /// Absolute path of the ONE persistent browser profile (installed adapter only; Camoufox keeps its own).
    pub user_data_dir: Option<String>,
    /// Absolute path of the browser program (installed adapter only; default: the first installed browser).
    pub chrome_path: Option<String>,
}

impl WebConfig {
    /// The settings of a backend nobody configured yet: off, with the profile's connector defaults.
    pub fn defaults(profile: &SiteProfile) -> Self {
        Self {
            enabled: false,
            terms_acknowledged_ms: None,
            connector_name: profile.default_connector_name.to_owned(),
            connector_app_id: profile.default_connector_app_id.map(str::to_owned),
            adapter: "camoufox".to_owned(),
            max_agents: 2,
            response_grace_ms: DEFAULT_RESPONSE_GRACE_MS,
            no_completion_grace_ms: DEFAULT_NO_COMPLETION_GRACE_MS,
            user_data_dir: None,
            chrome_path: None,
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
            "connectorAppId": self.connector_app_id,
            "adapter": self.adapter,
            "maxAgents": self.max_agents,
            "responseGraceMs": self.response_grace_ms,
            "noCompletionGraceMs": self.no_completion_grace_ms,
            "userDataDir": self.user_data_dir,
            "chromePath": self.chrome_path,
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
                    | "connectorAppId"
                    | "adapter"
                    | "maxAgents"
                    | "acknowledgeTerms"
                    | "responseGraceMs"
                    | "noCompletionGraceMs"
                    | "userDataDir"
                    | "chromePath"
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
        match p.get("connectorAppId") {
            None => {}
            Some(Value::Null) => c.connector_app_id = None,
            Some(Value::String(s)) if s.trim().is_empty() => c.connector_app_id = None,
            Some(Value::String(s))
                if s.len() <= 128
                    && s.chars().all(|ch| {
                        ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | ':' | '/' | '.')
                    }) =>
            {
                c.connector_app_id = Some(s.trim().to_owned());
            }
            Some(_) => return bad("connectorAppId must be a plain identifier or null"),
        }
        if let Some(v) = p.get("adapter") {
            match v.as_str() {
                Some(a @ ("integrated" | "installed" | "camoufox")) => c.adapter = a.to_owned(),
                _ => return bad("adapter must be camoufox, integrated or installed"),
            }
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
        match p.get("userDataDir") {
            None => {}
            Some(Value::Null) => c.user_data_dir = None,
            Some(Value::String(s)) if s.is_empty() => c.user_data_dir = None,
            Some(Value::String(s)) => {
                validate_user_data_dir(Path::new(s), profile.refuse_personal_profiles)?;
                c.user_data_dir = Some(s.clone());
            }
            Some(_) => return bad("userDataDir must be an absolute path or null"),
        }
        match p.get("chromePath") {
            None => {}
            Some(Value::Null) => c.chrome_path = None,
            Some(Value::String(s)) if s.is_empty() => c.chrome_path = None,
            Some(Value::String(s)) => {
                let path = Path::new(s);
                if !path.is_absolute() || s.contains('\0') || !path.is_file() {
                    return bad("chromePath must be the absolute path of an existing program");
                }
                c.chrome_path = Some(s.clone());
            }
            Some(_) => return bad("chromePath must be an absolute path or null"),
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

/// The profile roots of a person's own Chromium-family browsers (Chrome stable/beta/dev/canary, Edge, Brave, Chromium,
/// Vivaldi, Opera) on Windows, macOS and Linux, including snap and flatpak installs. Automation must never use them
/// or anything below them. Each base is optional; names for every platform are produced for each base that exists.
pub fn personal_browser_dirs(
    local_appdata: Option<&Path>,
    roaming_appdata: Option<&Path>,
    home: Option<&Path>,
    xdg_config: Option<&Path>,
) -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Some(local) = local_appdata {
        for d in [
            "Google/Chrome",
            "Google/Chrome Beta",
            "Google/Chrome Dev",
            "Google/Chrome SxS",
            "Microsoft/Edge",
            "Microsoft/Edge Beta",
            "Microsoft/Edge Dev",
            "Microsoft/Edge SxS",
            "BraveSoftware",
            "Chromium",
            "Vivaldi",
            "Opera Software",
        ] {
            v.push(local.join(d));
        }
    }
    if let Some(roaming) = roaming_appdata {
        v.push(roaming.join("Opera Software"));
    }
    if let Some(home) = home {
        for d in [
            // macOS
            "Library/Application Support/Google/Chrome",
            "Library/Application Support/Google/Chrome Beta",
            "Library/Application Support/Google/Chrome Dev",
            "Library/Application Support/Google/Chrome Canary",
            "Library/Application Support/Microsoft Edge",
            "Library/Application Support/Microsoft Edge Beta",
            "Library/Application Support/Microsoft Edge Dev",
            "Library/Application Support/Microsoft Edge Canary",
            "Library/Application Support/BraveSoftware",
            "Library/Application Support/Chromium",
            "Library/Application Support/Vivaldi",
            "Library/Application Support/com.operasoftware.Opera",
            // Linux, snap and flatpak
            ".config/google-chrome",
            ".config/google-chrome-beta",
            ".config/google-chrome-unstable",
            ".config/microsoft-edge",
            ".config/microsoft-edge-beta",
            ".config/microsoft-edge-dev",
            ".config/BraveSoftware",
            ".config/chromium",
            ".config/vivaldi",
            ".config/vivaldi-snapshot",
            ".config/opera",
            ".config/opera-beta",
            ".config/opera-developer",
            "snap/chromium",
            "snap/brave",
            "snap/opera",
            "snap/vivaldi",
            "snap/microsoft-edge",
            ".var/app/com.google.Chrome",
            ".var/app/com.google.ChromeDev",
            ".var/app/org.chromium.Chromium",
            ".var/app/com.brave.Browser",
            ".var/app/com.microsoft.Edge",
            ".var/app/com.vivaldi.Vivaldi",
            ".var/app/com.opera.Opera",
        ] {
            v.push(home.join(d));
        }
    }
    if let Some(xdg) = xdg_config {
        for d in [
            "google-chrome",
            "google-chrome-beta",
            "google-chrome-unstable",
            "microsoft-edge",
            "microsoft-edge-beta",
            "microsoft-edge-dev",
            "BraveSoftware",
            "chromium",
            "vivaldi",
            "vivaldi-snapshot",
            "opera",
            "opera-beta",
            "opera-developer",
        ] {
            v.push(xdg.join(d));
        }
    }
    v
}

fn personal_browser_dirs_from_env() -> Vec<PathBuf> {
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
    let home = env("HOME").or_else(|| env("USERPROFILE"));
    personal_browser_dirs(
        env("LOCALAPPDATA").as_deref(),
        env("APPDATA").as_deref(),
        home.as_deref(),
        env("XDG_CONFIG_HOME").as_deref(),
    )
}

fn normalized(p: &Path) -> String {
    std::fs::canonicalize(p)
        .unwrap_or_else(|_| p.to_path_buf())
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// An absolute directory that exists or can be created, with no `..`, that (when `refuse_personal`) is not the
/// personal profile of any installed Chromium-family browser.
pub fn validate_user_data_dir(path: &Path, refuse_personal: bool) -> Result<(), ConfigError> {
    let text = path.to_string_lossy();
    if text.contains('\0') || !path.is_absolute() {
        return bad("userDataDir must be an absolute path");
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return bad("userDataDir must not contain ..");
    }
    if refuse_personal {
        refuse_personal_profile(path, &personal_browser_dirs_from_env())?;
    }
    validate_user_data_dir_exists(path)
}

fn refuse_personal_profile(path: &Path, personal: &[PathBuf]) -> Result<(), ConfigError> {
    let me = normalized(path);
    if personal
        .iter()
        .any(|p| normalized(p) == me || me.starts_with(&format!("{}/", normalized(p))))
    {
        return bad(
            "userDataDir must not be a personal browser profile (Chrome, Edge, Brave, Chromium, Vivaldi, Opera); use a separate directory",
        );
    }
    Ok(())
}

fn validate_user_data_dir_exists(path: &Path) -> Result<(), ConfigError> {
    if path.exists() {
        if !path.is_dir() {
            return bad("userDataDir exists and is not a directory");
        }
        return Ok(());
    }
    let mut up = path.parent();
    while let Some(p) = up {
        if p.exists() {
            return if p.is_dir() {
                Ok(())
            } else {
                bad("userDataDir cannot be created there")
            };
        }
        up = p.parent();
    }
    bad("userDataDir cannot be created there")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn camoufox_is_the_default_and_a_saved_legacy_choice_is_kept() {
        let p = SiteProfile::chatgpt();
        assert_eq!(WebConfig::defaults(&p).adapter, "camoufox");
        let dir = std::env::temp_dir().join(format!("cm-web-cfg-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("chatgpt-web.json");
        for legacy in ["integrated", "installed"] {
            std::fs::write(&file, json!({"adapter": legacy}).to_string()).unwrap();
            assert_eq!(
                WebConfig::load(&file, &p).adapter,
                legacy,
                "an explicit choice is kept, never switched"
            );
        }
        std::fs::write(&file, "{}").unwrap();
        assert_eq!(WebConfig::load(&file, &p).adapter, "camoufox");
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
        assert!(c.apply(&json!({"adapter": "firefox"}), &p).is_err());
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

    #[test]
    fn every_chromium_family_personal_profile_is_refused() {
        let base = std::env::temp_dir().join("cm-personal-home");
        let (local, roaming, home) = (base.join("Local"), base.join("Roaming"), base.join("home"));
        let list = personal_browser_dirs(Some(&local), Some(&roaming), Some(&home), None);
        for p in [
            local.join("Google/Chrome Beta/User Data"),
            local.join("Google/Chrome SxS/User Data/Default"),
            local.join("Microsoft/Edge/User Data"),
            local.join("BraveSoftware/Brave-Browser/User Data"),
            local.join("Chromium/User Data"),
            local.join("Vivaldi/User Data"),
            roaming.join("Opera Software/Opera Stable"),
            home.join("Library/Application Support/Microsoft Edge/Default"),
            home.join("Library/Application Support/com.operasoftware.Opera"),
            home.join(".config/chromium"),
            home.join(".config/BraveSoftware/Brave-Browser"),
            home.join("snap/chromium/common/chromium"),
            home.join(".var/app/com.brave.Browser/config/BraveSoftware"),
        ] {
            assert!(refuse_personal_profile(&p, &list).is_err(), "{p:?}");
        }
        assert!(refuse_personal_profile(&base.join("Local/CodeMCP/profile"), &list).is_ok());
    }
    #[test]
    fn the_profile_directory_is_validated() {
        assert!(validate_user_data_dir(Path::new("relative/dir"), true).is_err());
        let tmp = std::env::temp_dir();
        assert!(validate_user_data_dir(&tmp.join("a/../b"), true).is_err());
        assert!(validate_user_data_dir(&tmp.join("cm-new-profile-dir"), true).is_ok());
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let personal = PathBuf::from(local).join("Google/Chrome/User Data");
            assert!(validate_user_data_dir(&personal, true).is_err());
            assert!(validate_user_data_dir(&personal.join("Default"), true).is_err());
            // A profile without the personal-profile check accepts it (the directory exists or can be created).
            assert!(validate_user_data_dir(&personal, false).is_ok());
        }
    }
}
