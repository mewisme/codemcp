mod adapter;
mod bounds;
mod callbacks;
mod contracts;
mod placement;
mod registry;
mod validation;

pub use adapter::{NativeWebSurfaceAdapter, TauriChildWebviewAdapter};
use callbacks::RuntimeSurfaceCallbacks;
use contracts::*;
pub use registry::DesktopSurfaceHost;
use validation::*;

#[cfg(test)]
use bounds::{
    native_bounds_differ, parked_surface_bounds, surface_rect, BACKGROUND_SURFACE_HEIGHT,
    BACKGROUND_SURFACE_WIDTH,
};
pub use bounds::{SurfaceBounds, SurfaceGeometrySnapshot};
// Keep the diagnostic viewport type reachable through its existing module path.
#[allow(unused_imports)]
pub use bounds::SurfaceViewport;
#[cfg(test)]
use placement::SurfacePresentation;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    error::Error,
    io,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};

use async_trait::async_trait;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{
    utils::config::Color, webview::Webview, AppHandle, LogicalPosition, LogicalSize, Manager,
    Position, Rect, Size, Url, Window,
};

#[cfg(target_os = "windows")]
use tauri::{
    webview::{NewWindowResponse, WebviewBuilder},
    WebviewUrl,
};
#[cfg(target_os = "windows")]
use webview2_com::{CallDevToolsProtocolMethodCompletedHandler, CoTaskMemPWSTR};

use crate::protocol::{
    validate_id, CallbackHandler, ErrorCode, HostCapabilities, ProtocolError, SurfaceCapabilities,
};

pub const PRIMARY_SURFACE: &str = "surface-primary";
pub const CHILD_SURFACE_ONE: &str = "surface-child-1";
pub const CHILD_SURFACE_TWO: &str = "surface-child-2";
const MAX_PRODUCTION_SURFACES: usize = 8;
const MAX_KNOWN_RUNTIME_AGENTS: usize = 256;
const MAX_SURFACE_URL_BYTES: usize = 8 * 1024;
const MAX_SURFACE_EXPRESSION_BYTES: usize = 32 * 1024;
const MAX_SURFACE_RESULT_BYTES: usize = 40 * 1024;
// A compressed wallpaper thumbnail is mirrored into the primary WebView so
// Canvas does not depend on cross-WebView HWND transparency.
const MAX_CANVAS_WALLPAPER_BYTES: usize = 1_250_000;
const CANVAS_WALLPAPER_PREFIX: &str = "data:image/webp;base64,";
const MAX_SURFACE_COORDINATE: f64 = 65_536.0;
const MAX_SURFACE_DIMENSION: f64 = 32_768.0;
const SCREENSHOT_CHUNK_SIZE: usize = 16 * 1024;
const SCREENSHOT_MAX_BASE64: usize = 32 * 1024 * 1024;
const SCREENSHOT_TTL: Duration = Duration::from_secs(90);
const SCREENSHOT_MAX_TRANSFERS: usize = 3;
const PRIMARY_HOME_URL: &str = "https://chatgpt.com/";
const APPEARANCE_BOOTSTRAP: &str = include_str!("canvas_appearance.js");
const SLASH_PROMPT_BOOTSTRAP: &str = include_str!("slash_prompt_bridge.js");

pub type SurfaceResult<T> = Result<T, Box<dyn Error>>;

#[cfg(any(test, target_os = "windows"))]
fn color_scheme_media_parameters(theme: &str) -> SurfaceResult<String> {
    if !matches!(theme, "light" | "dark") {
        return Err(
            io::Error::new(io::ErrorKind::InvalidInput, "invalid WebView color scheme").into(),
        );
    }
    Ok(json!({
        "features": [{ "name": "prefers-color-scheme", "value": theme }],
    })
    .to_string())
}

fn valid_canvas_wallpaper(image: &str) -> bool {
    let Some(encoded) = image.strip_prefix(CANVAS_WALLPAPER_PREFIX) else {
        return false;
    };
    !encoded.is_empty()
        && image.len() <= MAX_CANVAS_WALLPAPER_BYTES
        && encoded.len() % 4 == 0
        && encoded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
}

#[cfg(any(test, target_os = "windows"))]
fn devtools_evaluation_parameters(script: &str) -> SurfaceResult<String> {
    Ok(serde_json::to_string(&json!({
        "expression": script,
        "awaitPromise": true,
        "returnByValue": true,
    }))?)
}

#[cfg(any(test, target_os = "windows"))]
fn parse_devtools_evaluation(response: &str) -> SurfaceResult<String> {
    let payload: Value = serde_json::from_str(response)?;
    if payload.get("exceptionDetails").is_some() {
        return Err(io::Error::other("native WebView JavaScript evaluation failed").into());
    }
    let value = payload
        .get("result")
        .and_then(|result| result.get("value"))
        .ok_or_else(|| io::Error::other("native WebView JavaScript returned no value"))?;
    Ok(serde_json::to_string(value)?)
}

fn screenshot_clip(bounds: &Value) -> Result<Value, ProtocolError> {
    let get = |name: &str| {
        bounds
            .get(name)
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite())
    };
    let (x, y, width, height) = (
        get("x").unwrap_or(f64::NAN),
        get("y").unwrap_or(f64::NAN),
        get("width").unwrap_or(f64::NAN),
        get("height").unwrap_or(f64::NAN),
    );
    if !x.is_finite()
        || !y.is_finite()
        || x < 0.0
        || y < 0.0
        || width < 1.0
        || height < 1.0
        || width > 32768.0
        || height > 32768.0
        || width * height > 32_000_000.0
    {
        return Err(callback_error(
            ErrorCode::InvalidArgument,
            "screenshot element or document size is invalid",
            false,
        ));
    }
    Ok(json!({"x": x, "y": y, "width": width.ceil(), "height": height.ceil(), "scale": 1.0}))
}
