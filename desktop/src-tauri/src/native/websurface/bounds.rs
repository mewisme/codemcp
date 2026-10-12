//! Logical bounds, physical DPI reconciliation, and the offscreen browser viewport.
use super::*;

// A parked WebView2 stays physically visible outside the clipped client area
// with a usable browser viewport, so hidden agents are never throttled.
#[cfg(any(test, target_os = "windows"))]
pub(super) const BACKGROUND_SURFACE_WIDTH: f64 = 1024.0;
#[cfg(any(test, target_os = "windows"))]
pub(super) const BACKGROUND_SURFACE_HEIGHT: f64 = 768.0;
#[cfg(any(test, target_os = "windows"))]
const BACKGROUND_SURFACE_MARGIN: f64 = 64.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct SurfaceBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

// Numeric geometry only: diagnostics must never return WebView document content,
// browsing URLs, DOM selectors or user/session identifiers.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SurfaceViewport {
    pub width: f64,
    pub height: f64,
    pub device_pixel_ratio: f64,
    pub document_width: f64,
    pub document_height: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SurfaceGeometrySnapshot {
    pub bounds: SurfaceBounds,
    pub window_scale: f64,
    pub native_visible: bool,
    pub viewport: Option<SurfaceViewport>,
}

pub(super) fn surface_rect(bounds: SurfaceBounds) -> Rect {
    Rect {
        position: Position::Logical(LogicalPosition::new(bounds.x, bounds.y)),
        size: Size::Logical(LogicalSize::new(bounds.width, bounds.height)),
    }
}

// The owner reports CSS/logical coordinates while WRY reports physical
// WebView2 bounds. Compare in device pixels to avoid false positives on
// fractional DPI scales and preserve negative positions for parked surfaces.
#[cfg(any(test, target_os = "windows"))]
pub(super) fn native_bounds_differ(requested: SurfaceBounds, actual: Rect, scale: f64) -> bool {
    if !scale.is_finite() || scale <= 0.0 {
        return true;
    }
    let target = surface_rect(requested);
    let expected_position = target.position.to_physical::<i32>(scale);
    let expected_size = target.size.to_physical::<u32>(scale);
    let actual_position = actual.position.to_physical::<i32>(scale);
    let actual_size = actual.size.to_physical::<u32>(scale);
    (i64::from(expected_position.x) - i64::from(actual_position.x)).abs() > 2
        || (i64::from(expected_position.y) - i64::from(actual_position.y)).abs() > 2
        || (i64::from(expected_size.width) - i64::from(actual_size.width)).abs() > 2
        || (i64::from(expected_size.height) - i64::from(actual_size.height)).abs() > 2
}

#[cfg(any(test, target_os = "windows"))]
pub(super) fn parked_surface_bounds() -> SurfaceBounds {
    SurfaceBounds {
        x: -BACKGROUND_SURFACE_WIDTH - BACKGROUND_SURFACE_MARGIN,
        y: -BACKGROUND_SURFACE_HEIGHT - BACKGROUND_SURFACE_MARGIN,
        width: BACKGROUND_SURFACE_WIDTH,
        height: BACKGROUND_SURFACE_HEIGHT,
    }
}
