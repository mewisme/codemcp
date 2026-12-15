//! The two permitted browser backends and what they can do. Capabilities are probed or stated per backend, never
//! assumed to be the same, and a missing capability is `No` or `Unknown`, never silently `Yes`.

use serde_json::{Value, json};
use std::future::Future;
use std::pin::Pin;

/// The browser backends. There is no third one: no embedded renderer, no downloaded runtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AdapterId {
    /// The editor's own Integrated Browser, reached through the editor's debug adapter.
    Integrated,
    /// An installed Chromium-family browser that the user enabled and selected.
    External,
    /// The Camoufox browser the extension provisioned, driven over its Juggler pipe.
    Camoufox,
}

impl AdapterId {
    /// Stable identifier used in settings, payloads and audit.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Integrated => "integrated",
            Self::External => "external",
            Self::Camoufox => "camoufox",
        }
    }

    /// Parses the identifier.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "integrated" => Some(Self::Integrated),
            "external" => Some(Self::External),
            "camoufox" => Some(Self::Camoufox),
            _ => None,
        }
    }
}

/// A probed capability.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cap {
    /// Verified or inherent.
    Yes,
    /// Not provided.
    No,
    /// Not established on this machine yet.
    Unknown,
}

impl Cap {
    fn as_str(self) -> &'static str {
        match self {
            Self::Yes => "yes",
            Self::No => "no",
            Self::Unknown => "unknown",
        }
    }
}

/// What one backend offers (the contract's capability list).
#[derive(Debug, Clone, Copy)]
pub struct Capabilities {
    /// A browser can be used right now.
    pub availability: Cap,
    /// Can open a tab.
    pub open_tab: Cap,
    /// Can attach to a tab it opened itself.
    pub attach_own_tab: Cap,
    /// Can navigate.
    pub navigate: Cap,
    /// Can read the DOM.
    pub observe_dom: Cap,
    /// Can take screenshots.
    pub screenshot: Cap,
    /// Can click and type.
    pub interact: Cap,
    /// Can close the tab it opened.
    pub close_tab: Cap,
    /// A login can survive closing the tab.
    pub persistent_profile: Cap,
    /// Supports an ephemeral chat context by itself.
    pub ephemeral_chat: Cap,
    /// Handles downloads.
    pub download_handling: Cap,
    /// A person can sign in in the tab.
    pub interactive_login: Cap,
    /// Gives access to browser storage (never used).
    pub browser_storage_access: Cap,
    /// Adopts tabs the user opened (never allowed).
    pub existing_tab_adoption: Cap,
    /// Reached through a debug proxy.
    pub debug_proxy: Cap,
    /// Works when the workspace is remote.
    pub remote_workspace_compatibility: Cap,
}

impl Capabilities {
    /// JSON for status payloads.
    pub fn to_json(&self) -> Value {
        json!({
            "availability": self.availability.as_str(), "openTab": self.open_tab.as_str(),
            "attachOwnTab": self.attach_own_tab.as_str(), "navigate": self.navigate.as_str(),
            "observeDOM": self.observe_dom.as_str(), "screenshot": self.screenshot.as_str(),
            "interact": self.interact.as_str(), "closeTab": self.close_tab.as_str(),
            "persistentProfile": self.persistent_profile.as_str(), "ephemeralChat": self.ephemeral_chat.as_str(),
            "downloadHandling": self.download_handling.as_str(), "interactiveLogin": self.interactive_login.as_str(),
            "browserStorageAccess": self.browser_storage_access.as_str(),
            "existingTabAdoption": self.existing_tab_adoption.as_str(), "debugProxy": self.debug_proxy.as_str(),
            "remoteWorkspaceCompatibility": self.remote_workspace_compatibility.as_str(),
        })
    }
}

/// State of one backend as shown in Settings and diagnostics.
#[derive(Debug, Clone)]
pub struct AdapterStatus {
    /// Which backend.
    pub adapter: AdapterId,
    /// `available`, `unavailable`, `unsupported`, `disabled` or `requires_user_action`.
    pub state: &'static str,
    /// Why, in words that tell the user what to do.
    pub reason: Option<String>,
    /// Capabilities in this state.
    pub capabilities: Capabilities,
}

impl AdapterStatus {
    /// JSON for status payloads.
    pub fn to_json(&self) -> Value {
        json!({"adapter": self.adapter.as_str(), "state": self.state, "reason": self.reason, "capabilities": self.capabilities.to_json()})
    }
}

/// Boxed future (the provider trait is object-safe without extra crates).
pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Result of asking the editor whether its Integrated Browser can be driven.
#[derive(Debug, Clone)]
pub struct IntegratedProbe {
    /// The editor exposes the debug route.
    pub supported: bool,
    /// A real proxy handshake already succeeded in that window; until then capabilities are only `Unknown`.
    pub verified: bool,
    /// Why not (or a remark).
    pub reason: Option<String>,
}

/// The editor side of the Integrated Browser: only the extension can start the editor's debug session and ask it
/// for a loopback DevTools proxy, so the gateway asks the window that owns the request.
pub trait IntegratedProvider: Send + Sync {
    /// Whether the editor in `window_id` can provide an Integrated Browser connection.
    fn probe<'a>(&'a self, window_id: &'a str) -> BoxFut<'a, Result<IntegratedProbe, String>>;
    /// A loopback `ws://` DevTools endpoint to a fresh Integrated Browser connection.
    fn acquire<'a>(&'a self, window_id: &'a str) -> BoxFut<'a, Result<String, String>>;
    /// The gateway no longer needs the connection of that window (the editor may end its debug session).
    fn release<'a>(&'a self, window_id: &'a str) -> BoxFut<'a, ()>;
}

pub(crate) fn integrated_capabilities(available: Cap) -> Capabilities {
    Capabilities {
        availability: available,
        open_tab: available,
        attach_own_tab: available,
        navigate: available,
        observe_dom: available,
        screenshot: available,
        interact: available,
        close_tab: available,
        // The editor's browser data storage scope decides this; it is not established here.
        persistent_profile: Cap::Unknown,
        ephemeral_chat: Cap::No,
        download_handling: Cap::No,
        interactive_login: available,
        browser_storage_access: Cap::No,
        existing_tab_adoption: Cap::No,
        debug_proxy: available,
        remote_workspace_compatibility: Cap::Yes,
    }
}

pub(crate) fn external_capabilities(available: Cap) -> Capabilities {
    Capabilities {
        availability: available,
        open_tab: available,
        attach_own_tab: available,
        navigate: available,
        observe_dom: available,
        screenshot: available,
        interact: available,
        close_tab: available,
        persistent_profile: available,
        ephemeral_chat: Cap::No,
        download_handling: Cap::No,
        interactive_login: available,
        browser_storage_access: Cap::No,
        existing_tab_adoption: Cap::No,
        debug_proxy: Cap::No,
        // A graphical browser must run on the machine that has a display; a headless remote host does not.
        remote_workspace_compatibility: Cap::Unknown,
    }
}

pub(crate) fn camoufox_capabilities(available: Cap) -> Capabilities {
    Capabilities {
        availability: available,
        open_tab: available,
        attach_own_tab: available,
        navigate: available,
        observe_dom: available,
        screenshot: available,
        interact: available,
        close_tab: available,
        persistent_profile: available,
        ephemeral_chat: Cap::No,
        download_handling: Cap::No,
        interactive_login: available,
        browser_storage_access: Cap::No,
        existing_tab_adoption: Cap::No,
        debug_proxy: Cap::No,
        // The window opens on the machine that runs the gateway, which is the editor's UI host.
        remote_workspace_compatibility: Cap::Yes,
    }
}
