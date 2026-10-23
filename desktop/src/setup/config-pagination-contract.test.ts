import { describe, expect, it, vi } from "vitest"

import { DesktopRuntimeClient } from "@/runtime/runtime-client"

import { createDesktopSetupClient } from "./client"

describe("Desktop Setup bounded Go configuration inventory", () => {
  it("loads a full catalog using bound, 8-item Go pages rather than a single oversized frame", async () => {
    const rows = Array.from({ length: 19 }, (_, i) => ({
      Spec: { Key: `setting-${i}`, Secret: i === 2 },
      Value: i === 2 ? "<redacted>" : String(i),
    }))
    const invoke = vi.fn(async (operation: string, input: unknown) => {
      expect(operation).toBe("config.list")
      const { Offset, Limit, IncludeCatalog } = input as {
        Offset: number
        Limit: number
        IncludeCatalog: boolean
      }
      expect(Limit).toBe(8)
      expect(IncludeCatalog).toBe(true)
      return rows.slice(Offset, Offset + Limit) as never
    })
    const client = createDesktopSetupClient(
      new DesktopRuntimeClient(invoke, {
        targetId: "target_setup",
        generation: 9,
        runId: "run_setup",
      })
    )
    await expect(client.settings()).resolves.toEqual(rows)
    expect(invoke).toHaveBeenCalledTimes(3)
    expect(
      invoke.mock.calls.map(([, input]) => (input as { Offset: number }).Offset)
    ).toEqual([0, 8, 16])
    for (const call of invoke.mock.calls) {
      expect(call.slice(2)).toEqual([false, "target_setup", 9, "run_setup"])
    }
  })

  it("fails closed on an unbound session and rejects malformed owner page sizes", async () => {
    const invoke = vi.fn(
      async () => Array.from({ length: 9 }, () => ({ Value: "x" })) as never
    )
    const unbound = createDesktopSetupClient(new DesktopRuntimeClient(invoke))
    await expect(unbound.settings()).rejects.toThrow("not bound")
    expect(invoke).not.toHaveBeenCalled()
    const bound = createDesktopSetupClient(
      new DesktopRuntimeClient(invoke, {
        targetId: "target_setup",
        generation: 9,
        runId: "run_setup",
      })
    )
    await expect(bound.settings()).rejects.toThrow("invalid page")
    expect(invoke).toHaveBeenCalledTimes(1)
  })
})
