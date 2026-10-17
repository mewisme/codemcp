import { act, renderHook } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import type { RuntimeStatusSnapshot } from "@/runtime/status-store"

import {
  sameRuntimeStatusBinding,
  useRuntimeComponentObservation,
} from "./runtime-components-presentation"

const current: RuntimeStatusSnapshot = {
  phase: "ready",
  source: "go-status-sync",
  targetId: "wsl:Ubuntu",
  switchGeneration: 2,
  runId: "run-1",
  revision: 5,
  cursor: "signed",
  sequence: 5,
  error: "",
  targets: {},
}

describe("last observed Go component status", () => {
  it("keeps only a same-run observation for presentation through resync and transport errors", async () => {
    const { result, rerender } = renderHook(
      ({ status }: { status: RuntimeStatusSnapshot }) =>
        useRuntimeComponentObservation(status),
      { initialProps: { status: current } }
    )
    await act(async () => {})
    expect(result.current).toBe(current)

    const recovering: RuntimeStatusSnapshot = {
      ...current,
      phase: "loading",
      targets: {},
      cursor: "",
      revision: 0,
    }
    rerender({ status: recovering })
    expect(result.current).toBe(current)

    rerender({
      status: { ...recovering, phase: "stale", error: "transport_unavailable" },
    })
    expect(result.current).toBe(current)

    rerender({ status: { ...recovering, runId: "run-2" } })
    expect(result.current).toBeNull()
    rerender({ status: { ...recovering, targetId: "wsl:Other" } })
    expect(result.current).toBeNull()
    rerender({ status: { ...recovering, switchGeneration: 3 } })
    expect(result.current).toBeNull()
    expect(sameRuntimeStatusBinding(current, recovering)).toBe(true)
    expect(
      sameRuntimeStatusBinding(current, { ...recovering, runId: "new" })
    ).toBe(false)
  })

  it("never reports a last-known observation without a successful live owner snapshot", () => {
    const { result } = renderHook(() =>
      useRuntimeComponentObservation({
        ...current,
        phase: "unavailable",
        targets: {},
      })
    )
    expect(result.current).toBeNull()
  })
})
