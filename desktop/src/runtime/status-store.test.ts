import { describe, expect, it, vi } from "vitest"

import type { DesktopRuntimeClient } from "./runtime-client"
import { RuntimeStatusStore } from "./status-store"
import type {
  StatusSyncQuery,
  StatusSyncResponse,
  StatusSyncTarget,
} from "./status-sync"

const runId = "run_0123456789abcdef"
const target = (
  id: string,
  revision = 1,
  phase = "ready"
): StatusSyncTarget => ({
  id,
  kind: "service",
  owner: "service.owner",
  phase,
  health: phase === "ready" ? "healthy" : "degraded",
  ready: phase === "ready",
  enabled: true,
  configured: true,
  generation: 1,
  revision,
  observed_at: "2026-10-16T00:00:00Z",
  stale: false,
})
const response = (
  cursor: string,
  revision: number,
  targets: StatusSyncTarget[],
  options: Partial<StatusSyncResponse> = {}
): StatusSyncResponse => ({
  schema_version: 1,
  run_id: runId,
  cursor,
  revision,
  mode: "full",
  changed: true,
  resync_required: false,
  targets,
  removed: [],
  errors: [],
  ...options,
})

function controlledClient() {
  const pending: Array<{
    query: StatusSyncQuery
    resolve: (reply: StatusSyncResponse) => void
    reject: (reason: Error) => void
  }> = []
  const syncStatus = vi.fn(
    (query: StatusSyncQuery = {}) =>
      new Promise<StatusSyncResponse>((resolve, reject) =>
        pending.push({ query, resolve, reject })
      )
  )
  return {
    client: { syncStatus } as unknown as DesktopRuntimeClient,
    pending,
    syncStatus,
  }
}

async function drain() {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

describe("RuntimeStatusStore", () => {
  it("requires exact target/generation/run identity even before subscribing", () => {
    const { client, syncStatus } = controlledClient()
    for (const binding of [
      { targetId: "", generation: 1, runId },
      { targetId: "target_one ", generation: 1, runId },
      { targetId: "target_one", generation: -1, runId },
      { targetId: "target_one", generation: NaN, runId },
      { targetId: "target_one", generation: 1, runId: " run_old" },
    ]) {
      expect(() => new RuntimeStatusStore(client, binding)).toThrow(
        "bound Desktop runtime"
      )
    }
    expect(syncStatus).not.toHaveBeenCalled()
    const store = new RuntimeStatusStore(client, {
      targetId: "target_new",
      generation: 12,
      runId,
    })
    expect(store.getSnapshot()).toMatchObject({
      targetId: "target_new",
      switchGeneration: 12,
      runId,
      phase: "idle",
    })
  })
  it("ref-counts multiple subscribers into one request and discards old replies on final unsubscribe", async () => {
    const { client, pending, syncStatus } = controlledClient()
    const store = new RuntimeStatusStore(client, {
      targetId: "target_one",
      generation: 7,
      runId,
    })
    const first = vi.fn()
    const second = vi.fn()
    const leaveFirst = store.subscribe(first)
    const leaveSecond = store.subscribe(second)
    expect(syncStatus).toHaveBeenCalledOnce()
    expect(store.getSnapshot().phase).toBe("loading")
    pending[0].resolve(response("cursor1", 1, [target("service:tunnel")]))
    await drain()
    expect(store.getSnapshot().phase).toBe("ready")
    expect(pending[1].query).toEqual({ since: "cursor1", wait_ms: 15000 })
    leaveFirst()
    expect(store.getSnapshot().phase).toBe("ready")
    leaveSecond()
    expect(store.getSnapshot().phase).toBe("idle")
    pending[1].resolve(response("cursor2", 2, [target("service:tunnel", 2)]))
    await drain()
    expect(store.getSnapshot().phase).toBe("idle")
    expect(syncStatus).toHaveBeenCalledTimes(2)
  })

  it("assembles full pages atomically before publishing a revision, then merges delta/removals", async () => {
    const { client, pending } = controlledClient()
    const store = new RuntimeStatusStore(client, {
      targetId: "target_one",
      generation: 7,
      runId,
    })
    const leave = store.subscribe(() => {})
    pending[0].resolve(
      response("cursor1", 7, [target("service:telegram")], {
        next_page: "service:telegram",
      })
    )
    await drain()
    expect(store.getSnapshot().phase).toBe("loading")
    expect(pending[1].query).toEqual({
      page_after: "service:telegram",
      page_cursor: "cursor1",
    })
    pending[1].resolve(response("cursor1", 7, [target("service:tunnel")]))
    await drain()
    expect(Object.keys(store.getSnapshot().targets)).toEqual([
      "service:telegram",
      "service:tunnel",
    ])
    expect(pending[2].query).toEqual({ since: "cursor1", wait_ms: 15000 })
    pending[2].resolve(
      response("cursor2", 8, [target("service:tunnel", 8, "running")], {
        mode: "delta",
        removed: ["service:telegram"],
      })
    )
    await drain()
    expect(Object.keys(store.getSnapshot().targets)).toEqual(["service:tunnel"])
    expect(store.getSnapshot().targets["service:tunnel"].ready).toBe(false)
    expect(store.getSnapshot().revision).toBe(8)
    leave()
  })

  it("drops stale snapshots on explicit resync and replaces them only after a new full read", async () => {
    const { client, pending } = controlledClient()
    const store = new RuntimeStatusStore(client, {
      targetId: "target_one",
      generation: 7,
      runId,
    })
    const leave = store.subscribe(() => {})
    pending[0].resolve(response("cursor1", 3, [target("service:old")]))
    await drain()
    expect(store.getSnapshot().targets["service:old"]).toBeDefined()
    pending[1].resolve(
      response("cursor2", 4, [], { mode: "full", resync_required: true })
    )
    await drain()
    expect(store.getSnapshot().phase).toBe("loading")
    expect(store.getSnapshot().targets).toEqual({})
    expect(pending[2].query).toEqual({})
    pending[2].resolve(response("cursor3", 5, [target("service:new", 5)]))
    await drain()
    expect(store.getSnapshot().targets["service:old"]).toBeUndefined()
    expect(store.getSnapshot().targets["service:new"]).toBeDefined()
    leave()
  })

  it("fails closed on page conflicts, transport loss and late previous-session results", async () => {
    const { client, pending } = controlledClient()
    const store = new RuntimeStatusStore(client, {
      targetId: "target_one",
      generation: 7,
      runId,
    })
    const leave = store.subscribe(() => {})
    pending[0].resolve(
      response("cursor1", 2, [target("service:one")], {
        next_page: "service:one",
      })
    )
    await drain()
    pending[1].reject(new Error("page_snapshot_changed"))
    await drain()
    expect(store.getSnapshot().phase).toBe("stale")
    expect(store.getSnapshot().targets).toEqual({})
    leave()
    const reconnect = store.subscribe(() => {})
    expect(pending[2].query).toEqual({})
    pending[2].resolve(response("cursor2", 3, [target("service:two", 3)]))
    await drain()
    expect(store.getSnapshot().targets["service:one"]).toBeUndefined()
    expect(store.getSnapshot().targets["service:two"]).toBeDefined()
    reconnect()
  })

  it("rejects a regressed status revision instead of presenting old health as current", async () => {
    const { client, pending } = controlledClient()
    const store = new RuntimeStatusStore(client, {
      targetId: "target_one",
      generation: 7,
      runId,
    })
    const leave = store.subscribe(() => {})
    pending[0].resolve(response("cursor10", 10, [target("service:one", 10)]))
    await drain()
    pending[1].resolve(response("cursor9", 9, [], { mode: "delta" }))
    await drain()
    expect(store.getSnapshot().phase).toBe("stale")
    expect(Object.keys(store.getSnapshot().targets)).toHaveLength(0)
    leave()
  })
})
