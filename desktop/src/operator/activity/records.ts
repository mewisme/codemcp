import type { ActivityEvent } from "./model"

export interface ActivityRecord {
  key: string
  first: ActivityEvent
  latest: ActivityEvent
  steps: ActivityEvent[]
}

/** Shared stable identity for single events and TUI-like tool-call records. */
export function activityEventKey(event: ActivityEvent): string {
  if (event.sequence != null)
    return `${event.run_id ?? "runtime"}:${event.sequence}`
  const source = [
    event.run_id,
    event.time,
    event.kind,
    event.event,
    event.component,
    event.message,
  ].join("|")
  let hash = 2166136261
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `entry:${(hash >>> 0).toString(36)}`
}

function eventOrder(a: ActivityEvent, b: ActivityEvent): number {
  // Prefer a canonical sequence when events belong to the same run/stream.
  if (a.run_id === b.run_id && a.sequence != null && b.sequence != null)
    return a.sequence - b.sequence
  const left = Date.parse(a.time)
  const right = Date.parse(b.time)
  if (Number.isFinite(left) && Number.isFinite(right) && left !== right)
    return left - right
  if (a.sequence != null && b.sequence != null) return a.sequence - b.sequence
  return 0
}

/**
 * TUI parity: a lifecycle exists once, keyed by the authoritative resource
 * identity for its stream. Missing IDs stay independent; never merge two
 * concurrent invocations by tool name, timestamp, or status alone.
 */
export function activityRecords(
  events: ActivityEvent[],
  groupCalls: boolean
): ActivityRecord[] {
  const ordered = [...events].sort(eventOrder)
  const byKey = new Map<string, ActivityRecord>()
  for (const event of ordered) {
    const identity = event.call_id?.trim()
      ? { kind: "call", id: event.call_id }
      : event.execution_id?.trim()
        ? { kind: "execution", id: event.execution_id }
        : event.completion_id?.trim()
          ? { kind: "completion", id: event.completion_id }
          : null
    const canonicalKey =
      groupCalls && identity
        ? `${identity.kind}:${event.run_id ?? "runtime"}:${identity.id}`
        : activityEventKey(event)
    const record = byKey.get(canonicalKey)
    if (record && groupCalls && identity) {
      record.steps.push(event)
      record.latest = event
    } else {
      // Synthetic/no-sequence events may share identical text and timestamps.
      // Preserve every one rather than accidentally merging them.
      let key = canonicalKey
      let duplicate = 1
      while (byKey.has(key)) key = `${canonicalKey}:${duplicate++}`
      byKey.set(key, {
        key,
        first: event,
        latest: event,
        steps: [event],
      })
    }
  }
  return [...byKey.values()].reverse()
}

export function activityStatus(event: ActivityEvent): string {
  if (event.status) return event.status.toLowerCase()
  if (event.phase === "start" || /\.started$/.test(event.event))
    return "running"
  if (/\.failed$/.test(event.event)) return "error"
  if (/\.cancelled$/.test(event.event)) return "cancelled"
  if (event.phase === "finish" || /\.completed$/.test(event.event)) return "ok"
  return event.level
}
