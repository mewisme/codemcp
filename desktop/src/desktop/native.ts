import { invoke } from "@tauri-apps/api/core"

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

export function setDesktopSurfaceVisible(surfaceId: string, visible: boolean) {
  return invoke<void>("desktop_surface_set_visible", {
    surface_id: surfaceId,
    visible,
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

export function invokeDesktopRuntimeOperation<T>(
  operation: string,
  input: unknown,
  confirmed = false
) {
  return invoke<T>("desktop_runtime_invoke", {
    operation,
    input,
    confirmed,
  })
}
