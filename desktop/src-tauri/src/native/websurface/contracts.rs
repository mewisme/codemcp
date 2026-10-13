//! WebSurface Go/Desktop callback DTOs: serde names and strict
//! unknown-field rejection are part of the unchanged wire contract.
use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ScreenshotOpenRequest {
    pub(super) surface_id: String,
    pub(super) selector: Option<String>,
    #[serde(default)]
    pub(super) full_page: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ScreenshotChunkRequest {
    pub(super) surface_id: String,
    pub(super) capture_id: String,
    pub(super) offset: usize,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ScreenshotCloseRequest {
    pub(super) surface_id: String,
    pub(super) capture_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SurfaceCreateRequest {
    pub(super) surface_id: String,
    pub(super) owner: String,
    #[serde(default)]
    pub(super) agent_id: String,
    #[serde(default)]
    pub(super) workspace_id: String,
}

#[derive(Debug, Serialize)]
pub(super) struct SurfaceCreateResponse {
    pub(super) created: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SurfaceNavigateRequest {
    pub(super) surface_id: String,
    pub(super) url: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SurfaceEvaluateRequest {
    pub(super) surface_id: String,
    pub(super) expression: String,
}

#[derive(Debug, Serialize)]
pub(super) struct SurfaceEvaluateResponse {
    pub(super) value: Value,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SurfaceKeyRequest {
    pub(super) surface_id: String,
    pub(super) key: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SurfaceInsertTextRequest {
    pub(super) surface_id: String,
    pub(super) text: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SurfaceCloseRequest {
    pub(super) surface_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SurfaceFocusRequest {
    pub(super) surface_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SurfaceVisibilityRequest {
    pub(super) surface_id: String,
    pub(super) visible: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProfileLoginPrepareRequest {
    pub(super) surface_id: String,
    pub(super) profile_id: String,
}

#[derive(Debug, Serialize)]
pub(super) struct ProfileLoginPrepareResponse {
    pub(super) prepared: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProfileLoginVerifyRequest {
    pub(super) surface_id: String,
    pub(super) profile_id: String,
    pub(super) authenticated: bool,
}

#[derive(Debug, Serialize)]
pub(super) struct ProfileLoginVerifyResponse {
    pub(super) accepted: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProfileLogoutRequest {
    pub(super) profile_id: String,
}

#[derive(Debug, Serialize)]
pub(super) struct ProfileLogoutResponse {
    pub(super) cleared: bool,
}

pub(super) const SURFACE_CREATE_CALLBACK: &str = "surface.create";
pub(super) const SURFACE_NAVIGATE_CALLBACK: &str = "surface.navigate";
pub(super) const SURFACE_EVALUATE_CALLBACK: &str = "surface.evaluate";
pub(super) const SURFACE_KEY_CALLBACK: &str = "surface.keyboard.key";
pub(super) const SURFACE_INSERT_TEXT_CALLBACK: &str = "surface.keyboard.text";
pub(super) const SCREENSHOT_OPEN: &str = "surface.screenshot.open";
pub(super) const SCREENSHOT_CHUNK: &str = "surface.screenshot.chunk";
pub(super) const SCREENSHOT_CLOSE: &str = "surface.screenshot.close";
pub(super) const SURFACE_CLOSE_CALLBACK: &str = "surface.close";
pub(super) const SURFACE_FOCUS_CALLBACK: &str = "surface.focus";
pub(super) const SURFACE_VISIBILITY_CALLBACK: &str = "surface.visibility";
pub(super) const PROFILE_LOGIN_PREPARE_CALLBACK: &str = "profile.login.prepare";
pub(super) const PROFILE_LOGIN_VERIFY_CALLBACK: &str = "profile.login.verify";
pub(super) const PROFILE_LOGOUT_CALLBACK: &str = "profile.logout";
