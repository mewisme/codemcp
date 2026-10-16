mod adapter;
mod bounds;
mod callbacks;
mod contracts;
mod devtools;
mod placement;
mod registry;
mod validation;

pub use adapter::{NativeWebSurfaceAdapter, TauriChildWebviewAdapter};
pub use callbacks::RuntimeCallbackLease;
use callbacks::RuntimeSurfaceCallbacks;
use contracts::*;
#[cfg(any(test, target_os = "windows"))]
use devtools::{devtools_evaluation_parameters, parse_devtools_evaluation};
#[cfg(any(test, target_os = "windows"))]
use registry::appearance::color_scheme_media_parameters;
#[cfg(any(test, target_os = "windows"))]
use registry::appearance::APPEARANCE_BOOTSTRAP;
#[cfg(target_os = "windows")]
use registry::prompts::SLASH_PROMPT_BOOTSTRAP;
pub use registry::DesktopSurfaceHost;
use validation::*;

#[cfg(test)]
use bounds::{
    native_bounds_differ, native_bounds_intersect_client, parked_surface_bounds, surface_rect,
    BACKGROUND_SURFACE_HEIGHT, BACKGROUND_SURFACE_WIDTH,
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
const MAX_SURFACE_COORDINATE: f64 = 65_536.0;
const MAX_SURFACE_DIMENSION: f64 = 32_768.0;
const PRIMARY_HOME_URL: &str = "https://chatgpt.com/";

pub type SurfaceResult<T> = Result<T, Box<dyn Error>>;
