mod launcher;
mod manager;
mod model;
mod persistence;

pub use manager::RuntimeTargetManager;
pub use model::{RuntimeSwitchResult, RuntimeTargetsSnapshot};
pub use persistence::LauncherPreferencesStore;
