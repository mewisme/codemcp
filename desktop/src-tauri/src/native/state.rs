use std::path::{Path, PathBuf};

use crate::protocol::{ConnectionSnapshot, ConnectionStateStore};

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
    openai_profile_root: PathBuf,
    windows_multiwebview_probe_enabled: bool,
    connection_state: ConnectionStateStore,
}

impl NativeState {
    pub fn new(openai_profile_root: PathBuf, windows_multiwebview_probe_enabled: bool) -> Self {
        Self {
            platform: PlatformKind::current(),
            openai_profile_root,
            windows_multiwebview_probe_enabled,
            connection_state: ConnectionStateStore::default(),
        }
    }

    pub const fn platform(&self) -> PlatformKind {
        self.platform
    }

    pub fn openai_profile_root(&self) -> &Path {
        &self.openai_profile_root
    }

    pub const fn windows_multiwebview_probe_enabled(&self) -> bool {
        self.windows_multiwebview_probe_enabled
    }

    pub fn connection_snapshot(&self) -> ConnectionSnapshot {
        self.connection_state.snapshot()
    }
}
