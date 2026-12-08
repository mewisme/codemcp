import { act, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { RuntimeClientContext } from "@/lib/runtime-client-context"
import { invokeDesktopRuntimeOperation } from "@/native/operator"
import { DesktopRuntimeClient } from "@/runtime/runtime-client"
import type { RuntimeStatusSnapshot, RuntimeStatusStore } from "@/runtime/status-store"
import { RuntimeStatusContext } from "@/runtime/status-store-context"
import type { StatusSyncTarget } from "@/runtime/status-sync"

import { RuntimeComponentsExplorer } from "./runtime-components"
import { componentRestartAllowed, restartOperationReceipt, restartTerminalOutcome } from "./runtime-components-model"

vi.mock("@/native/operator", () => ({
  invokeDesktopRuntimeOperation: vi.fn(),
}))

const operationID = "op_aaaaaaaaaaaaaaaaaaaaaaaa"
const component: StatusSyncTarget = {
  id: "service:synthetic",
  kind: "service",
  owner: "synthetic.owner",
  phase: "ready",
  health: "healthy",
  ready: true,
  stale: false,
  configured: true,
  enabled: true,
  revision: 10,
  generation: 4,
  observed_at: "2026-10-18T00:00:00Z",
  actions: [{ action: "restart", supported: true, allowed: true }],
}
const runtime: StatusSyncTarget = {
  id: "runtime",
  kind: "runtime",
  owner: "app.App",
  phase: "ready",
  health: "healthy",
  ready: true,
  stale: false,
  configured: null,
  enabled: null,
  revision: 9,
  // Go run generation; intentionally different from the native switch (3).
  generation: 6,
  observed_at: "2026-10-18T00:00:00Z",
}
const snapshot: RuntimeStatusSnapshot = {
  source: "go-status-sync",
  phase: "ready",
  targetId: "target_synthetic",
  switchGeneration: 3,
  runId: "run_synthetic",
  revision: 10,
  cursor: "signed",
  sequence: 1,
  error: "",
  targets: { runtime, [component.id]: component },
}
const syncReply = {
  schema_version: 1,
  run_id: snapshot.runId,
  revision: 10,
  cursor: "signed",
  mode: "full",
  changed: true,
  resync_required: false,
  targets: [runtime, component],
  removed: [],
  errors: [],
}
const binding = {
  targetId: snapshot.targetId,
  componentId: component.id,
  runId: snapshot.runId,
  switchGeneration: snapshot.switchGeneration,
  revision: component.revision,
  componentGeneration: component.generation,
  operationId: operationID,
  runGeneration: runtime.generation,
}
const receipt = {
  id: operationID,
  run_id: snapshot.runId,
  target: component.id,
  action: "restart",
  target_generation: component.generation,
  run_generation: runtime.generation,
  step: "verifying",
}

function mount() {
  let current = snapshot
  const listeners = new Set<() => void>()
  const store = {
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => current,
  } as unknown as RuntimeStatusStore
  const client = new DesktopRuntimeClient().withBinding({
    targetId: snapshot.targetId,
    generation: snapshot.switchGeneration,
    runId: snapshot.runId,
  })
  const view = render(
    <RuntimeClientContext.Provider value={client}>
      <RuntimeStatusContext.Provider value={store}>
        <RuntimeComponentsExplorer />
      </RuntimeStatusContext.Provider>
    </RuntimeClientContext.Provider>
  )
  const update = (value: RuntimeStatusSnapshot) => act(() => {
    current = value
    listeners.forEach((listener) => listener())
  })
  return { ...view, update }
}

describe("runtime service terminal receipt binding", () => {
  beforeEach(() => vi.mocked(invokeDesktopRuntimeOperation).mockReset())

  it("rejects PID ACK, spoofed run, stale generations and false terminal observations", () => {
    const expected = {
      runId: snapshot.runId,
      runGeneration: runtime.generation,
      targetId: component.id,
      targetGeneration: component.generation,
    }
    expect(() => restartOperationReceipt({ ok: true, name: "synthetic", pid: 101 }, expected)).toThrow()
    expect(() => restartOperationReceipt(null, expected)).toThrow()
    expect(restartOperationReceipt(receipt, expected)).toEqual({ id: operationID, runGeneration: runtime.generation, step: "verifying" })
    expect(() => restartOperationReceipt({ ...receipt, run_id: "run_replaced" }, expected)).toThrow()
    expect(() => restartOperationReceipt({ ...receipt, target_generation: 3 }, expected)).toThrow()
    // The native switch generation is not the Go run generation.
    expect(() => restartOperationReceipt({ ...receipt, run_generation: snapshot.switchGeneration }, expected)).toThrow()
    expect(() => restartOperationReceipt({ ...receipt, action: "reconnect" }, expected)).toThrow()
    expect(() => restartOperationReceipt({ ...receipt, step: "finished" }, expected)).toThrow()

    const terminal = { ...component, revision: 11, generation: 5, operation_id: operationID, operation_step: "ready" }
    const targets = { ...snapshot.targets, [component.id]: terminal }
    expect(restartTerminalOutcome({ ...snapshot, revision: 11, targets }, binding)).toBe("ready")
    for (const changed of [
      { ...snapshot, runId: "run_replaced", revision: 11, targets },
      { ...snapshot, switchGeneration: 4, revision: 11, targets },
      { ...snapshot, revision: 11, targets: { ...targets, runtime: { ...runtime, generation: 7 } } },
      { ...snapshot, revision: 11, targets: { ...targets, runtime: { ...runtime, generation: snapshot.switchGeneration } } },
      { ...snapshot, revision: 11, targets: { ...targets, [component.id]: { ...terminal, operation_id: "op_bbbbbbbbbbbbbbbbbbbbbbbb" } } },
      { ...snapshot, revision: 11, targets: { ...targets, [component.id]: { ...terminal, generation: 3 } } },
      { ...snapshot, revision: 11, targets: { ...targets, [component.id]: { ...terminal, revision: 10 } } },
      { ...snapshot, revision: 11, targets: { ...targets, [component.id]: { ...terminal, stale: true } } },
      { ...snapshot, revision: 11, targets: { ...targets, [component.id]: { ...terminal, health: "degraded", ready: false } } },
    ]) {
      expect(restartTerminalOutcome(changed, binding)).toBeNull()
    }
  })

  it("renders a typed component inspector without treating a PID-only Go ACK as a receipt", async () => {
    const user = userEvent.setup()
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce(syncReply)
      .mockResolvedValueOnce({ ok: true, name: "synthetic", pid: 101 })
    const view = mount()
    await user.click(await screen.findByRole("row", { name: /synthetic/ }))
    await user.click(screen.getByRole("button", { name: "Restart" }))
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Confirm service restart" }))
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(1, "runtime.status.sync", { targets: ["runtime", component.id] }, false, snapshot.targetId, snapshot.switchGeneration, snapshot.runId)
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      2,
      "runtime.service.restart",
      {
        target: component.id,
        action: "restart",
        // Go run generation (runtime target), not the native switch (3).
        expected_run_generation: runtime.generation,
        expected_target_generation: component.generation,
        idempotency_key: expect.stringMatching(/^restart_[a-f0-9]{24}$/),
        confirm_disruption: true,
      },
      true,
      snapshot.targetId, snapshot.switchGeneration, snapshot.runId
    )
    expect(await screen.findByText(/Terminal outcome unverified/)).toBeInTheDocument()
    view.update({
      ...snapshot,
      revision: 11,
      targets: { ...snapshot.targets, [component.id]: { ...component, revision: 11, generation: 5, operation_id: operationID, operation_step: "ready" } },
    })
    expect(screen.queryByText("Verified terminal ready for this Go operation")).not.toBeInTheDocument()
    expect(screen.getByText(/Terminal outcome unverified/)).toBeInTheDocument()
  })

  it("does not promote a receipt after the explicit verification timeout", async () => {
    const user = userEvent.setup()
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce(syncReply)
      .mockResolvedValueOnce(receipt)
    const view = mount()
    await user.click(await screen.findByRole("row", { name: /synthetic/ }))
    await user.click(screen.getByRole("button", { name: "Restart" }))
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Confirm service restart" }))
    expect(screen.getByText(/waiting for the matching Go operation terminal result/)).toBeInTheDocument()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
    view.update({ ...snapshot, revision: 11, targets: { ...snapshot.targets, [component.id]: { ...component, revision: 11, operation_id: "op_bbbbbbbbbbbbbbbbbbbbbbbb", operation_step: "ready" } } })
    expect(screen.queryByText("Verified terminal ready for this Go operation")).not.toBeInTheDocument()
  })

  it("verifies only the same operation reaching ready on the Go run, never an unrelated newer revision", async () => {
    const user = userEvent.setup()
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce(syncReply)
      .mockResolvedValueOnce(receipt)
    const view = mount()
    await user.click(await screen.findByRole("row", { name: /synthetic/ }))
    await user.click(screen.getByRole("button", { name: "Restart" }))
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Confirm service restart" }))
    view.update({ ...snapshot, revision: 11, targets: { ...snapshot.targets, [component.id]: { ...component, revision: 11, generation: 5 } } })
    expect(screen.queryByText("Verified terminal ready for this Go operation")).not.toBeInTheDocument()
    view.update({
      ...snapshot,
      revision: 12,
      targets: { ...snapshot.targets, [component.id]: { ...component, revision: 12, generation: 5, operation_id: operationID, operation_step: "ready" } },
    })
    expect(await screen.findByText("Verified terminal ready for this Go operation")).toBeInTheDocument()
  })

  it("accepts enabled upstream components and disables restart without a valid Go run generation", async () => {
    const upstream: StatusSyncTarget = { ...component, id: "upstream:alpha", kind: "upstream" }
    expect(componentRestartAllowed({ ...snapshot, targets: { ...snapshot.targets, [upstream.id]: upstream } }, upstream)).toBe(true)
    expect(componentRestartAllowed({ ...snapshot, targets: { ...snapshot.targets, [upstream.id]: { ...upstream, enabled: false } } }, { ...upstream, enabled: false })).toBe(false)
    expect(componentRestartAllowed({ ...snapshot, targets: { ...snapshot.targets, [upstream.id]: { ...upstream, kind: "integration" } } }, { ...upstream, kind: "integration" })).toBe(false)
    const { runtime: _removed, ...withoutRuntime } = snapshot.targets
    void _removed
    expect(componentRestartAllowed({ ...snapshot, targets: withoutRuntime }, component)).toBe(false)
    expect(componentRestartAllowed({ ...snapshot, targets: { ...withoutRuntime, runtime: { ...runtime, generation: 0 } } }, component)).toBe(false)
    expect(componentRestartAllowed({ ...snapshot, targets: { ...withoutRuntime, runtime: { ...runtime, stale: true } } }, component)).toBe(false)
  })
})
