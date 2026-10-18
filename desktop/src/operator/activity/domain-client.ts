import { invokeDesktopRuntimeOperation } from "@/native/operator"

export type DomainBinding = {
  targetId?: string
  generation?: number
  runId?: string
  workspaceId?: string
  connected: boolean
}

export type ExecutionRecord = {
  id: string
  workspace_id: string
  tool: string
  command?: string
  status: string
  started_at: string
  finished_at?: string
  execution_id?: string
  call_id?: string
  exit_code?: number | null
  timed_out?: boolean
}
export type ExecutionDetail = {
  execution: ExecutionRecord
  stdout: string
  stderr: string
  latest_sequence: number
}
export type ProcessRecord = {
  id: string
  execution_id?: string
  pid: number
  command: string
  cwd: string
  started_at: string
  running: boolean
  exit_code?: number | null
  signal?: string | null
  workspace_id?: string
}
export type CompletionRecord = {
  id: string
  sequence: number
  agent_id: string
  workspace_id: string
  status: string
  title: string
  summary?: string
  created_at: string
  supersedes_id?: string
}
export type DomainType = "executions" | "processes" | "completions"
export type DomainRecord = ExecutionRecord | ProcessRecord | CompletionRecord
export type DomainFeed = {
  events?: unknown[]
  executions?: ExecutionRecord[]
  records?: CompletionRecord[]
  latest_sequence?: number
}
export type DomainHealth = Record<string, unknown>
const ops = {
  executions: {
    list: "execution.list",
    view: "execution.view",
    feed: "execution.feed",
  },
  processes: { list: "process.list", view: "process.view" },
  completions: {
    list: "completion.list",
    view: "completion.view",
    feed: "completion.feed",
  },
} as const
const MAX_ITEMS = 500

function checkBinding(
  binding: DomainBinding
): asserts binding is DomainBinding & {
  targetId: string
  generation: number
  runId: string
  workspaceId: string
} {
  if (
    !binding.connected ||
    !binding.targetId ||
    !binding.workspaceId ||
    !binding.runId ||
    !Number.isSafeInteger(binding.generation) ||
    (binding.generation ?? -1) < 0
  )
    throw new Error(
      "Select a registered workspace and a connected Go runtime session"
    )
}

async function invoke<T>(
  binding: DomainBinding,
  operation: string,
  input: unknown,
  confirmed = false
): Promise<T> {
  checkBinding(binding)
  return invokeDesktopRuntimeOperation<T>(
    operation,
    input,
    confirmed,
    binding.targetId,
    binding.generation,
    binding.runId
  )
}

function recordMatches(value: unknown, type: DomainType, workspaceId: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.id !== "string" || !record.id) return false
  if (type === "executions" || type === "completions")
    return (
      record.workspace_id === workspaceId && typeof record.status === "string"
    )
  return (
    typeof record.running === "boolean" &&
    typeof record.command === "string" &&
    (record.workspace_id === undefined || record.workspace_id === workspaceId)
  )
}

export async function listDomain(
  binding: DomainBinding,
  type: DomainType,
  limit = 100
) {
  checkBinding(binding)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ITEMS)
    throw new Error("History limit must be between 1 and 500")
  const input = {
    workspace_id: binding.workspaceId,
    ...(type === "processes" ? {} : { limit }),
  }
  const result = await invoke<unknown>(binding, ops[type].list, input)
  if (
    !Array.isArray(result) ||
    result.length > MAX_ITEMS ||
    result.some((item) => !recordMatches(item, type, binding.workspaceId))
  )
    throw new Error("Go domain list is invalid or belongs to another workspace")
  return result as DomainRecord[]
}

export async function viewDomain(
  binding: DomainBinding,
  type: DomainType,
  id: string
) {
  checkBinding(binding)
  if (!id || id.length > 256) throw new Error("Select a valid record ID")
  const input =
    type === "executions"
      ? { workspace_id: binding.workspaceId, execution_id: id }
      : { workspace_id: binding.workspaceId, id }
  const result = await invoke<unknown>(binding, ops[type].view, input)
  const record =
    type === "executions" && result && typeof result === "object"
      ? (result as ExecutionDetail).execution
      : result
  if (
    !recordMatches(record, type, binding.workspaceId) ||
    (record as { id: string }).id !== id
  )
    throw new Error("Go detail no longer matches the selected record")
  return result
}

export async function inspectDomainFeed(
  binding: DomainBinding,
  type: "executions" | "completions",
  limit = 100
) {
  checkBinding(binding)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ITEMS)
    throw new Error("Feed limit must be between 1 and 500")
  const result = await invoke<unknown>(binding, ops[type].feed, {
    workspace_id: binding.workspaceId,
    ...(type === "completions" ? { limit } : {}),
  })
  if (
    !result ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    !Number.isSafeInteger((result as DomainFeed).latest_sequence)
  )
    throw new Error("Invalid Go feed snapshot")
  const feed = result as DomainFeed
  const rows = type === "completions" ? feed.records : feed.executions
  if (rows?.some((row) => !recordMatches(row, type, binding.workspaceId)))
    throw new Error("Feed contains records from a different workspace")
  return feed
}

export async function inspectCompletionHealth(binding: DomainBinding) {
  checkBinding(binding)
  const [doctor, current] = await Promise.allSettled([
    invoke<DomainHealth>(binding, "completion.doctor", {
      workspace_id: binding.workspaceId,
    }),
    invoke<CompletionRecord>(binding, "completion.current", {
      workspace_id: binding.workspaceId,
    }),
  ])
  if (doctor.status === "rejected") throw doctor.reason
  if (
    current.status === "rejected" &&
    !String(
      current.reason instanceof Error ? current.reason.message : current.reason
    )
      .toLowerCase()
      .includes("no current completion")
  )
    throw current.reason
  if (
    current.status === "fulfilled" &&
    !recordMatches(current.value, "completions", binding.workspaceId)
  )
    throw new Error("Current completion belongs to a different workspace")
  const recent =
    current.status === "fulfilled" &&
    recordMatches(current.value, "completions", binding.workspaceId)
      ? current.value
      : null
  return { doctor: doctor.value, current: recent }
}

export async function clearFinishedProcess(
  binding: DomainBinding,
  process: ProcessRecord
) {
  if (process.running) throw new Error("A running process cannot be cleared")
  if (!process.id || process.id.length > 256)
    throw new Error("Select a valid process ID")
  if (process.workspace_id && process.workspace_id !== binding.workspaceId)
    throw new Error("Process belongs to a different workspace")
  const current = (await viewDomain(
    binding,
    "processes",
    process.id
  )) as ProcessRecord
  if (
    current.running ||
    current.started_at !== process.started_at ||
    current.execution_id !== process.execution_id
  )
    throw new Error("Process state changed; refresh before clearing")
  const result = await invoke<{ deleted: boolean }>(
    binding,
    "process.clear",
    { workspace_id: binding.workspaceId, id: process.id },
    true
  )
  if (!result?.deleted) throw new Error("Go did not confirm process cleanup")
  return result
}
