import type { ActivityEvent } from "./model"
import { activityStatus } from "./records"

type ToolAction = {
  start: string
  ok: string
  error: string
  cancelled: string
}

const actions: Record<string, ToolAction> = {
  read_text_file: {
    start: "Reading file",
    ok: "Read file",
    error: "Could not read file",
    cancelled: "File read cancelled",
  },
  read_files: {
    start: "Reading files",
    ok: "Read requested files",
    error: "Could not read requested files",
    cancelled: "File reads cancelled",
  },
  grep: {
    start: "Searching workspace content",
    ok: "Searched workspace content",
    error: "Workspace search failed",
    cancelled: "Workspace search cancelled",
  },
  git_status: {
    start: "Checking Git working tree",
    ok: "Checked Git working tree",
    error: "Could not check Git working tree",
    cancelled: "Git status check cancelled",
  },
  apply_patch: {
    start: "Applying file changes",
    ok: "Applied file changes",
    error: "Could not apply file changes",
    cancelled: "File changes cancelled",
  },
  run_command: {
    start: "Running command",
    ok: "Command finished",
    error: "Command failed",
    cancelled: "Command cancelled",
  },
  agent_wait: {
    start: "Waiting for agent update",
    ok: "Received agent update",
    error: "Could not wait for agent update",
    cancelled: "Agent wait cancelled",
  },
  agent_reasoning: {
    start: "Recording agent reasoning",
    ok: "Recorded agent reasoning",
    error: "Could not record agent reasoning",
    cancelled: "Agent reasoning request cancelled",
  },
  agent_complete: {
    start: "Recording agent completion",
    ok: "Recorded agent completion",
    error: "Could not record agent completion",
    cancelled: "Agent completion request cancelled",
  },
  workspace_list: {
    start: "Listing registered workspaces",
    ok: "Listed registered workspaces",
    error: "Could not list workspaces",
    cancelled: "Workspace listing cancelled",
  },
  project_context: {
    start: "Loading project context",
    ok: "Loaded project context",
    error: "Could not load project context",
    cancelled: "Project context request cancelled",
  },
}

const genericMessages = new Set([
  "tool call started",
  "tool call completed",
  "tool call failed",
  "tool call cancelled",
  "tool invocation started",
  "tool returned successfully",
  "tool-call lifecycle event",
  "live runtime event",
])

function isGenericMessage(message: string, tool?: string) {
  const normalized = message.trim().replace(/[.!]+$/, "").toLowerCase()
  if (!normalized || genericMessages.has(normalized)) return true
  if (!tool) return false
  const name = tool.toLowerCase()
  return [
    "started",
    "completed",
    "failed",
    "cancelled",
    "finished",
  ].some((suffix) => normalized === `${name} ${suffix}`)
}

export function activityMessage(event: ActivityEvent): string {
  const message = event.message?.trim() ?? ""
  if (!isGenericMessage(message, event.tool)) return message

  const isToolCall =
    event.kind === "tool_call" ||
    event.event.startsWith("tool.call.") ||
    event.event.startsWith("tool_call.")
  if (isToolCall) {
    const status = activityStatus(event)
    const action = event.tool ? actions[event.tool] : undefined
    const phase =
      status === "running" || event.phase === "start"
        ? "start"
        : status === "cancelled"
          ? "cancelled"
          : status === "error" || status === "failed"
            ? "error"
            : "ok"
    if (action) return action[phase]
    if (phase === "start") return "Tool invocation in progress"
    if (phase === "cancelled") return "Tool invocation cancelled"
    if (phase === "error") return "Tool invocation failed"
    return "Tool invocation finished"
  }

  return message || event.event.replace(/[._]/g, " ") || "Runtime event"
}
