import { beforeEach, describe, expect, it, vi } from "vitest"

import { DesktopRuntimeClient } from "./runtime-client"
import { validateStatusSyncResponse, type StatusSyncResponse } from "./status-sync"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@tauri-apps/api/core", () => ({ invoke }))

const full: StatusSyncResponse = {
  schema_version: 1,
  run_id: "run_0123456789abcdef",
  revision: 8,
  cursor: "signed_cursor",
  mode: "full",
  changed: true,
  resync_required: false,
  targets: [],
  removed: [],
  errors: [],
}

describe("Desktop typed status sync bridge", () => {
  beforeEach(() => invoke.mockReset().mockResolvedValue(full))

  it("uses the sole native operation gateway with target, run and generation fencing", async () => {
    const client = new DesktopRuntimeClient().withBinding({
      targetId: "target_0123456789abcdef",
      generation: 7,
      runId: full.run_id,
    })
    await expect(client.syncStatus({ target: "service:tunnel" })).resolves.toEqual(full)
    expect(invoke).toHaveBeenCalledExactlyOnceWith("desktop_runtime_invoke", {
      operation: "runtime.status.sync",
      input: { target: "service:tunnel" },
      confirmed: false,
      expected_target_id: "target_0123456789abcdef",
      expected_generation: 7,
      expected_run_id: full.run_id,
    })
  })

  it("rejects unbound queries without invoking native transport", async () => {
    await expect(new DesktopRuntimeClient().syncStatus()).rejects.toThrow("not bound")
    expect(invoke).not.toHaveBeenCalled()
  })

  it("never accepts response data from a replaced run, wrong schema or malformed delta", async () => {
    const client = new DesktopRuntimeClient().withBinding({
      targetId: "target_0123456789abcdef",
      generation: 3,
      runId: full.run_id,
    })
    for (const response of [
      { ...full, run_id: "run_replaced" },
      { ...full, schema_version: 2 },
      { ...full, cursor: "" },
      { ...full, mode: "partial" },
      { ...full, targets: null },
    ]) {
      invoke.mockResolvedValueOnce(response)
      await expect(client.syncStatus({ since: "old_cursor" })).rejects.toThrow("stale or invalid")
    }
    expect(invoke).toHaveBeenCalledTimes(5)
  })

  it("allows explicit resync to replace the prior signed cursor without caching old targets", () => {
    expect(
      validateStatusSyncResponse(
        { ...full, mode: "full", resync_required: true, cursor: "new_cursor" },
        full.run_id
      ).resync_required
    ).toBe(true)
  })
})
