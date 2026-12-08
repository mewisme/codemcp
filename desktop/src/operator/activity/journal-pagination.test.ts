import { act, renderHook, waitFor } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { mergeEvents, useActivityJournal } from "./journal"
import type { ActivityEvent } from "./model"

function event(sequence: number): ActivityEvent {
  return {
    version: 1,
    sequence,
    run_id: "run-1",
    time: "2026-10-25T00:00:00Z",
    level: "info",
    kind: "log",
    event: "runtime.event",
    message: `event-${sequence}`,
  }
}

describe("activity journal pagination", () => {
  it("retains more than 500 entries across on-demand history batches", () => {
    let events: ActivityEvent[] = []
    for (let page = 0; page < 7; page++) {
      events = mergeEvents(
        events,
        Array.from({ length: 100 }, (_, index) => event(page * 100 + index + 1))
      )
    }
    expect(events).toHaveLength(700)
    expect(events[0].sequence).toBe(1)
    expect(events[699].sequence).toBe(700)
  })

  it("deduplicates overlapping pages and live polling entries", () => {
    const older = Array.from({ length: 100 }, (_, index) => event(index + 1))
    const page = Array.from({ length: 100 }, (_, index) => event(index + 91))
    const polled = [event(201), event(200), event(199)]
    const events = mergeEvents(polled, mergeEvents(older, page))
    expect(events).toHaveLength(193)
    expect(new Set(events.map((item) => item.sequence)).size).toBe(193)
    expect(events[0].sequence).toBe(201)
  })

  it("ignores a stale initial history response after switching targets", async () => {
    let resolveOld: ((value: unknown) => void) | undefined
    const pendingOld = new Promise<unknown>((resolve) => {
      resolveOld = resolve
    })
    const query = (_input: unknown, target?: string) =>
      target === "old"
        ? pendingOld
        : Promise.resolve({ events: [event(22)], has_more: false })
    const readOperator = () => new Promise<never>(() => {})
    const props = (target: string) =>
      ({
        targetId: target,
        connection: {
          phase: "connected",
          control_connected: true,
          target_id: target,
          run_id: "run-1",
        },
        filters: { level: "", source: "", grep: "" },
        query,
        readOperator,
      }) as unknown as Parameters<typeof useActivityJournal>[0]
    const initialProps = props("old")
    const { result, rerender } = renderHook(useActivityJournal, {
      initialProps,
    })
    rerender(props("new"))
    await waitFor(() => expect(result.current.events.map((item) => item.sequence)).toEqual([22]))
    await act(async () => {
      resolveOld?.({ events: [event(11)], has_more: true, next_cursor: "old-cursor" })
    })
    expect(result.current.events.map((item) => item.sequence)).toEqual([22])
    expect(result.current.more).toBe(false)
  })

  it("deduplicates events lacking sequences across repeated requests", () => {
    const entry = { ...event(1), sequence: undefined }
    expect(mergeEvents([entry], [entry])).toHaveLength(1)
  })
})
