import { invokeDesktopRuntimeOperation } from "@/native/operator"

export type LogsReadBinding = {
  targetId?: string
  generation?: number
  runId?: string
  connected: boolean
}

export type LogsReadEvent = {
  run_id: string
  sequence: number
  time: string
  level: string
  message: string
  component?: string
  name?: string
}

export type LogsReadPage = {
  events: LogsReadEvent[]
  has_more?: boolean
  next_cursor?: string
  oversized_omitted?: number
}

export type LogsPathInfo = { path: string; files: number; bytes: number }

function assertConnected(
  binding: LogsReadBinding,
): asserts binding is LogsReadBinding & {
  targetId: string
  generation: number
  runId: string
} {
  if (
    !binding.connected ||
    !binding.targetId ||
    !binding.runId ||
    !Number.isSafeInteger(binding.generation) ||
    (binding.generation ?? -1) < 0
  )
    throw new Error("Select a connected Go runtime session")
}

function validEvent(value: unknown, runId: string): value is LogsReadEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const event = value as Record<string, unknown>
  return (
    event.run_id === runId &&
    Number.isSafeInteger(event.sequence) &&
    (event.sequence as number) > 0 &&
    typeof event.time === "string" &&
    typeof event.level === "string" &&
    typeof event.message === "string"
  )
}

export async function readRuntimeLogs(
  binding: LogsReadBinding,
  cursor?: string,
): Promise<LogsReadPage> {
  assertConnected(binding)
  if (cursor && cursor.length > 2048) throw new Error("Invalid log cursor")
  const result = await invokeDesktopRuntimeOperation<unknown>(
    "logs.read",
    { limit: 100, ...(cursor ? { cursor } : {}) },
    false,
    binding.targetId,
    binding.generation,
    binding.runId,
  )
  if (!result || typeof result !== "object" || Array.isArray(result))
    throw new Error("Invalid Go log snapshot")
  const page = result as LogsReadPage
  if (
    !Array.isArray(page.events) ||
    page.events.length > 200 ||
    page.events.some((event) => !validEvent(event, binding.runId!)) ||
    (page.next_cursor !== undefined &&
      (typeof page.next_cursor !== "string" ||
        page.next_cursor.length > 2048)) ||
    (page.has_more !== undefined && typeof page.has_more !== "boolean") ||
    (page.oversized_omitted !== undefined &&
      (!Number.isSafeInteger(page.oversized_omitted) ||
        page.oversized_omitted < 0))
  )
    throw new Error(
      "Go logs.read returned an invalid or foreign-run projection",
    )
  return page
}

function parseLogsPathInfo(result: unknown, operation: string): LogsPathInfo {
  if (!result || typeof result !== "object" || Array.isArray(result))
    throw new Error(`Invalid Go ${operation} response`)
  const info = result as LogsPathInfo
  if (
    typeof info.path !== "string" ||
    !info.path ||
    !Number.isSafeInteger(info.files) ||
    info.files < 0 ||
    !Number.isSafeInteger(info.bytes) ||
    info.bytes < 0
  )
    throw new Error(`Invalid Go ${operation} response`)
  return info
}

export async function readRuntimeLogPath(
  binding: LogsReadBinding,
): Promise<LogsPathInfo> {
  assertConnected(binding)
  const result = await invokeDesktopRuntimeOperation<unknown>(
    "logs.path",
    {},
    false,
    binding.targetId,
    binding.generation,
    binding.runId,
  )
  return parseLogsPathInfo(result, "logs.path")
}

// Destructive: removes the persisted Go runtime journal. Callers must obtain
// an explicit operator confirmation first; Go returns refreshed path metadata.
export async function clearRuntimeLogs(
  binding: LogsReadBinding,
): Promise<LogsPathInfo> {
  assertConnected(binding)
  const result = await invokeDesktopRuntimeOperation<unknown>(
    "logs.clear",
    {},
    true,
    binding.targetId,
    binding.generation,
    binding.runId,
  )
  return parseLogsPathInfo(result, "logs.clear")
}
