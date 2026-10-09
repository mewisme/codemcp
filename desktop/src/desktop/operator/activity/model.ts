export interface ActivityEvent {
  version: number
  sequence?: number
  time: string
  run_id?: string
  level: string
  kind: string
  event: string
  component?: string
  message: string
  workspace_id?: string
  tool?: string
  status?: string
  error?: string
  call_id?: string
  execution_id?: string
  completion_id?: string
  phase?: string
  source?: string
  method?: string
  duration_ms?: number
  fields?: Array<{ key: string; value?: unknown; visibility?: string }>
}

export interface ActivityHistory {
  events: ActivityEvent[]
  has_more?: boolean
  next_cursor?: string
  oversized_omitted?: number
}

export interface StreamRecoveryState {
  latest_sequence: number
  gap_count: number
  synchronized: boolean
  resync_required: boolean
}

export interface StreamReconciliationCursor {
  sequence: number
  gapCount: number
  synchronized: boolean
  historyPending: boolean
}

export function shouldReconcileStream(
  stream: StreamRecoveryState,
  previous: StreamReconciliationCursor
) {
  return (
    stream.latest_sequence > previous.sequence ||
    stream.gap_count > previous.gapCount ||
    (stream.synchronized && !previous.synchronized) ||
    (stream.synchronized && previous.historyPending)
  )
}

// A history read does not resolve a stream gap by itself. The runtime must
// also report an authoritative synchronized snapshot before clearing the
// visible recovery state.
export function streamRecoveryComplete(
  stream: StreamRecoveryState,
  historyLoaded: boolean
) {
  return historyLoaded && stream.synchronized && !stream.resync_required
}

export function streamRecoveryNotice(
  stream: StreamRecoveryState,
  previous: StreamReconciliationCursor,
  historyLoaded: boolean
) {
  if (streamRecoveryComplete(stream, historyLoaded)) return ""
  if (stream.resync_required)
    return "Stream overflow: waiting for an authoritative resync."
  if (
    stream.gap_count > previous.gapCount ||
    (stream.gap_count > 0 && !stream.synchronized) ||
    previous.historyPending ||
    !historyLoaded
  ) {
    return "Stream gap detected; log history is being reconciled."
  }
  return ""
}

const LIMIT = 100

export function parseActivityHistory(value: unknown): ActivityHistory {
  if (!value || typeof value !== "object")
    throw new Error("Invalid logs response")
  const record = value as Record<string, unknown>
  if (!Array.isArray(record.events) || record.events.length > LIMIT)
    throw new Error("Invalid logs batch")
  const events = record.events.map((item) => {
    if (!item || typeof item !== "object") throw new Error("Invalid log event")
    const event = item as Record<string, unknown>
    if (
      event.version !== 1 ||
      typeof event.time !== "string" ||
      typeof event.message !== "string" ||
      typeof event.event !== "string" ||
      typeof event.level !== "string" ||
      typeof event.kind !== "string"
    ) {
      throw new Error("Unsupported log event schema")
    }
    return item as ActivityEvent
  })
  if (
    record.next_cursor !== undefined &&
    (typeof record.next_cursor !== "string" || record.next_cursor.length > 4096)
  ) {
    throw new Error("Invalid log cursor")
  }
  return {
    events,
    has_more: record.has_more === true,
    next_cursor: record.next_cursor as string | undefined,
    oversized_omitted:
      typeof record.oversized_omitted === "number"
        ? record.oversized_omitted
        : 0,
  }
}
