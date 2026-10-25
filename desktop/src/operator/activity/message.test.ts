import { describe, expect, it } from "vitest"

import { activityMessage } from "./message"
import type { ActivityEvent } from "./model"

function event(overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    version: 1,
    time: "2026-10-25T08:00:00Z",
    level: "info",
    kind: "tool_call",
    event: "tool.call.completed",
    message: "",
    tool: "read_text_file",
    status: "ok",
    phase: "finish",
    ...overrides,
  }
}

describe("activityMessage", () => {
  it("uses semantic fallbacks instead of repeating transport status", () => {
    expect(activityMessage(event({ message: "read_text_file completed" }))).toBe("Read file")
    expect(activityMessage(event({ tool: "git_status", message: "Tool call completed" }))).toBe(
      "Checked Git working tree"
    )
    expect(activityMessage(event({ tool: "grep", phase: "start", status: "running", message: "Tool invocation started." }))).toBe(
      "Searching workspace content"
    )
    expect(activityMessage(event({ tool: "run_command", status: "error", message: "run_command failed" }))).toBe(
      "Command failed"
    )
    expect(activityMessage(event({ tool: "agent_wait", status: "cancelled" }))).toBe(
      "Agent wait cancelled"
    )
  })

  it("prefers authoritative non-generic summaries over fallback text", () => {
    expect(activityMessage(event({ message: "Read 4 workspace files" }))).toBe("Read 4 workspace files")
    expect(activityMessage(event({ tool: "run_command", message: "Command exited with code 2" }))).toBe(
      "Command exited with code 2"
    )
  })

  it("does not fabricate details when the event only carries status and tool name", () => {
    expect(activityMessage(event({ tool: "run_command" }))).toBe("Command finished")
    expect(activityMessage(event({ tool: "unknown_tool" }))).toBe("Tool invocation finished")
    expect(activityMessage(event({ tool: "apply_patch" }))).toBe("Applied file changes")
  })

  it("keeps actual runtime and non-tool messages intact", () => {
    expect(
      activityMessage(event({ kind: "success", event: "runtime.ready", message: "Runtime ready", tool: undefined }))
    ).toBe("Runtime ready")
    expect(
      activityMessage(event({ kind: "info", event: "system.health.checked", message: "", tool: undefined }))
    ).toBe("system health checked")
  })
})
