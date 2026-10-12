import { describe, expect, it } from "vitest"

import {
  parseActivityHistory,
  shouldReconcileStream,
  streamRecoveryComplete,
  streamRecoveryNotice,
} from "./model"

describe("activity history boundary", () => {
  it("preserves recovery warnings until both history and stream snapshots are healthy", () => {
    const healthy = {
      latest_sequence: 30,
      gap_count: 1,
      synchronized: true,
      resync_required: false,
    }
    expect(streamRecoveryComplete(healthy, true)).toBe(true)
    expect(streamRecoveryComplete(healthy, false)).toBe(false)
    expect(
      streamRecoveryComplete({ ...healthy, synchronized: false }, true)
    ).toBe(false)
    expect(
      streamRecoveryComplete({ ...healthy, resync_required: true }, true)
    ).toBe(false)
  })
  it("reconciles after a same-sequence snapshot and retries failed history reads", () => {
    const snapshot = {
      latest_sequence: 42,
      gap_count: 1,
      synchronized: true,
      resync_required: false,
    }
    const previous = {
      sequence: 42,
      gapCount: 1,
      synchronized: false,
      historyPending: false,
    }
    expect(shouldReconcileStream(snapshot, previous)).toBe(true)
    expect(
      shouldReconcileStream(snapshot, { ...previous, synchronized: true })
    ).toBe(false)
    expect(
      shouldReconcileStream(snapshot, {
        ...previous,
        synchronized: true,
        historyPending: true,
      })
    ).toBe(true)
    expect(
      shouldReconcileStream(
        { ...snapshot, synchronized: false },
        { ...previous, synchronized: false }
      )
    ).toBe(false)
  })
  it("clears recovered gap warnings without reintroducing historical gap counts", () => {
    const recovered = {
      latest_sequence: 42,
      gap_count: 1,
      synchronized: true,
      resync_required: false,
    }
    const cursor = {
      sequence: 42,
      gapCount: 1,
      synchronized: true,
      historyPending: false,
    }
    expect(streamRecoveryNotice(recovered, cursor, true)).toBe("")
    expect(
      streamRecoveryNotice(
        { ...recovered, resync_required: true },
        cursor,
        true
      )
    ).toContain("overflow")
    expect(
      streamRecoveryNotice(
        recovered,
        { ...cursor, historyPending: true },
        false
      )
    ).toContain("history")
    expect(
      streamRecoveryNotice(
        { ...recovered, gap_count: 2, synchronized: false },
        cursor,
        false
      )
    ).toContain("gap")
    expect(
      streamRecoveryNotice(
        { ...recovered, gap_count: 0, synchronized: false },
        { ...cursor, gapCount: 0 },
        true
      )
    ).toBe("")
  })
  it("accepts canonical v1 events", () => {
    expect(
      parseActivityHistory({
        events: [
          {
            version: 1,
            time: "2026-01-01T00:00:00Z",
            level: "info",
            kind: "info",
            event: "tool.call",
            message: "called",
          },
        ],
      }).events
    ).toHaveLength(1)
  })
  it("rejects unsupported schema and unbounded batches", () => {
    expect(() => parseActivityHistory({ events: [{ version: 2 }] })).toThrow()
    expect(() =>
      parseActivityHistory({ events: Array(101).fill({}) })
    ).toThrow()
    expect(() =>
      parseActivityHistory({ events: [], next_cursor: "x".repeat(4097) })
    ).toThrow()
  })
})
