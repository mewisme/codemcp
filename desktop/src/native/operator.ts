import { invoke } from "@tauri-apps/api/core"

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
  attempt_generation?: number
  updated_at?: string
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

/** Cancels the pending interactive ChatGPT sign-in; false when none runs. */
export function cancelDesktopChatGPTLogin() {
  return invoke<boolean>("desktop_runtime_cancel_login")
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
