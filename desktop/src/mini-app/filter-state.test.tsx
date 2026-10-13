import { renderHook } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import type {
  ExecutionFeedEvent,
  ExecutionInfo,
  LogEvent,
} from "@/lib/api-types"

import { useMiniAppSelectors } from "./filter-state"
import type { MiniAppFeed, ToolRecord } from "./stream"

const logs = [
  { sequence: 1, workspace_id: "ws_a", level: "info", message: "ready" },
  { sequence: 2, workspace_id: "ws_b", level: "error", message: "failed" },
] as LogEvent[]
const commands = [
  {
    id: "exec_a",
    workspace_id: "ws_a",
    status: "success",
    command: "go test",
    started_at: "2026-10-10T01:00:00Z",
    cwd: "/work",
    tool: "run_command",
  },
  {
    id: "exec_b",
    workspace_id: "ws_b",
    status: "failed",
    command: "go build",
    started_at: "2026-10-10T02:00:00Z",
    cwd: "/work",
    tool: "run_command",
  },
] as ExecutionInfo[]
const commandEvents = [
  { execution_id: "exec_a", sequence: 5 },
  { execution_id: "exec_b", sequence: 6 },
] as ExecutionFeedEvent[]
const calls = [
  {
    call_id: "call_a",
    latest: {
      sequence: 7,
      workspace_id: "ws_a",
      status: "ok",
      tool: "git_status",
    },
  },
  {
    call_id: "call_b",
    latest: {
      sequence: 8,
      workspace_id: "ws_b",
      status: "failed",
      tool: "read_file",
    },
  },
].map((item) => ({ ...item, first: item.latest })) as ToolRecord[]
const clearCursor: Record<MiniAppFeed, number> = {
  runtime: 0,
  executions: 0,
  tools: 0,
}

describe("Mini App feed selectors", () => {
  it("applies pause and clear cursor boundaries before runtime search and scope", () => {
    const { result, rerender } = renderHook(
      ({
        paused,
        pauseCursor,
        clear,
      }: {
        paused: boolean
        pauseCursor: number
        clear: number
      }) =>
        useMiniAppSelectors({
          activeFeed: "runtime",
          runtimeEvents: logs,
          executions: commands,
          executionEvents: commandEvents,
          toolRecords: calls,
          paused,
          pauseCursor,
          clearCursor: { ...clearCursor, runtime: clear },
          filter: "success",
          scope: "ws_a",
          query: "ready",
        }),
      { initialProps: { paused: true, pauseCursor: 1, clear: 0 } }
    )
    expect(result.current.scopes).toEqual(["ws_a", "ws_b"])
    expect(
      result.current.filteredRuntime.map((event) => event.sequence)
    ).toEqual([1])
    rerender({ paused: true, pauseCursor: 1, clear: 1 })
    expect(result.current.filteredRuntime).toEqual([])
    rerender({ paused: false, pauseCursor: 0, clear: 0 })
    expect(
      result.current.filteredRuntime.map((event) => event.sequence)
    ).toEqual([1])
  })

  it("uses execution sequence and status, and filters tool results by workspace", () => {
    const { result, rerender } = renderHook(
      ({ feed }: { feed: MiniAppFeed }) =>
        useMiniAppSelectors({
          activeFeed: feed,
          runtimeEvents: logs,
          executions: commands,
          executionEvents: commandEvents,
          toolRecords: calls,
          paused: false,
          pauseCursor: 0,
          clearCursor,
          filter: "success",
          scope: "ws_a",
          query: feed === "executions" ? "go test" : "git_status",
        }),
      { initialProps: { feed: "executions" as MiniAppFeed } }
    )
    expect(result.current.filteredExecutions.map((item) => item.id)).toEqual([
      "exec_a",
    ])
    rerender({ feed: "tools" })
    expect(result.current.filteredTools.map((item) => item.call_id)).toEqual([
      "call_a",
    ])
  })
})
