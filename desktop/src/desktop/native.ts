import { invoke } from "@tauri-apps/api/core"

export interface DesktopNavigationIntent {
  navigation_id?: number
  route:
    | "/home"
    | "/runtime"
    | "/agents"
    | "/approvals"
    | "/workspaces"
    | "/activity"
    | "/settings"
  target_id?: string
  workspace_id?: string
  resource_id?: string
}

export function takeDesktopNavigation() {
  return invoke<DesktopNavigationIntent | null>("desktop_take_navigation")
}

export function launcherStartupEnabled() {
  return invoke<boolean>("desktop_startup_enabled")
}

export function setLauncherStartup(enabled: boolean) {
  return invoke<boolean>("desktop_set_startup", { enabled })
}

/** Saved by the native launcher, independently of Go runtime configuration. */
export interface DesktopNotificationPreferences {
  enabled: boolean
  approval: boolean
  completion: boolean
  background: boolean
  suppress_when_focused: boolean
}

export function readDesktopNotificationPreferences() {
  return invoke<DesktopNotificationPreferences>(
    "desktop_notification_preferences_get"
  )
}

export function setDesktopNotificationPreferences(
  preferences: DesktopNotificationPreferences
) {
  return invoke<DesktopNotificationPreferences>(
    "desktop_notification_preferences_set",
    { preferences }
  )
}

export function hideDesktop() {
  return invoke<void>("desktop_hide")
}

export function desktopTrayAvailable() {
  return invoke<boolean>("desktop_tray_available")
}

export function quitDesktop() {
  return invoke<void>("desktop_quit")
}

export type DesktopConnectionPhase =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "degraded"
  | "closed"

export type DesktopConnectionReason =
  | "transport_lost"
  | "runtime_replaced"
  | "incompatible_protocol"
  | "authentication_rejected"
  | "capacity"
  | "protocol_error"

export interface DesktopConnectionSnapshot {
  phase: DesktopConnectionPhase
  runtime_id?: string
  run_id?: string
  target_id?: string
  session_id?: string
  control_connected: boolean
  stream_connected: boolean
  reconnect_attempt: number
  runtime_replacements: number
  reason?: DesktopConnectionReason
}

/** Native-only attach progress; never contains endpoint or session credentials. */
export interface DesktopRuntimeAttachmentStatus {
  stage: "idle" | "inspecting" | "bootstrapping" | "preparing" | "connected" | "failed"
  target_id?: string
  elapsed_ms: number
  attempt: number
  error?: string
}

export function readDesktopAttachmentStatus() {
  return invoke<DesktopRuntimeAttachmentStatus>("desktop_runtime_attachment_status")
}

export type RuntimeTargetKind = "native_windows" | "native_unix" | "wsl"

export type RuntimeTargetState =
  | "missing"
  | "stopped"
  | "starting"
  | "ready"
  | "incompatible"
  | "upgrading"
  | "unavailable"

export type RuntimeTargetRecovery =
  | "none"
  | "setup_required"
  | "start_required"
  | "retry"
  | "update_required"
  | "wait"

export interface RuntimeTargetDiagnostic {
  code: string
  retryable: boolean
}

export interface RuntimeReadiness {
  id: string
  label: string
  configured: boolean
  ready: boolean
}

export interface SelectedRuntimeTarget {
  kind: RuntimeTargetKind
  distribution?: string
  target_id?: string
}

export interface RuntimeTargetView {
  target_id: string
  kind: RuntimeTargetKind
  name: string
  distribution?: string
  platform: string
  arch: string
  runtime_version?: string
  protocol_version: number
  config_root_id: string
  binary_installed: boolean
  configured: boolean
  running: boolean
  managed: boolean
  ownership_conflict: boolean
  state: RuntimeTargetState
  recovery: RuntimeTargetRecovery
  degraded: boolean
  lifecycle_operations: string[]
  preferred_scope?: "user" | "system"
  readiness: RuntimeReadiness[]
  diagnostics: RuntimeTargetDiagnostic[]
  selected: boolean
  active: boolean
}

export interface RuntimeTargetLocator {
  kind: RuntimeTargetKind
  distribution?: string
}

export interface RuntimeTargetDiscoveryIssue {
  locator: RuntimeTargetLocator
  code: string
  retryable: boolean
}

export interface RuntimeTargetsSnapshot {
  targets: RuntimeTargetView[]
  issues: RuntimeTargetDiscoveryIssue[]
  selected?: SelectedRuntimeTarget
  active_target_id?: string
  connection: DesktopConnectionSnapshot
  switch_generation: number
}

export interface RuntimeSwitchResult {
  target: RuntimeTargetView
  connection: DesktopConnectionSnapshot
  workspace_selection_cleared: boolean
  surface_rebind_required: boolean
  switch_generation: number
}

export interface DesktopAgentSnapshot {
  id: string
  title?: string
  parent_id?: string
  depth: number
  workspace_id: string
  backend: string
  state: string
  turn: number
  revision: number
  updated_at?: string
}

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

export interface DesktopOperatorStream {
  events: Array<Record<string, unknown>>
  latest_sequence: number
  gap_count: number
  synchronized: boolean
  resync_required: boolean
  last_gap_reason: string
}

export interface DesktopOperatorState {
  target_id: string
  run_id?: string | null
  connection_generation: number
  connected: boolean
  streams: Record<string, DesktopOperatorStream>
}

export function readDesktopOperatorState() {
  return invoke<DesktopOperatorState>("desktop_operator_state")
}

export interface DesktopOperationDescriptor {
  id: string
  kind: string
  audience: string
  risk: string
  confirmation: string
  readiness: { ready: boolean; unavailable_reason?: string }
  presentation: Record<string, unknown>
  surface: Record<string, unknown>
}

export interface DesktopOperationCatalogPage {
  version: number
  offset: number
  total: number
  next_offset?: number
  operations: DesktopOperationDescriptor[]
}

export function readDesktopOperationCatalog(
  targetId: string,
  offset = 0,
  expectedGeneration?: number,
  expectedRunId?: string
) {
  return invoke<DesktopOperationCatalogPage>("desktop_operation_catalog", {
    expected_target_id: targetId,
    expected_generation: expectedGeneration,
    expected_run_id: expectedRunId,
    offset,
  })
}

export function readDesktopOpenAIState() {
  return invoke<DesktopOpenAIState>("desktop_openai_state")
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
  const task = pendingDesktopSurfaceRoute.catch(() => {}).then(() =>
    invoke<void>("desktop_surface_set_route_active", { active })
  )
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

/** Only exact allowlisted Prompt names are intercepted in the native primary composer. */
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

export function readDesktopConnectionState() {
  return invoke<DesktopConnectionSnapshot>("desktop_connection_state")
}

export function readRuntimeTargets() {
  return invoke<RuntimeTargetsSnapshot>("desktop_runtime_targets")
}

export function switchRuntimeTarget(targetId: string) {
  return invoke<RuntimeSwitchResult>("desktop_runtime_switch", {
    target_id: targetId,
  })
}

export function startRuntimeTarget(targetId: string) {
  return invoke<RuntimeSwitchResult>("desktop_runtime_start", {
    target_id: targetId,
  })
}

export function retryRuntimeTarget(targetId: string) {
  return invoke<RuntimeSwitchResult>("desktop_runtime_retry", {
    target_id: targetId,
  })
}

export function manageRuntimeTarget(
  targetId: string,
  action: "down" | "restart"
) {
  return invoke<RuntimeTargetView>("desktop_runtime_lifecycle", {
    expected_target_id: targetId,
    action,
  })
}

export function invokeDesktopRuntimeOperation<T>(
  operation: string,
  input: unknown,
  confirmed = false,
  expectedTargetId?: string,
  expectedGeneration?: number,
  expectedRunId?: string
) {
  return invoke<T>("desktop_runtime_invoke", {
    operation,
    input,
    confirmed,
    expected_target_id: expectedTargetId,
    expected_generation: expectedGeneration,
    expected_run_id: expectedRunId,
  })
}
