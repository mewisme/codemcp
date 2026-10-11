//! Native Windows mouse hit-test masks and keyboard focus lifecycle.
//! The application shell decides which regions are interactive; this module
//! only maps validated physical pixels to a native window region. No remote
//! content or agent surface can address these APIs.

use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

const MAX_REGIONS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InputRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InputMode {
    Passthrough,
    Regions(Vec<InputRect>),
    Modal,
}

#[derive(Debug, Default)]
struct InputState {
    mode: Option<InputMode>,
    #[cfg(windows)]
    focus: Option<windows::FocusBookmark>,
    #[cfg(windows)]
    version: u64,
    #[cfg(windows)]
    apply_pending: bool,
}

/// The single overlay host owns exactly one native hit-test mask. UI stacks
/// will ultimately choose the mode; never maintain a competing Go-side store.
fn state() -> &'static Mutex<InputState> {
    static STATE: OnceLock<Mutex<InputState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(InputState::default()))
}

pub fn validate_regions(rects: &[InputRect]) -> Result<(), String> {
    if rects.len() > MAX_REGIONS {
        return Err(format!(
            "too many native overlay input regions (max {MAX_REGIONS})"
        ));
    }
    for rect in rects {
        if rect.width == 0 || rect.height == 0 {
            return Err("native overlay input regions must have non-zero size".into());
        }
        if i64::from(rect.x) + i64::from(rect.width) > i64::from(i32::MAX)
            || i64::from(rect.y) + i64::from(rect.height) > i64::from(i32::MAX)
        {
            return Err("native overlay input region coordinates overflow".into());
        }
    }
    Ok(())
}

/// Flatten ordered nested presentation layers into one native mask. A modal
/// layer blocks pointer input everywhere; otherwise all visible popover and
/// menu rectangles are interactive and their gaps remain click-through.
pub fn combine_layers(layers: &[InputMode]) -> Result<InputMode, String> {
    if layers.iter().any(|mode| matches!(mode, InputMode::Modal)) {
        return Ok(InputMode::Modal);
    }
    let mut regions = Vec::new();
    for mode in layers {
        if let InputMode::Regions(rects) = mode {
            regions.extend_from_slice(rects);
            validate_regions(&regions)?;
        }
    }
    if regions.is_empty() {
        Ok(InputMode::Passthrough)
    } else {
        Ok(InputMode::Regions(regions))
    }
}

/// Intersect each client-relative physical rectangle with the prepared native
/// overlay's current client area. Unclipped/negative monitor coordinates never
/// flow into SetWindowRgn; monitor position is not added to these local rects.
fn intersect_region(rect: InputRect, width: u32, height: u32) -> Option<(i32, i32, i32, i32)> {
    let right = (i64::from(rect.x) + i64::from(rect.width)).min(i64::from(width));
    let bottom = (i64::from(rect.y) + i64::from(rect.height)).min(i64::from(height));
    let left = i64::from(rect.x).max(0);
    let top = i64::from(rect.y).max(0);
    if right <= left || bottom <= top {
        return None;
    }
    Some((left as i32, top as i32, right as i32, bottom as i32))
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::ffi::c_void;
    use tauri::Runtime;

    type Hwnd = *mut c_void;
    type Hrgn = *mut c_void;
    const RGN_OR: i32 = 2;
    const GA_ROOT: u32 = 2;
    const SW_SHOWNOACTIVATE: i32 = 4;
    const SW_HIDE: i32 = 0;

    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn CreateRectRgn(left: i32, top: i32, right: i32, bottom: i32) -> Hrgn;
        fn CombineRgn(destination: Hrgn, source1: Hrgn, source2: Hrgn, mode: i32) -> i32;
        fn DeleteObject(object: *mut c_void) -> i32;
    }
    #[link(name = "user32")]
    unsafe extern "system" {
        fn SetWindowRgn(hwnd: Hwnd, region: Hrgn, redraw: i32) -> i32;
        fn GetForegroundWindow() -> Hwnd;
        fn GetAncestor(hwnd: Hwnd, flags: u32) -> Hwnd;
        fn IsWindow(hwnd: Hwnd) -> i32;
        fn SetForegroundWindow(hwnd: Hwnd) -> i32;
        fn ShowWindow(hwnd: Hwnd, command: i32) -> i32;
        fn IsWindowVisible(hwnd: Hwnd) -> i32;
        fn GetWindowThreadProcessId(hwnd: Hwnd, process_id: *mut u32) -> u32;
        fn GetGUIThreadInfo(thread_id: u32, info: *mut GuiThreadInfo) -> i32;
        fn SetFocus(hwnd: Hwnd) -> Hwnd;
    }

    #[repr(C)]
    #[derive(Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct GuiThreadInfo {
        size: u32,
        flags: u32,
        active: Hwnd,
        focus: Hwnd,
        capture: Hwnd,
        menu_owner: Hwnd,
        move_size: Hwnd,
        caret: Rect,
    }

    impl Default for GuiThreadInfo {
        fn default() -> Self {
            Self {
                size: std::mem::size_of::<Self>() as u32,
                flags: 0,
                active: std::ptr::null_mut(),
                focus: std::ptr::null_mut(),
                capture: std::ptr::null_mut(),
                menu_owner: std::ptr::null_mut(),
                move_size: std::ptr::null_mut(),
                caret: Rect::default(),
            }
        }
    }

    #[derive(Clone, Debug)]
    pub struct FocusBookmark {
        // Send/Sync-safe native ID; use only after IsWindow + ancestry checks.
        pub original_focus: isize,
        pub owner: isize,
        pub webview_label: Option<String>,
    }

    fn focused_hwnd() -> Hwnd {
        unsafe {
            let foreground = GetForegroundWindow();
            if foreground.is_null() {
                return std::ptr::null_mut();
            }
            let thread_id = GetWindowThreadProcessId(foreground, std::ptr::null_mut());
            let mut info = GuiThreadInfo::default();
            if thread_id != 0 && GetGUIThreadInfo(thread_id, &mut info) != 0 {
                info.focus
            } else {
                foreground
            }
        }
    }

    fn belongs_to_owner(focused: Hwnd, owner: Hwnd) -> bool {
        if focused.is_null() || owner.is_null() {
            return false;
        }
        unsafe {
            IsWindow(focused) != 0 && (focused == owner || GetAncestor(focused, GA_ROOT) == owner)
        }
    }

    /// An optional explicit label provides deterministic restoration when
    /// Chromium's focused HWND isn't visible through GetGUIThreadInfo. Only
    /// WebViews hosted by the Desktop owner may be used; overlay/remote labels
    /// can never be accepted as focus targets.
    pub fn capture_with_target<R: Runtime>(
        app: &AppHandle<R>,
        source_webview: Option<&str>,
    ) -> Result<(), String> {
        let owner = app
            .get_window("main")
            .ok_or("Desktop owner window unavailable")?;
        let owner_hwnd = owner.hwnd().map_err(|e| e.to_string())?.0;
        let validated_label = if let Some(label) = source_webview {
            if label == super::super::OVERLAY_WINDOW {
                return Err("overlay cannot restore focus to itself".into());
            }
            let webview = app
                .get_webview(label)
                .ok_or("requested focus source WebView is unavailable")?;
            if webview.window().label() != "main" {
                return Err("focus source WebView is not attached to Desktop".into());
            }
            Some(label.to_owned())
        } else {
            None
        };
        // Focus inspection may query another Win32 GUI thread. Finish that
        // work before taking the overlay's shared focus-state mutex.
        let current = focused_hwnd();
        let bookmark = FocusBookmark {
            original_focus: if belongs_to_owner(current, owner_hwnd) {
                current as isize
            } else {
                0
            },
            owner: owner_hwnd as isize,
            webview_label: validated_label,
        };
        let mut input = state()
            .lock()
            .map_err(|_| "native input state lock poisoned")?;
        if input.focus.is_none() {
            input.focus = Some(bookmark);
        }
        Ok(())
    }

    pub fn capture<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
        capture_with_target(app, None)
    }

    /// Returns true only if the overlay was activated for keyboard input.
    /// Background approvals may be drawn in the owner without stealing focus
    /// from another application.
    pub fn activate<R: Runtime>(app: &AppHandle<R>) -> Result<bool, String> {
        let owner = app
            .get_window("main")
            .ok_or("Desktop owner window unavailable")?;
        if !owner.is_visible().map_err(|e| e.to_string())?
            || owner.is_minimized().map_err(|e| e.to_string())?
        {
            return Err("Desktop owner is not visible for overlay activation".into());
        }
        capture(app)?;
        let overlay = app
            .get_window(super::super::OVERLAY_WINDOW)
            .ok_or("native overlay has not been prepared")?;
        // No WS_EX_NOACTIVATE / system-wide keyboard hooks: normal Win32
        // focus behavior allows IME, Tab and screen-reader UIA navigation.
        let foreground_is_owner =
            unsafe { GetForegroundWindow() } == owner.hwnd().map_err(|e| e.to_string())?.0;
        if !foreground_is_owner {
            // Tauri's ordinary Window::show activates an owned popup on
            // Windows despite .focused(false). ShowWindow explicitly bypasses
            // activation when approvals arrive while another app is in use.
            unsafe {
                ShowWindow(
                    overlay.hwnd().map_err(|e| e.to_string())?.0,
                    SW_SHOWNOACTIVATE,
                );
            }
            return Ok(false);
        }
        overlay.show().map_err(|e| e.to_string())?;
        overlay.set_focus().map_err(|e| e.to_string())?;
        if let Some(webview) = app.get_webview(super::super::OVERLAY_WINDOW) {
            webview.set_focus().map_err(|e| e.to_string())?;
        }
        Ok(true)
    }

    /// Passive notifications are owner-attached but never take keyboard focus
    /// from ChatGPT's composer or the active application.
    pub fn show_passive<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
        let owner = app
            .get_window("main")
            .ok_or("Desktop owner window unavailable")?;
        if !owner.is_visible().map_err(|e| e.to_string())?
            || owner.is_minimized().map_err(|e| e.to_string())?
        {
            return Err("Desktop owner is not visible for passive overlay".into());
        }
        let overlay = app
            .get_window(super::super::OVERLAY_WINDOW)
            .ok_or("native overlay has not been prepared")?;
        unsafe {
            ShowWindow(
                overlay.hwnd().map_err(|e| e.to_string())?.0,
                SW_SHOWNOACTIVATE,
            );
        }
        Ok(())
    }

    pub fn restore<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
        let bookmark = {
            let mut input = state()
                .lock()
                .map_err(|_| "native input state lock poisoned")?;
            input.focus.take()
        };
        let Some(bookmark) = bookmark else {
            return Ok(());
        };
        let Some(owner) = app.get_window("main") else {
            return Ok(());
        };
        if !owner.is_visible().map_err(|e| e.to_string())?
            || owner.is_minimized().map_err(|e| e.to_string())?
        {
            return Ok(());
        }
        let hwnd = owner.hwnd().map_err(|e| e.to_string())?.0;
        if hwnd as isize != bookmark.owner {
            return Ok(());
        }
        unsafe {
            // Never activate CodeMCP when the user has switched to another
            // application while the overlay was open.
            let foreground = GetForegroundWindow();
            let overlay = app.get_window(super::super::OVERLAY_WINDOW);
            let overlay_hwnd = overlay.and_then(|window| window.hwnd().ok()).map(|h| h.0);
            if foreground != hwnd && Some(foreground) != overlay_hwnd {
                return Ok(());
            }
            if SetForegroundWindow(hwnd) == 0 {
                return Err("Windows could not activate the Desktop owner".into());
            }
        }
        if let Some(label) = bookmark.webview_label {
            if let Some(webview) = app.get_webview(&label) {
                if webview.window().label() == "main" {
                    return webview.set_focus().map_err(|e| e.to_string());
                }
            }
        }
        if bookmark.original_focus != 0 {
            let focus_id = bookmark.original_focus;
            if belongs_to_owner(focus_id as Hwnd, hwnd) {
                let owner_id = hwnd as isize;
                // WRY uses one UI thread for the child WebViews. Execute
                // SetFocus on that thread; never attach unrelated input queues.
                owner
                    .run_on_main_thread(move || unsafe {
                        let focus = focus_id as Hwnd;
                        // An HWND can be reused between queueing and running
                        // this callback. Recheck ancestry on the UI thread.
                        if belongs_to_owner(focus, owner_id as Hwnd) {
                            let _ = SetFocus(focus);
                        }
                    })
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub fn apply<R: Runtime>(app: &AppHandle<R>, mode: &InputMode) -> Result<(), String> {
        let overlay = app
            .get_window(super::super::OVERLAY_WINDOW)
            .ok_or("native overlay has not been prepared")?;
        let hwnd = overlay.hwnd().map_err(|e| e.to_string())?.0;
        let size = overlay.inner_size().map_err(|e| e.to_string())?;
        let (width, height) = (
            size.width.min(i32::MAX as u32),
            size.height.min(i32::MAX as u32),
        );

        // A null region means no input: the native window occupies no hit-test
        // area. GDI owns a successful SetWindowRgn region; otherwise we free it.
        let region = unsafe { CreateRectRgn(0, 0, 0, 0) };
        if region.is_null() {
            return Err("CreateRectRgn failed".into());
        };
        let parts: Vec<(i32, i32, i32, i32)> = match mode {
            InputMode::Passthrough => Vec::new(),
            InputMode::Modal => vec![(0, 0, width as i32, height as i32)],
            InputMode::Regions(rects) => rects
                .iter()
                .filter_map(|r| intersect_region(*r, width, height))
                .collect(),
        };
        for (l, t, r, b) in parts {
            let next = unsafe { CreateRectRgn(l, t, r, b) };
            if next.is_null() {
                unsafe {
                    DeleteObject(region);
                }
                return Err("CreateRectRgn failed for hit region".into());
            }
            let result = unsafe { CombineRgn(region, region, next, RGN_OR) };
            unsafe {
                DeleteObject(next);
            }
            if result == 0 {
                unsafe {
                    DeleteObject(region);
                }
                return Err("CombineRgn failed".into());
            }
        }
        if unsafe { SetWindowRgn(hwnd, region, 1) } == 0 {
            unsafe {
                DeleteObject(region);
            }
            return Err("SetWindowRgn failed".into());
        }
        Ok(())
    }

    pub fn focused_window_belongs_to_overlay<R: Runtime>(app: &AppHandle<R>) -> bool {
        let Some(overlay) = app.get_window(super::super::OVERLAY_WINDOW) else {
            return false;
        };
        let Ok(hwnd) = overlay.hwnd() else {
            return false;
        };
        unsafe {
            let current = focused_hwnd();
            current == hwnd.0
                || GetAncestor(current, GA_ROOT) == hwnd.0
                || GetForegroundWindow() == hwnd.0
        }
    }

    pub fn hide_native<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
        if let Some(overlay) = app.get_window(super::super::OVERLAY_WINDOW) {
            let hwnd = overlay.hwnd().map_err(|e| e.to_string())?.0;
            // Tauri Window::hide may report success without removing WS_VISIBLE
            // for owner-attached WebviewWindows. The Win32 owner/window is the
            // compositor authority; use the native path after Tauri hide.
            unsafe {
                ShowWindow(hwnd, SW_HIDE);
            }
        }
        Ok(())
    }

    pub fn native_visible<R: Runtime>(app: &AppHandle<R>) -> Result<bool, String> {
        let overlay = app
            .get_window(super::super::OVERLAY_WINDOW)
            .ok_or("native overlay has not been prepared")?;
        let hwnd = overlay.hwnd().map_err(|e| e.to_string())?.0;
        Ok(unsafe { IsWindowVisible(hwnd) != 0 })
    }
}

pub fn native_visible<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<bool, String> {
    #[cfg(windows)]
    return windows::native_visible(app);
    #[cfg(not(windows))]
    {
        let _ = app;
        Ok(false)
    }
}

pub fn set_mode<R: tauri::Runtime>(app: &AppHandle<R>, mode: InputMode) -> Result<(), String> {
    if let InputMode::Regions(rects) = &mode {
        validate_regions(rects)?;
    }
    #[cfg(not(windows))]
    {
        let _ = (app, mode);
        return Err("native overlay input masks are unsupported on this platform".into());
    }
    #[cfg(windows)]
    {
        {
            let mut input = state()
                .lock()
                .map_err(|_| "native input state lock poisoned")?;
            input.mode = Some(mode);
        }
        schedule_apply(app)
    }
}

pub fn refresh<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    #[cfg(windows)]
    {
        schedule_apply(app)
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Ok(())
    }
}

/// Native Win32 region changes are UI-thread-only and never occur while
/// holding an InputState mutex. Holding a mutex across a Tauri Window method
/// could deadlock when the UI thread simultaneously refreshes geometry.
#[cfg(windows)]
fn schedule_apply<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let should_schedule = {
        let mut input = state()
            .lock()
            .map_err(|_| "native input state lock poisoned")?;
        input.version = input.version.wrapping_add(1);
        if input.apply_pending {
            false
        } else {
            input.apply_pending = true;
            true
        }
    };
    if !should_schedule {
        return Ok(());
    }
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || apply_latest_on_ui(handle)) {
        if let Ok(mut input) = state().lock() {
            input.apply_pending = false;
        }
        return Err(error.to_string());
    }
    Ok(())
}

#[cfg(windows)]
fn apply_latest_on_ui<R: tauri::Runtime>(app: AppHandle<R>) {
    let (mode, version) = match state().lock() {
        Ok(input) => (
            input.mode.clone().unwrap_or(InputMode::Passthrough),
            input.version,
        ),
        Err(_) => return,
    };
    // The UI thread serializes all SetWindowRgn operations; no background
    // worker can hold a mutex while waiting for this native callback.
    if let Err(error) = windows::apply(&app, &mode) {
        eprintln!("CodeMCP native overlay input region update failed: {error}");
        // If GDI cannot install the restricted hit mask, fail closed. A
        // full-window native popup with a stale region could intercept every
        // click in the Desktop, and the renderer must not ACK it as visible.
        let _ = windows::hide_native(&app);
    }
    let replay = match state().lock() {
        Ok(mut input) => {
            if input.version == version {
                input.apply_pending = false;
                false
            } else {
                true
            }
        }
        Err(_) => return,
    };
    if replay {
        let handle = app.clone();
        if let Err(error) = app.run_on_main_thread(move || apply_latest_on_ui(handle)) {
            eprintln!("CodeMCP native overlay input region replay failed: {error}");
            if let Ok(mut input) = state().lock() {
                input.apply_pending = false;
            }
        }
    }
}

pub fn reset<R: tauri::Runtime>(app: &AppHandle<R>) {
    let _ = set_mode(app, InputMode::Passthrough);
    if let Ok(mut input) = state().lock() {
        input.mode = None;
        #[cfg(windows)]
        {
            input.focus = None;
        }
    }
}

#[cfg(windows)]
pub use windows::{
    activate, capture, capture_with_target, focused_window_belongs_to_overlay, restore,
    show_passive,
};

#[cfg(windows)]
pub fn deactivate<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    // Restore focus while the owned popup still exists, then hide last.
    // Windows may re-show an owned popup when its owner gets activated.
    let restored = windows::restore(app);
    if let Some(overlay) = app.get_window(super::OVERLAY_WINDOW) {
        overlay.hide().map_err(|e| e.to_string())?;
        windows::hide_native(app)?;
    }
    restored
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_and_overflow_regions() {
        assert!(validate_regions(&[InputRect {
            x: 0,
            y: 0,
            width: 0,
            height: 5
        }])
        .is_err());
        assert!(validate_regions(&[InputRect {
            x: i32::MAX,
            y: 0,
            width: 2,
            height: 5
        }])
        .is_err());
        assert!(validate_regions(&vec![
            InputRect {
                x: 0,
                y: 0,
                width: 1,
                height: 1
            };
            65
        ])
        .is_err());
    }

    #[test]
    fn intersects_negative_offsets_and_window_edges() {
        assert_eq!(
            intersect_region(
                InputRect {
                    x: -5,
                    y: 3,
                    width: 10,
                    height: 30
                },
                18,
                20
            ),
            Some((0, 3, 5, 20))
        );
        assert_eq!(
            intersect_region(
                InputRect {
                    x: 30,
                    y: 1,
                    width: 6,
                    height: 3
                },
                18,
                20
            ),
            None
        );
    }

    #[test]
    fn distinguishes_modal_and_partial_masks() {
        assert_ne!(InputMode::Modal, InputMode::Passthrough);
        assert_eq!(
            InputMode::Regions(vec![InputRect {
                x: 10,
                y: 10,
                width: 20,
                height: 20
            }]),
            InputMode::Regions(vec![InputRect {
                x: 10,
                y: 10,
                width: 20,
                height: 20
            }])
        );
    }

    #[test]
    fn nested_layers_union_regions_and_modal_overrides() {
        let first = InputMode::Regions(vec![InputRect {
            x: 4,
            y: 8,
            width: 20,
            height: 24,
        }]);
        let second = InputMode::Regions(vec![InputRect {
            x: 140,
            y: 180,
            width: 45,
            height: 34,
        }]);
        assert_eq!(
            combine_layers(&[first.clone(), InputMode::Passthrough, second.clone()]).unwrap(),
            InputMode::Regions(vec![
                InputRect {
                    x: 4,
                    y: 8,
                    width: 20,
                    height: 24,
                },
                InputRect {
                    x: 140,
                    y: 180,
                    width: 45,
                    height: 34,
                }
            ])
        );
        assert_eq!(
            combine_layers(&[first, InputMode::Modal, second]).unwrap(),
            InputMode::Modal
        );
        assert_eq!(combine_layers(&[]).unwrap(), InputMode::Passthrough);
        assert!(combine_layers(&vec![
            InputMode::Regions(vec![InputRect {
                x: 0,
                y: 0,
                width: 1,
                height: 1,
            }]);
            65
        ])
        .is_err());
    }
}
