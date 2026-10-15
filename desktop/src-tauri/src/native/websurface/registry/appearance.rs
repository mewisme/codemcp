//! Native color-scheme, Canvas wallpaper and visual-effect service.
use super::*;

pub(super) const MAX_CANVAS_WALLPAPER_BYTES: usize = 1_250_000;
pub(super) const CANVAS_WALLPAPER_PREFIX: &str = "data:image/webp;base64,";
pub(in super::super) const APPEARANCE_BOOTSTRAP: &str = include_str!("../../canvas_appearance.js");

#[cfg(any(test, target_os = "windows"))]
pub(in super::super) fn color_scheme_media_parameters(theme: &str) -> SurfaceResult<String> {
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

pub(super) fn valid_canvas_wallpaper(image: &str) -> bool {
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

impl DesktopSurfaceHost {
    /// Update the emulated OS color preference of any owned native surface.
    pub fn set_local_color_scheme(
        &self,
        runtime_id: &str,
        surface_id: &str,
        theme: &str,
    ) -> Result<(), ProtocolError> {
        if !matches!(theme, "light" | "dark") {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid native color scheme",
                false,
            ));
        }
        self.with_ready_surface(runtime_id, surface_id, |record| {
            self.adapter
                .set_preferred_color_scheme(&record.label, theme)
                .map_err(|error| {
                    native_callback_error("set native preferred color scheme", error, true)
                })
        })?;
        if let Ok(mut schemes) = self.preferred_color_schemes.lock() {
            schemes.insert(runtime_id.to_owned(), theme.to_owned());
        }
        Ok(())
    }

    pub fn set_local_appearance(
        &self,
        runtime_id: &str,
        surface_id: &str,
        theme: &str,
        canvas: bool,
        transparency: u8,
    ) -> Result<(), ProtocolError> {
        if !matches!(theme, "light" | "dark") || transparency > 100 {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid native surface appearance",
                false,
            ));
        }
        self.set_local_color_scheme(runtime_id, surface_id, theme)?;
        self.with_ready_surface(runtime_id, surface_id, |record| {
        let label = &record.label;

        // Restore an opaque backing before removing the Canvas CSS, avoiding
        // translucent remnants after disabling Canvas or changing the theme.
        if !canvas {
            self.adapter
                .set_canvas_transparent(&label, false, theme)
                .map_err(|error| {
                    native_callback_error("restore native opaque background", error, true)
                })?;
        }

        // Let ChatGPT react to the emulated OS preference using its own
        // styles and matchMedia handlers. CSS only handles Canvas surfaces.
        let script = format!(
            "(() => {{ if (location.origin !== 'https://chatgpt.com') return false; if (!window.__codemcpCanvas) {{ {} }} return window.__codemcpCanvas?.({}, {}) === true; }})()",
            APPEARANCE_BOOTSTRAP, canvas, transparency
        );
        let applied = self.adapter.evaluate(&label, &script).map_err(|error| {
            native_callback_error("apply native Canvas background", error, true)
        })?;
        if applied != "true" {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "ChatGPT document is not ready for Canvas appearance",
                true,
            ));
        }
        if canvas {
            // Switch the native child window to alpha 0 only after its page
            // background has been made translucent. The Desktop wallpaper is
            // rendered underneath the child WebView, not duplicated into it.
            self.adapter
                .set_canvas_transparent(&label, true, theme)
                .map_err(|error| {
                    native_callback_error("enable native transparent background", error, true)
                })?;
        }
        Ok(())
        })
    }

    // Arguments mirror the trusted native wallpaper command schema. Keeping
    // the scalar fields explicit avoids an extra unvalidated deserialization
    // layer between the command and runtime-scoped surface identity checks.
    #[expect(
        clippy::too_many_arguments,
        reason = "native command fields and runtime-scoped surface identity"
    )]
    pub fn set_local_canvas_wallpaper(
        &self,
        runtime_id: &str,
        surface_id: &str,
        image: &str,
        width: f64,
        height: f64,
        offset_x: f64,
        offset_y: f64,
    ) -> Result<(), ProtocolError> {
        if (!image.is_empty() && !valid_canvas_wallpaper(image))
            || ![width, height, offset_x, offset_y]
                .iter()
                .all(|value| value.is_finite())
            || !(1.0..=32768.0).contains(&width)
            || !(1.0..=32768.0).contains(&height)
            || offset_x.abs() > 65536.0
            || offset_y.abs() > 65536.0
        {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid native Canvas wallpaper",
                false,
            ));
        }
        let image_json = serde_json::to_string(image).map_err(|_| {
            callback_error(ErrorCode::InvalidArgument, "invalid wallpaper image", false)
        })?;
        let script = format!(
            "(() => {{ if (location.origin !== 'https://chatgpt.com') return false; if (!window.__codemcpCanvasWallpaper) {{ {} }} return window.__codemcpCanvasWallpaper?.({}, {}, {}, {}, {}); }})()",
            APPEARANCE_BOOTSTRAP, image_json, width, height, offset_x, offset_y
        );
        let result = self.with_ready_surface(runtime_id, surface_id, |record| {
            self.adapter
                .evaluate(&record.label, &script)
                .map_err(|error| {
                    native_callback_error("apply native Canvas wallpaper", error, true)
                })
        })?;
        if result != "true" {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "ChatGPT document is not ready for Canvas wallpaper",
                true,
            ));
        }
        Ok(())
    }

    /// Apply an allowlisted visual companion to any owned ChatGPT surface.
    /// Never evaluate user-supplied JS or transfer Desktop pixels.
    pub fn set_local_canvas_effect(
        &self,
        runtime_id: &str,
        surface_id: &str,
        effect: &str,
        animate: bool,
    ) -> Result<(), ProtocolError> {
        if !matches!(
            effect,
            "none" | "grid" | "ripple" | "clouds" | "glitch" | "vhs"
        ) {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid native Canvas effect",
                false,
            ));
        }
        let script = format!(
            "(() => {{ if (location.origin !== 'https://chatgpt.com') return false; if (!window.__codemcpCanvasEffect) {{ {} }} return window.__codemcpCanvasEffect?.({}, {}) === true; }})()",
            APPEARANCE_BOOTSTRAP,
            serde_json::to_string(effect).expect("allowlisted effect is valid JSON"),
            animate
        );
        let applied = self.with_ready_surface(runtime_id, surface_id, |record| {
            self.adapter
                .evaluate(&record.label, &script)
                .map_err(|error| native_callback_error("apply native Canvas effect", error, true))
        })?;
        if applied != "true" {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "ChatGPT document is not ready for Canvas effect",
                true,
            ));
        }
        Ok(())
    }
}
