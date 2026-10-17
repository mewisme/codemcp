//! Native child placement and route-gated offscreen parking.
//! Only the Desktop shell route may present a managed browser onscreen.
//! Delayed UI-thread jobs must re-read the latest state after acquiring no lock.
#[cfg(target_os = "windows")]
use super::adapter::TauriChildWebviewAdapter;
#[cfg(any(test, target_os = "windows"))]
use super::bounds::parked_surface_bounds;
#[cfg(target_os = "windows")]
use super::bounds::surface_rect;
#[cfg(any(test, target_os = "windows"))]
use super::*;

#[cfg(any(test, target_os = "windows"))]
#[derive(Debug, Default)]
pub(super) struct SurfacePresentation {
    pub(super) bounds: Option<SurfaceBounds>,
    pub(super) primary: bool,
    pub(super) requested: bool,
    pub(super) presented: bool,
}

#[cfg(any(test, target_os = "windows"))]
impl SurfacePresentation {
    // Layout commands may arrive before a surface is made visible. Cache
    // them without accidentally bringing a parked browser over the shell.
    pub(super) fn update_bounds(&mut self, bounds: SurfaceBounds) -> Option<SurfaceBounds> {
        self.bounds = Some(bounds);
        self.presented.then_some(bounds)
    }

    pub(super) fn transition(&mut self, presented: bool) -> SurfaceBounds {
        self.requested = presented;
        self.presented = presented;
        if presented {
            self.bounds.unwrap_or_else(parked_surface_bounds)
        } else {
            parked_surface_bounds()
        }
    }
}

#[cfg(any(test, target_os = "windows"))]
#[derive(Debug, Default)]
pub(super) struct PresentationState {
    route_active: bool,
    pub(super) surfaces: HashMap<String, SurfacePresentation>,
}

#[cfg(any(test, target_os = "windows"))]
impl PresentationState {
    // Record desired visibility independently from the current shell route.
    // A surface requested while hidden remains parked until route restoration.
    pub(super) fn set_requested(
        &mut self,
        label: &str,
        visible: bool,
    ) -> Option<Vec<(String, bool)>> {
        let primary = self.surfaces.get(label)?.primary;
        let mut changes = Vec::new();
        // Native children sit above React. Keep at most one surface of each
        // role onscreen even if a previous React cleanup never reached us.
        if visible {
            for (other_label, other) in self.surfaces.iter_mut() {
                if other_label != label
                    && other.primary == primary
                    && (other.requested || other.presented)
                {
                    other.transition(false);
                    changes.push((other_label.clone(), false));
                }
            }
        }
        let presented = visible && self.route_active;
        let surface = self.surfaces.get_mut(label)?;
        surface.transition(presented);
        surface.requested = visible;
        changes.push((label.to_owned(), presented));
        Some(changes)
    }

    pub(super) fn set_route_active(&mut self, active: bool) -> Vec<(String, bool)> {
        self.route_active = active;
        let mut labels = Vec::new();
        for (label, presentation) in self.surfaces.iter_mut() {
            let target = presentation.requested && active;
            if presentation.presented == target && target {
                continue;
            }
            presentation.presented = target;
            labels.push((label.clone(), target));
        }
        labels
    }

    // UI-thread callback reads the latest decision, never a stale captured
    // layout or visibility flag from an earlier native command.
    pub(super) fn placement(&self, label: &str) -> Option<(SurfaceBounds, bool)> {
        self.surfaces.get(label).map(|surface| {
            let presented = self.route_active && surface.presented;
            (
                if presented {
                    surface.bounds.unwrap_or_else(parked_surface_bounds)
                } else {
                    parked_surface_bounds()
                },
                presented,
            )
        })
    }
}

#[cfg(target_os = "windows")]
impl TauriChildWebviewAdapter {
    /// Route, size, and visibility updates can be emitted from unrelated
    /// async IPC handlers. Record the latest desired placement under a short
    /// mutex, then apply it on the Tauri UI thread without that mutex held.
    /// Reading state inside the callback means delayed/stale commands cannot
    /// resurrect a WebView after the shell changed routes.
    pub(super) fn schedule_placement(
        &self,
        label: &str,
        ensure_visible: bool,
    ) -> SurfaceResult<()> {
        let app = self.app.clone();
        let presentations = self.presentations.clone();
        let label = label.to_owned();
        self.app.run_on_main_thread(move || {
            let placement = {
                let Ok(state) = presentations.lock() else {
                    return;
                };
                state.placement(&label)
            };
            let Some((bounds, presented)) = placement else {
                return;
            };
            let Some(webview) = app.get_webview(&label) else {
                return;
            };
            if let Err(error) = webview.set_bounds(surface_rect(bounds)) {
                eprintln!("CodeMCP native WebView placement failed for {label}: {error}");
                // A failed offscreen park or shrink leaves the old child window
                // above React, potentially covering an empty Managed Agents
                // pane. Hide only on failure; a later successful present will
                // show the same controller without navigating or recreating it.
                if let Err(hide_error) = webview.hide() {
                    eprintln!(
                        "CodeMCP native WebView fallback hide failed for {label}: {hide_error}"
                    );
                }
                return;
            }
            // Normal bounds updates never need another show() (which can
            // trigger Win32 focus/window events). Only a visibility or route
            // transition explicitly reasserts the child window's liveness.
            if ensure_visible && presented {
                if let Err(error) = webview.show() {
                    eprintln!("CodeMCP native WebView visibility failed for {label}: {error}");
                }
            }
        })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changing_route_never_unparks_a_hidden_agent_and_preserves_requested_state() {
        let mut state = PresentationState::default();
        let id = "managed-browser";
        state
            .surfaces
            .insert(id.into(), SurfacePresentation::default());
        let bounds = SurfaceBounds {
            x: 16.0,
            y: 32.0,
            width: 520.0,
            height: 680.0,
        };
        assert_eq!(
            state.surfaces.get_mut(id).unwrap().update_bounds(bounds),
            None
        );
        assert_eq!(
            state.set_requested(id, true),
            Some(vec![(id.into(), false)])
        );
        assert_eq!(state.placement(id), Some((parked_surface_bounds(), false)));

        assert_eq!(state.set_route_active(true), vec![(id.to_owned(), true)]);
        assert_eq!(state.placement(id), Some((bounds, true)));
        assert_eq!(state.set_route_active(false), vec![(id.to_owned(), false)]);
        assert_eq!(state.placement(id), Some((parked_surface_bounds(), false)));
        // A stale native UI-thread callback still sees the latest parked state.
        assert_eq!(state.placement(id), Some((parked_surface_bounds(), false)));

        assert_eq!(
            state.set_requested(id, false),
            Some(vec![(id.into(), false)])
        );
        assert_eq!(state.set_route_active(true), vec![(id.to_owned(), false)]);
        assert_eq!(state.placement(id), Some((parked_surface_bounds(), false)));
        assert_eq!(state.set_requested(id, true), Some(vec![(id.into(), true)]));
        assert_eq!(state.placement(id), Some((bounds, true)));
    }

    #[test]
    fn native_visibility_and_bounds_require_an_existing_placement_record() {
        let mut state = PresentationState::default();
        state.set_route_active(true);
        assert_eq!(state.set_requested("unknown", true), None);
        assert_eq!(state.placement("unknown"), None);
    }

    #[test]
    fn showing_another_agent_parks_previous_without_parking_primary() {
        let mut state = PresentationState::default();
        for (id, primary) in [("primary", true), ("agent-a", false), ("agent-b", false)] {
            state.surfaces.insert(
                id.into(),
                SurfacePresentation {
                    primary,
                    ..Default::default()
                },
            );
        }
        state.set_route_active(true);
        assert_eq!(
            state.set_requested("primary", true),
            Some(vec![("primary".into(), true)])
        );
        assert_eq!(
            state.set_requested("agent-a", true),
            Some(vec![("agent-a".into(), true)])
        );
        assert_eq!(
            state.set_requested("agent-b", true),
            Some(vec![("agent-a".into(), false), ("agent-b".into(), true)])
        );
        assert_eq!(
            state.placement("agent-a"),
            Some((parked_surface_bounds(), false))
        );
        assert!(!state.surfaces["agent-a"].requested);
        assert!(state.placement("agent-b").unwrap().1);
        assert!(state.placement("primary").unwrap().1);
        state.set_route_active(false);
        assert_eq!(
            state.placement("agent-a"),
            Some((parked_surface_bounds(), false))
        );
        state.set_route_active(true);
        assert_eq!(
            state.placement("agent-a"),
            Some((parked_surface_bounds(), false))
        );
        assert!(state.placement("agent-b").unwrap().1);
    }

    #[test]
    fn showing_another_primary_parks_old_primary_after_reconnect() {
        let mut state = PresentationState::default();
        for id in ["old", "new"] {
            state.surfaces.insert(
                id.into(),
                SurfacePresentation {
                    primary: true,
                    ..Default::default()
                },
            );
        }
        state.set_route_active(true);
        state.set_requested("old", true);
        assert_eq!(
            state.set_requested("new", true),
            Some(vec![("old".into(), false), ("new".into(), true)])
        );
        assert_eq!(
            state.placement("old"),
            Some((parked_surface_bounds(), false))
        );
    }

    #[test]
    fn stale_bounds_and_route_callbacks_cannot_restore_occluded_surface() {
        let mut state = PresentationState::default();
        state.surfaces.insert(
            "primary".into(),
            SurfacePresentation {
                primary: true,
                ..Default::default()
            },
        );
        let initial = SurfaceBounds {
            x: 25.0,
            y: 40.0,
            width: 800.0,
            height: 600.0,
        };
        let updated = SurfaceBounds {
            x: 38.0,
            y: 51.0,
            width: 900.0,
            height: 650.0,
        };
        state.set_route_active(true);
        assert_eq!(
            state
                .surfaces
                .get_mut("primary")
                .unwrap()
                .update_bounds(initial),
            None
        );
        state.set_requested("primary", true);
        assert_eq!(state.placement("primary"), Some((initial, true)));
        state.set_route_active(false);
        assert_eq!(
            state
                .surfaces
                .get_mut("primary")
                .unwrap()
                .update_bounds(updated),
            None
        );
        assert_eq!(
            state.placement("primary"),
            Some((parked_surface_bounds(), false))
        );
        assert!(state.surfaces["primary"].requested);
        state.set_requested("primary", false);
        state.set_route_active(true);
        assert_eq!(
            state.placement("primary"),
            Some((parked_surface_bounds(), false))
        );
        state.set_requested("primary", true);
        assert_eq!(state.placement("primary"), Some((updated, true)));
    }
}
