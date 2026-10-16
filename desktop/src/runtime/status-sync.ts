export type StatusSyncMode = "full" | "delta"

export interface StatusSyncQuery {
  target?: string
  targets?: string[]
  workspace_id?: string
  since?: string
  wait_ms?: number
  page_after?: string
  page_cursor?: string
}

export interface StatusSyncTarget {
  id: string
  kind: string
  owner: string
  phase: string
  health: string
  ready: boolean
  enabled: boolean | null
  configured: boolean | null
  generation: number
  revision: number
  observed_at: string
  stale: boolean
  reason_code?: string
  operation_id?: string
  operation_step?: string
  details?: Record<string, number>
  actions?: Array<{ action: string; supported: boolean; allowed: boolean }>
}

export interface StatusSyncResponse {
  schema_version: 1
  run_id: string
  revision: number
  cursor: string
  mode: StatusSyncMode
  changed: boolean
  resync_required: boolean
  targets: StatusSyncTarget[]
  removed: string[]
  errors: Array<{ code: string }>
  next_page?: string
}

export function validateStatusSyncResponse(
  response: StatusSyncResponse,
  expectedRunId: string
): StatusSyncResponse {
  if (
    response?.schema_version !== 1 ||
    response.run_id !== expectedRunId ||
    !Number.isSafeInteger(response.revision) ||
    response.revision < 0 ||
    !response.cursor ||
    (response.mode !== "full" && response.mode !== "delta") ||
    typeof response.changed !== "boolean" ||
    typeof response.resync_required !== "boolean" ||
    !Array.isArray(response.targets) ||
    !Array.isArray(response.removed) ||
    !Array.isArray(response.errors)
  ) {
    throw new Error("Desktop status sync response is stale or invalid")
  }
  return response
}
