//! Physical-pixel geometry synchronization for the owned native overlay.
//! The owner window's client rectangle is the only geometry authority.
//! Presentation and pointer routing are intentionally independent of bounds.

use tauri::{PhysicalPosition, PhysicalSize};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ClientBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl ClientBounds {
    pub fn position(self) -> PhysicalPosition<i32> {
        PhysicalPosition::new(self.x, self.y)
    }

    pub fn size(self) -> PhysicalSize<u32> {
        PhysicalSize::new(self.width, self.height)
    }
}

/// Tauri returns screen-space physical client coordinates and physical inner
/// sizes. Neither is a logical CSS unit: multiplying by DPI would scale twice.
fn owner_client_bounds(
    origin: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    owner_visible: bool,
    minimized: bool,
) -> Option<ClientBounds> {
    if !owner_visible || minimized || size.width == 0 || size.height == 0 {
        return None;
    }
    Some(ClientBounds {
        x: origin.x,
        y: origin.y,
        width: size.width,
        height: size.height,
    })
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;
    use tauri::{AppHandle, Manager, Runtime, WindowEvent};

    #[derive(Default)]
    struct SyncQueue {
        running: bool,
        dirty: bool,
    }

    fn queue() -> &'static Mutex<SyncQueue> {
        static QUEUE: OnceLock<Mutex<SyncQueue>> = OnceLock::new();
        QUEUE.get_or_init(|| Mutex::new(SyncQueue::default()))
    }

    /// Apply owner coordinates to a prepared overlay without ever showing it.
    /// All regular resize events dispatch here on Tauri's UI thread. Never
    /// acquire a cross-thread mutex around Window methods: WRY can marshal
    /// those calls back to the UI thread and deadlock against that mutex.
    pub fn synchronize<R: Runtime>(app: &AppHandle<R>) -> Result<Option<ClientBounds>, String> {
        if !super::super::status(app).prepared {
            return Ok(None);
        }
        let Some(overlay) = app.get_window(super::super::OVERLAY_WINDOW) else {
            return Ok(None);
        };
        let Some(owner) = app.get_window("main") else {
            // A detached overlay must not remain on screen after its owner dies.
            let _ = overlay.hide();
            return Ok(None);
        };

        let visible = owner.is_visible().map_err(|error| error.to_string())?;
        let minimized = owner.is_minimized().map_err(|error| error.to_string())?;
        if !visible || minimized {
            overlay.hide().map_err(|error| error.to_string())?;
            return Ok(None);
        }
        let bounds = owner_client_bounds(
            owner.inner_position().map_err(|error| error.to_string())?,
            owner.inner_size().map_err(|error| error.to_string())?,
            visible,
            minimized,
        );
        let Some(bounds) = bounds else {
            overlay.hide().map_err(|error| error.to_string())?;
            return Ok(None);
        };

        // Compare actual HWND geometry, not just an internal cache: moving the
        // owner may also move owned popups before Tauri emits the window event.
        if overlay
            .outer_position()
            .map_err(|error| error.to_string())?
            != bounds.position()
        {
            overlay
                .set_position(bounds.position())
                .map_err(|error| error.to_string())?;
        }
        if overlay.inner_size().map_err(|error| error.to_string())? != bounds.size() {
            overlay
                .set_size(bounds.size())
                .map_err(|error| error.to_string())?;
            super::super::input::refresh(app)?;
        }
        Ok(Some(bounds))
    }

    /// Coalesce a burst of resize/move/DPI events to roughly one native bounds
    /// write per frame. A request arriving during synchronization cannot be
    /// lost: the worker replays the latest owner state before going idle.
    pub fn request<R: Runtime>(app: &AppHandle<R>) {
        if !super::super::status(app).prepared {
            return;
        }
        let should_spawn = {
            let Ok(mut state) = queue().lock() else {
                return;
            };
            state.dirty = true;
            if state.running {
                false
            } else {
                state.running = true;
                true
            }
        };
        if !should_spawn {
            return;
        }
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(16)).await;
                if let Ok(mut state) = queue().lock() {
                    state.dirty = false;
                } else {
                    return;
                }
                // Only one owner-geometry worker may enqueue UI mutations.
                // Wait asynchronously for the UI callback (never with a
                // mutex held) so newer resize events coalesce behind it.
                let (done, receive) = tokio::sync::oneshot::channel();
                let ui_handle = handle.clone();
                if handle
                    .run_on_main_thread(move || {
                        let _ = synchronize(&ui_handle);
                        let _ = done.send(());
                    })
                    .is_err()
                {
                    if let Ok(mut state) = queue().lock() {
                        state.running = false;
                    }
                    return;
                }
                if receive.await.is_err() {
                    if let Ok(mut state) = queue().lock() {
                        state.running = false;
                    }
                    return;
                }
                let Ok(mut state) = queue().lock() else {
                    return;
                };
                if !state.dirty {
                    state.running = false;
                    return;
                }
            }
        });
    }

    pub fn main_window_event<R: Runtime>(app: &AppHandle<R>, event: &WindowEvent) {
        if matches!(
            event,
            WindowEvent::Resized(_)
                | WindowEvent::Moved(_)
                | WindowEvent::ScaleFactorChanged { .. }
                | WindowEvent::Focused(_)
                | WindowEvent::CloseRequested { .. }
        ) {
            request(app);
        }
    }
}

#[cfg(windows)]
pub use windows::{main_window_event, request, synchronize};

#[cfg(not(windows))]
pub fn request<R: tauri::Runtime>(_app: &tauri::AppHandle<R>) {}

#[cfg(not(windows))]
pub fn main_window_event<R: tauri::Runtime>(
    _app: &tauri::AppHandle<R>,
    _event: &tauri::WindowEvent,
) {
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_physical_pixels_and_negative_monitor_coordinates() {
        let bounds = owner_client_bounds(
            PhysicalPosition::new(-1679, -180),
            PhysicalSize::new(2600, 1400),
            true,
            false,
        )
        .unwrap();
        assert_eq!(bounds.position(), PhysicalPosition::new(-1679, -180));
        assert_eq!(bounds.size(), PhysicalSize::new(2600, 1400));
    }

    #[test]
    fn suspends_for_hidden_minimized_and_zero_sized_owners() {
        let position = PhysicalPosition::new(30, 40);
        let size = PhysicalSize::new(1200, 720);
        assert_eq!(owner_client_bounds(position, size, false, false), None);
        assert_eq!(owner_client_bounds(position, size, true, true), None);
        assert_eq!(
            owner_client_bounds(position, PhysicalSize::new(0, 720), true, false),
            None
        );
        assert_eq!(
            owner_client_bounds(position, PhysicalSize::new(1200, 0), true, false),
            None
        );
        assert_eq!(
            owner_client_bounds(position, size, true, false)
                .unwrap()
                .width,
            1200
        );
    }

    #[test]
    fn physical_bounds_are_not_reinterpreted_as_css_logical_units() {
        // A 150%-scaled client area is already physical. It must remain 1800,
        // not 2700, pixels wide when sent to the native overlay window.
        let bounds = owner_client_bounds(
            PhysicalPosition::new(48, 112),
            PhysicalSize::new(1800, 1050),
            true,
            false,
        )
        .unwrap();
        assert_eq!(bounds.width, 1800);
        assert_eq!(bounds.height, 1050);
    }
}
