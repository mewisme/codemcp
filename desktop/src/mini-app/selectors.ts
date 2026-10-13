import type {
  ExecutionFeedEvent,
  ExecutionInfo,
  LogEvent,
} from "@/lib/api-types"

import type { MiniAppFeed, ToolRecord } from "./stream"
import type { FilterMode, SelectedItem } from "./types"

export function resolveSelected(
  selected: SelectedItem,
  runtimeEvents: LogEvent[],
  executions: ExecutionInfo[],
  executionEvents: ExecutionFeedEvent[],
  toolRecords: ToolRecord[]
) {
  if (selected.feed === "runtime")
    return {
      feed: "runtime" as const,
      value: runtimeEvents.find((event) => runtimeKey(event) === selected.key),
    }
  if (selected.feed === "executions")
    return {
      feed: "executions" as const,
      value: executions.find((item) => item.id === selected.key),
      events: executionEvents.filter(
        (event) => event.execution_id === selected.key
      ),
    }
  return {
    feed: "tools" as const,
    value: toolRecords.find((item) => item.call_id === selected.key),
  }
}

export function detailTitle(
  detail: ReturnType<typeof resolveSelected> | null,
  selected?: SelectedItem | null
) {
  if (!detail?.value)
    return selected?.feed === "executions"
      ? "Command execution"
      : "Event detail"
  if (detail.feed === "runtime")
    return String(
      (detail.value as LogEvent).event ||
        (detail.value as LogEvent).name ||
        "Runtime event"
    )
  if (detail.feed === "executions") return "Command execution"
  return String((detail.value as ToolRecord).latest.tool || "Tool call")
}

export function detailDescription(
  detail: ReturnType<typeof resolveSelected> | null,
  selected?: SelectedItem | null
) {
  if (!detail?.value) return selected?.key
  if (detail.feed === "runtime") return "Safe runtime projection"
  if (detail.feed === "executions") return (detail.value as ExecutionInfo).id
  return (detail.value as ToolRecord).call_id
}

export function miniAppLaunchTarget(rawURL: string): SelectedItem | null {
  try {
    const url = new URL(rawURL)
    if (url.searchParams.get("feed") !== "executions") return null
    const executionID = url.searchParams.get("execution")?.trim()
    return executionID ? { feed: "executions", key: executionID } : null
  } catch {
    return null
  }
}

export function runtimeKey(event: LogEvent) {
  return String(
    event.sequence ||
      [event.run_id, event.timestamp || event.time, event.event || event.name]
        .filter(Boolean)
        .join(":")
  )
}

export function filterRuntime(event: LogEvent, filter: FilterMode) {
  if (filter === "all") return true
  const level = String(event.level || "").toLowerCase()
  if (filter === "warn") return level === "warn" || level === "warning"
  if (filter === "error") return level === "error"
  if (filter === "success") return level === "info" || level === "debug"
  return true
}

export function filterExecution(item: ExecutionInfo, filter: FilterMode) {
  if (filter === "all") return true
  const status = item.status.toLowerCase()
  if (filter === "error")
    return status === "failed" || status === "timed_out" || status === "error"
  if (filter === "success")
    return status === "success" || status === "completed" || status === "ok"
  return status === filter
}

export function filterTool(record: ToolRecord, filter: FilterMode) {
  if (filter === "all") return true
  const status = String(
    record.latest.status || record.latest.phase || ""
  ).toLowerCase()
  if (filter === "running")
    return status === "running" || status === "start" || status === "progress"
  if (filter === "error") return status === "error" || status === "failed"
  if (filter === "success")
    return (
      status === "ok" ||
      status === "success" ||
      status === "finish" ||
      status === "completed"
    )
  return status === filter
}

export function runtimeHaystack(event: LogEvent) {
  return [
    event.event,
    event.name,
    event.message,
    event.component,
    event.workspace_id,
    event.status,
    event.error,
    event.tool,
    event.method,
    event.source,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
}

export function executionHaystack(item: ExecutionInfo) {
  return [
    item.command,
    item.cwd,
    item.workspace_id,
    item.tool,
    item.status,
    item.source,
    item.id,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
}

export function toolHaystack(record: ToolRecord) {
  const event = record.latest
  return [
    record.call_id,
    event.tool,
    event.method,
    event.workspace_id,
    event.status,
    event.source,
    event.message,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
}

export function searchPlaceholder(feed: MiniAppFeed) {
  if (feed === "executions") return "Search command, cwd, workspace…"
  if (feed === "tools") return "Search tool, call ID, workspace…"
  return "Search event, component, message…"
}

export function filterLabel(filter: FilterMode, feed: MiniAppFeed) {
  if (filter === "all") return "All states"
  if (filter === "success") return feed === "runtime" ? "Info" : "Success"
  if (filter === "warn") return "Warnings"
  if (filter === "error") return "Errors"
  if (filter === "cancelled") return "Cancelled"
  return "Running"
}

export function formatTime(value?: string) {
  if (!value) return "—"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(date)
}
