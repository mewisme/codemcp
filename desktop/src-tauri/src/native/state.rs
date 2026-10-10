use std::{path::PathBuf, sync::Arc};
use tauri::AppHandle;
use tauri_plugin_notification::{NotificationExt, PermissionState};

use crate::protocol::{ConnectionSnapshot, ConnectionStateStore};

use super::{
    runtime::{LauncherPreferencesStore, RuntimeTargetManager},
    websurface::{DesktopSurfaceHost, NativeWebSurfaceAdapter},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlatformKind {
    Windows,
    Linux,
    MacOS,
    Other,
}

impl PlatformKind {
    pub const fn current() -> Self {
        if cfg!(target_os = "windows") {
            Self::Windows
        } else if cfg!(target_os = "linux") {
            Self::Linux
        } else if cfg!(target_os = "macos") {
            Self::MacOS
        } else {
            Self::Other
        }
    }
}

#[derive(Debug)]
pub struct NativeState {
    platform: PlatformKind,
    windows_multiwebview_probe_enabled: bool,
    connection_state: ConnectionStateStore,
    runtime_targets: Arc<RuntimeTargetManager>,
    surface_host: Arc<DesktopSurfaceHost>,
}

impl NativeState {
    pub fn new(
        app: AppHandle,
        surface_adapter: Arc<dyn NativeWebSurfaceAdapter>,
        windows_multiwebview_probe_enabled: bool,
        launcher_state_path: PathBuf,
    ) -> Result<Self, String> {
        let connection_state = ConnectionStateStore::default();
        let preferences = Arc::new(LauncherPreferencesStore::load(launcher_state_path)?);
        let profile_id = preferences.profile_id();
        let profile_ready = preferences.profile_ready();
        let primary_last_url = preferences.primary_last_url();
        let profile_preferences = preferences.clone();
        let url_preferences = preferences.clone();
        let surface_host = DesktopSurfaceHost::with_primary_url(
            surface_adapter,
            profile_id,
            profile_ready,
            Arc::new(move |ready| profile_preferences.save_profile_ready(ready)),
            primary_last_url,
            Arc::new(move |url| url_preferences.save_primary_last_url(url)),
        )?;
        surface_host.set_notification_ready(matches!(
            app.notification().permission_state(),
            Ok(PermissionState::Granted)
        ));
        let runtime_targets = RuntimeTargetManager::production(
            app,
            preferences,
            connection_state.clone(),
            surface_host.clone(),
        );
        Ok(Self {
            platform: PlatformKind::current(),
            windows_multiwebview_probe_enabled,
            connection_state,
            runtime_targets,
            surface_host,
        })
    }

    pub const fn platform(&self) -> PlatformKind {
        self.platform
    }

    pub const fn windows_multiwebview_probe_enabled(&self) -> bool {
        self.windows_multiwebview_probe_enabled
    }

    pub fn connection_snapshot(&self) -> ConnectionSnapshot {
        self.connection_state.snapshot()
    }

    pub fn runtime_targets(&self) -> &Arc<RuntimeTargetManager> {
        &self.runtime_targets
    }

    pub fn surface_host(&self) -> &Arc<DesktopSurfaceHost> {
        &self.surface_host
    }
}
