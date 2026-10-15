//! Bounded screenshot transfer service; the registry retains surface ownership.
use super::*;

const SCREENSHOT_MAX_BASE64: usize = 32 * 1024 * 1024;
const SCREENSHOT_TTL: Duration = Duration::from_secs(90);
pub(super) const SCREENSHOT_MAX_TRANSFERS: usize = 3;
pub(super) const SCREENSHOT_CHUNK_SIZE: usize = 16 * 1024;

pub(super) struct ScreenshotRecord {
    pub(super) key: SurfaceKey,
    pub(super) data: String,
    pub(super) expires: Instant,
}

impl DesktopSurfaceHost {
    pub(in super::super) fn open_screenshot(
        &self,
        runtime_id: &str,
        request: ScreenshotOpenRequest,
    ) -> Result<Value, ProtocolError> {
        let surface_id = request.surface_id.clone();
        self.with_ready_surface(runtime_id, &surface_id, |record| {
        if request
            .selector
            .as_ref()
            .is_some_and(|value| value.is_empty() || value.len() > 4096)
            || (request.full_page && request.selector.is_some())
        {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid screenshot selector or full_page",
                false,
            ));
        }
        let key = SurfaceKey {
            runtime_id: runtime_id.to_owned(),
            surface_id: request.surface_id.clone(),
        };
        let label = record.label.clone();
        let mut params = json!({"format": "png", "captureBeyondViewport": request.full_page});

        if let Some(selector) = request.selector {
            // Selector is a JSON string literal inserted into fixed, trusted
            // JavaScript. It cannot supply executable script source.
            let selector_literal = serde_json::to_string(&selector).map_err(|_| {
                callback_error(
                    ErrorCode::InvalidArgument,
                    "invalid screenshot CSS selector",
                    false,
                )
            })?;
            let expression = format!(
                "(function(){{const e=document.querySelector({selector_literal}); if(!e)return null;const r=e.getBoundingClientRect();return {{x:r.left+window.scrollX,y:r.top+window.scrollY,width:r.width,height:r.height}};}})()"
            );
            let result = self
                .adapter
                .evaluate(&label, &expression)
                .map_err(|err| native_callback_error("inspect screenshot element", err, false))?;
            let box_value: Value = serde_json::from_str(&result).map_err(|_| {
                callback_error(
                    ErrorCode::Unavailable,
                    "cannot resolve screenshot element",
                    false,
                )
            })?;
            params["captureBeyondViewport"] = json!(true);
            params["clip"] = screenshot_clip(&box_value)?;
        } else if request.full_page {
            let metrics_raw = self
                .adapter
                .devtools(&label, "Page.getLayoutMetrics", "{}")
                .map_err(|err| native_callback_error("inspect full-page screenshot", err, false))?;
            let metrics: Value = serde_json::from_str(&metrics_raw).map_err(|_| {
                callback_error(ErrorCode::Internal, "invalid native page dimensions", false)
            })?;
            let size = metrics
                .get("cssContentSize")
                .or_else(|| metrics.get("contentSize"))
                .ok_or_else(|| {
                    callback_error(
                        ErrorCode::Unavailable,
                        "full-page metrics unavailable",
                        false,
                    )
                })?;
            params["clip"] = screenshot_clip(&json!({
                "x": 0, "y": 0, "width": size.get("width"), "height": size.get("height")
            }))?;
        }
        let encoded = self
            .adapter
            .devtools(&label, "Page.captureScreenshot", &params.to_string())
            .map_err(|err| native_callback_error("capture native screenshot", err, false))?;
        // Decode only the tiny JSON wrapper. Never return the large CDP
        // payload over Desktop's 48 KiB control frame.
        if encoded.len() > SCREENSHOT_MAX_BASE64 + 2048 {
            return Err(callback_error(
                ErrorCode::TooLarge,
                "native screenshot exceeds size limit",
                false,
            ));
        }
        let screenshot: Value = serde_json::from_str(&encoded).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "invalid native screenshot response",
                false,
            )
        })?;
        let data = screenshot
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                callback_error(
                    ErrorCode::Unavailable,
                    "native screenshot did not contain PNG data",
                    false,
                )
            })?;
        if data.is_empty()
            || data.len() > SCREENSHOT_MAX_BASE64
            || data.len() % 4 != 0
            || !data
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'+' | b'/' | b'='))
        {
            return Err(callback_error(
                ErrorCode::TooLarge,
                "invalid or oversized native screenshot encoding",
                false,
            ));
        }
        let capture_id = format!("capture_{:032x}", rand::random::<u128>());
        let mut cache = self.screenshots.lock().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "screenshot cache is unavailable",
                false,
            )
        })?;
        // Lock order follows close_surface/release_runtime: screenshots first,
        // then surfaces. Checking while holding the cache lock makes surface
        // closure and screenshot publication atomic, so late CDP callbacks
        // cannot repopulate the cache after close/release has cleared it.
        self.surface_label(runtime_id, &request.surface_id)?;
        let now = Instant::now();
        cache.retain(|_, item| item.expires > now);
        if cache.len() >= SCREENSHOT_MAX_TRANSFERS {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "too many pending screenshot transfers",
                true,
            ));
        }
        cache.insert(
            capture_id.clone(),
            ScreenshotRecord {
                key,
                data: data.to_owned(),
                expires: now + SCREENSHOT_TTL,
            },
        );
        Ok(
            json!({"capture_id": capture_id, "total_bytes": data.len(), "chunk_size": SCREENSHOT_CHUNK_SIZE}),
        )
        })
    }

    pub(in super::super) fn screenshot_chunk(
        &self,
        runtime_id: &str,
        request: ScreenshotChunkRequest,
    ) -> Result<Value, ProtocolError> {
        let surface_id = request.surface_id.clone();
        self.with_ready_surface(runtime_id, &surface_id, |_record| {
            let key = SurfaceKey {
                runtime_id: runtime_id.to_owned(),
                surface_id: request.surface_id,
            };
            let mut cache = self.screenshots.lock().map_err(|_| {
                callback_error(
                    ErrorCode::Internal,
                    "screenshot cache is unavailable",
                    false,
                )
            })?;
            let now = Instant::now();
            cache.retain(|_, item| item.expires > now);
            let item = cache.get_mut(&request.capture_id).ok_or_else(|| {
                callback_error(
                    ErrorCode::NotFound,
                    "screenshot transfer expired or does not exist",
                    false,
                )
            })?;
            if item.key != key
                || request.offset >= item.data.len()
                || !request.offset.is_multiple_of(SCREENSHOT_CHUNK_SIZE)
            {
                return Err(callback_error(
                    ErrorCode::InvalidArgument,
                    "screenshot chunk does not match active surface",
                    false,
                ));
            }
            let end = (request.offset + SCREENSHOT_CHUNK_SIZE).min(item.data.len());
            let data = item.data[request.offset..end].to_owned();
            item.expires = now + SCREENSHOT_TTL;
            Ok(json!({"data": data, "next_offset": end, "total_bytes": item.data.len()}))
        })
    }

    pub(in super::super) fn screenshot_close(
        &self,
        runtime_id: &str,
        request: ScreenshotCloseRequest,
    ) -> Result<(), ProtocolError> {
        let key = SurfaceKey {
            runtime_id: runtime_id.to_owned(),
            surface_id: request.surface_id,
        };
        let mut cache = self.screenshots.lock().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "screenshot cache is unavailable",
                false,
            )
        })?;
        if cache
            .get(&request.capture_id)
            .is_some_and(|item| item.key == key)
        {
            cache.remove(&request.capture_id);
        }
        Ok(())
    }
}

pub(super) fn screenshot_clip(bounds: &Value) -> Result<Value, ProtocolError> {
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
