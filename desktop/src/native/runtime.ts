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

/** Native-only attach progress; never contains endpoint or session credentials. */
export interface DesktopRuntimeAttachmentStatus {
  stage:
    | "idle"
    | "inspecting"
    | "bootstrapping"
    | "preparing"
    | "connected"
    | "failed"
  target_id?: string
  elapsed_ms: number
  attempt: number
  error?: string
}

export function readDesktopAttachmentStatus() {
  return invoke<DesktopRuntimeAttachmentStatus>(
    "desktop_runtime_attachment_status"
  )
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
  | "prerequisite_required"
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
  action: "down" | "restart",
  binding: {
    generation: number
    state: RuntimeTargetState
    runId?: string
    confirmed: true
  }
) {
  return invoke<RuntimeTargetView>("desktop_runtime_lifecycle", {
    expected_target_id: targetId,
    action,
    expected_generation: binding.generation,
    expected_state: binding.state,
    expected_run_id: binding.runId,
    confirmed: binding.confirmed,
  })
}
