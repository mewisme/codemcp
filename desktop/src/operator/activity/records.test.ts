import { describe, expect, it } from "vitest"

import type { ActivityEvent } from "./model"
import { activityRecords, activityStatus } from "./records"

function event(
  sequence: number,
  call_id: string | undefined,
  status: string,
  tool = "project_context"
): ActivityEvent {
  return {
    version: 1,
    run_id: "runtime.tool_calls",
    sequence,
    call_id,
    time: new Date(Date.UTC(2026, 9, 9, 2, 0, sequence)).toISOString(),
    kind: "tool_call",
    event: status === "running" ? "tool.started" : "tool.completed",
    phase: status === "running" ? "start" : "finish",
    status,
    level: "info",
    message: status === "running" ? "Starting tool" : "Tool finished",
    tool,
  }
}

describe("TUI-compatible Activity record aggregation", () => {
  it("groups running and terminal events by call_id, keeps timeline, and sorts newest first", () => {
    const records = activityRecords(
      [
        event(1, "call_1", "running"),
        event(2, "call_2", "running"),
        event(3, "call_1", "ok"),
        event(4, "call_2", "error"),
      ],
      true
    )
    expect(records).toHaveLength(2)
    expect(records.map(({ key }) => key)).toEqual([
      "call:runtime.tool_calls:call_2",
      "call:runtime.tool_calls:call_1",
    ])
    expect(records[0].steps.map(activityStatus)).toEqual(["running", "error"])
    expect(records[1].steps.map(activityStatus)).toEqual(["running", "ok"])
    expect(records[1].first.sequence).toBe(1)
    expect(records[1].latest.sequence).toBe(3)
  })

  it("does not merge concurrent calls solely because tool names or statuses match", () => {
    const events = [
      event(1, "first", "running", "run_command"),
      event(2, "second", "running", "run_command"),
      event(3, "first", "ok", "run_command"),
      event(4, "second", "ok", "run_command"),
    ]
    expect(activityRecords(events, true)).toHaveLength(2)
    expect(activityRecords(events, false)).toHaveLength(4)
  })

  it("keeps events without call_id separate and preserves duplicate unsequenced payloads", () => {
    const single = { ...event(1, undefined, "running"), sequence: undefined }
    const records = activityRecords([single, { ...single }], true)
    expect(records).toHaveLength(2)
    expect(new Set(records.map(({ key }) => key)).size).toBe(2)
  })

  it("stably updates the same call when a terminal event arrives later", () => {
    const ongoing = activityRecords([event(1, "id_a", "running")], true)[0]
    const finished = activityRecords(
      [event(3, "id_a", "ok"), event(1, "id_a", "running")],
      true
    )[0]
    expect(ongoing.key).toBe(finished.key)
    expect(activityStatus(ongoing.latest)).toBe("running")
    expect(activityStatus(finished.latest)).toBe("ok")
    expect(finished.steps.map((step) => step.sequence)).toEqual([1, 3])
  })

  it("also collapses execution and completion lifecycle updates by their own IDs", () => {
    const events: ActivityEvent[] = [
      {
        ...event(1, undefined, "running"),
        run_id: "runtime.executions",
        execution_id: "exec_1",
      },
      {
        ...event(2, undefined, "running"),
        run_id: "runtime.completions",
        completion_id: "completion-event:1",
      },
      {
        ...event(3, undefined, "ok"),
        run_id: "runtime.executions",
        execution_id: "exec_1",
      },
      {
        ...event(4, undefined, "ok"),
        run_id: "runtime.completions",
        completion_id: "completion-event:1",
      },
    ]
    const records = activityRecords(events, true)
    expect(records).toHaveLength(2)
    expect(records.map((record) => record.key)).toEqual([
      "completion:runtime.completions:completion-event:1",
      "execution:runtime.executions:exec_1",
    ])
    expect(records.map((record) => record.steps.length)).toEqual([2, 2])
    expect(records.map((record) => activityStatus(record.latest))).toEqual([
      "ok",
      "ok",
    ])
  })

  it("infers runtime statuses when the producer only provides event or phase", () => {
    expect(
      activityStatus({ ...event(1, "a", "running"), status: undefined })
    ).toBe("running")
    expect(activityStatus({ ...event(2, "a", "ok"), status: undefined })).toBe(
      "ok"
    )
    expect(
      activityStatus({
        ...event(2, "a", "error"),
        status: undefined,
        event: "tool.failed",
      })
    ).toBe("error")
  })
})
