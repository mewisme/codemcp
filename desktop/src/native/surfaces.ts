import { invoke } from "@tauri-apps/api/core"

import type { NativeGeometry } from "../openai/surface-diagnostics"
import type { DesktopAgentSnapshot } from "./operator"

export interface DesktopAgentSurface {
  surface_id: string
  owner: "launcher_primary" | "managed_agent"
  agent_id: string
  workspace_id: string
  state: "acquired" | "released" | "failed"
}

export interface DesktopOpenAIState {
  target_id: string
  run_id?: string
  connection_generation: number
  agents: DesktopAgentSnapshot[]
  surfaces: DesktopAgentSurface[]
  synchronized: boolean
  sync_error?: string
}

export interface DesktopChatGPTStatus {
  enabled: boolean
  state: string
  surface_provider?: "desktop" | "browser"
  desktop_host_available: boolean
  desktop_profile_ready: boolean
  desktop_primary_attached: boolean
  desktop_login_in_progress?: boolean
  desktop_engine?: string
  authenticated: boolean
  reason?: string
}

export function readDesktopOpenAIState() {
  return invoke<DesktopOpenAIState>("desktop_openai_state")
}

/** Request new authoritative snapshots for the exact current runtime. */
export function resyncDesktopOpenAIState(state: DesktopOpenAIState) {
  if (!state.run_id) {
    return Promise.reject(new Error("Active runtime run ID is unavailable"))
  }
  return invoke<void>("desktop_openai_resync", {
    expected_target_id: state.target_id,
    expected_run_id: state.run_id,
    expected_generation: state.connection_generation,
  })
}

export function readDesktopSurfaceGeometry(
  surfaceId: string
): Promise<NativeGeometry | null> {
  return invoke<NativeGeometry | null>("desktop_surface_geometry_snapshot", {
    surface_id: surfaceId,
  })
}

export function setDesktopSurfaceBounds(
  surfaceId: string,
  bounds: { x: number; y: number; width: number; height: number }
) {
  return invoke<void>("desktop_surface_set_bounds", {
    surface_id: surfaceId,
    ...bounds,
  })
}

/** Check actual native WebView2 geometry and repair it without reloading
 * the browser. A background/parked surface is never brought into view. */
export function reconcileDesktopSurfaceBounds(
  surfaceId: string,
  bounds: { x: number; y: number; width: number; height: number }
) {
  return invoke<boolean>("desktop_surface_reconcile_bounds", {
    surface_id: surfaceId,
    ...bounds,
  })
}

export function setDesktopSurfaceVisible(surfaceId: string, visible: boolean) {
  return invoke<void>("desktop_surface_set_visible", {
    surface_id: surfaceId,
    visible,
  })
}

// Serialize route-gate IPC across rapid navigation; on a non-OpenAI route
// late set_visible(true) must never put the native child over the shell.
let pendingDesktopSurfaceRoute: Promise<void> = Promise.resolve()
export function setDesktopSurfaceRouteActive(active: boolean): Promise<void> {
  const task = pendingDesktopSurfaceRoute
    .catch(() => {})
    .then(() => invoke<void>("desktop_surface_set_route_active", { active }))
  pendingDesktopSurfaceRoute = task
  return task
}

export function setDesktopSurfaceAppearance(
  surfaceId: string,
  theme: "light" | "dark",
  canvas: boolean,
  transparency: number
) {
  return invoke<void>("desktop_surface_set_appearance", {
    surface_id: surfaceId,
    theme,
    canvas,
    transparency,
  })
}

/** Applies only prefers-color-scheme, leaving native Canvas surfaces untouched. */
export function setDesktopSurfaceColorScheme(
  surfaceId: string,
  theme: "light" | "dark"
) {
  return invoke<void>("desktop_surface_set_color_scheme", {
    surface_id: surfaceId,
    theme,
  })
}

export function setDesktopSurfaceCanvasWallpaper(
  surfaceId: string,
  image: string,
  width: number,
  height: number,
  offsetX: number,
  offsetY: number
) {
  return invoke<void>("desktop_surface_set_canvas_wallpaper", {
    surface_id: surfaceId,
    image,
    width,
    height,
    offset_x: offsetX,
    offset_y: offsetY,
  })
}

export function setDesktopSurfaceCanvasEffect(
  surfaceId: string,
  effect: "none" | "grid" | "ripple" | "clouds" | "glitch" | "vhs",
  animate: boolean
) {
  return invoke<void>("desktop_surface_set_canvas_effect", {
    surface_id: surfaceId,
    effect,
    animate,
  })
}

/** Append trusted, rendered Prompt text to the primary ChatGPT draft, never submitting. */
export function insertDesktopSurfacePromptText(
  surfaceId: string,
  text: string
) {
  return invoke<boolean>("desktop_surface_insert_prompt_text", {
    surface_id: surfaceId,
    text,
  })
}

/** Legacy slash-name interception; the Desktop Prompt picker no longer uses it. */
export function setDesktopSurfaceSlashPrompts(
  surfaceId: string,
  names: string[]
) {
  return invoke<void>("desktop_surface_set_slash_prompts", {
    surface_id: surfaceId,
    names,
  })
}

/** Drains only a Prompt name, never a ChatGPT conversation or draft. */
export function takeDesktopSurfaceSlashPrompt(surfaceId: string) {
  return invoke<string | null>("desktop_surface_take_slash_prompt", {
    surface_id: surfaceId,
  })
}

/** Applies a trusted Go-rendered Prompt to the primary composer without sending it. */
export function applyDesktopSurfaceSlashPrompt(
  surfaceId: string,
  name: string,
  text: string
) {
  return invoke<boolean>("desktop_surface_apply_slash_prompt", {
    surface_id: surfaceId,
    name,
    text,
  })
}

export function focusDesktopSurface(surfaceId: string) {
  return invoke<void>("desktop_surface_focus", { surface_id: surfaceId })
}
