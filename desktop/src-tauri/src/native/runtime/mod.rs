mod launcher;
mod manager;
mod model;
mod persistence;

pub use manager::RuntimeTargetManager;
pub use model::{
    RuntimeSwitchResult, RuntimeTargetView, RuntimeTargetsSnapshot, SetupExecutionResponse,
    SetupInventoryResponse, SetupVerificationResponse,
};
pub use persistence::{LauncherOnboardingState, LauncherPreferencesStore};
