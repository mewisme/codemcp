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

export function readDesktopConnectionState() {
  return invoke<DesktopConnectionSnapshot>("desktop_connection_state")
}
