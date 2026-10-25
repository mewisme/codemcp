import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { ActivityEvent } from "./model"
import { mergeToolHistory, projectToolHistoryEvent, useStreamHistory } from "./stream-history"

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: mocks.invoke }))

beforeEach(() => mocks.invoke.mockReset())

function event(overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    version: 1,
    sequence: 1,
    run_id: "run_a",
    time: "2026-10-25T08:00:00Z",
    level: "info",
    kind: "success",
    event: "tool.call.completed",
    message: "Read requested files",
    tool: "read_files",
    fields: [{ key: "call_id", value: "call_1" }],
    ...overrides,
  }
}

describe("Tool Call journal history", () => {
  it("maps public lifecycle events to tool calls without carrying arbitrary fields", () => {
    const result = projectToolHistoryEvent(
      event({ fields: [{ key: "call_id", value: "call_1" }, { key: "password", value: "private" }] }),
      "runtime.tool_calls"
    )
    expect(result).toMatchObject({
      call_id: "call_1",
      status: "ok",
      phase: "finish",
      kind: "tool_call",
      run_id: "runtime.tool_calls",
    })
    expect(JSON.stringify(result)).not.toContain("private")
    expect(result?.fields).toBeUndefined()
  })

  it("maps start, fail and cancel states independently", () => {
    for (const [name, status, phase] of [
      ["tool.call.started", "running", "start"],
      ["tool.call.failed", "error", "finish"],
      ["tool.call.cancelled", "cancelled", "finish"],
    ]) {
      expect(projectToolHistoryEvent(event({ event: name }), "runtime.activity"))
        .toMatchObject({ status, phase })
    }
    expect(projectToolHistoryEvent(event({ event: "runtime.started" }), "runtime.activity")).toBeNull()
  })

  it("deduplicates cursor-overlap without a fixed count cap", () => {
    const previous = Array.from({ length: 700 }, (_, sequence) =>
      projectToolHistoryEvent(
        event({ sequence: sequence + 1, fields: [{ key: "call_id", value: `call_${sequence}` }] }),
        "runtime.tool_calls"
      )!
    )
    const extra = projectToolHistoryEvent(
      event({ fields: [{ key: "call_id", value: "call_701" }] }),
      "runtime.tool_calls"
    )!
    const result = mergeToolHistory(previous, [previous[699], extra])
    expect(result).toHaveLength(701)
    expect(result[700].call_id).toBe("call_701")
  })

  it("fetches older retained tool calls by scoped journal cursor", async () => {
    mocks.invoke
      .mockResolvedValueOnce({
        events: [event({ sequence: 2, fields: [{ key: "call_id", value: "call_2" }] })],
        next_cursor: "older-page",
        has_more: true,
      })
      .mockResolvedValueOnce({
        events: [event({ sequence: 1, fields: [{ key: "call_id", value: "call_1" }] })],
        has_more: false,
      })
    const { result } = renderHook(() => useStreamHistory("runtime.tool_calls", "ws_a", {
      targetId: "target_a", generation: 2, runId: "run_a", connected: true,
    }))
    await waitFor(() => expect(result.current.events).toHaveLength(1))
    expect(result.current.hasMore).toBe(true)
    await act(async () => result.current.loadMore())
    await waitFor(() => expect(result.current.events).toHaveLength(2))
    expect(result.current.hasMore).toBe(false)
    expect(mocks.invoke).toHaveBeenNthCalledWith(1, "logs.query", {
      limit: 100, event: "tool.call.*", workspace: "ws_a",
    }, false, "target_a", 2, "run_a")
    expect(mocks.invoke).toHaveBeenNthCalledWith(2, "logs.query", {
      limit: 100, event: "tool.call.*", workspace: "ws_a", cursor: "older-page",
    }, false, "target_a", 2, "run_a")
  })
})
