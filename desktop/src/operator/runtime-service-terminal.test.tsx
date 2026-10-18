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
import { restartOperationReceipt, restartTerminalOutcome } from "./runtime-components-model"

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
  targets: { [component.id]: component },
}
const binding = {
  targetId: snapshot.targetId,
  componentId: component.id,
  runId: snapshot.runId,
  switchGeneration: snapshot.switchGeneration,
  revision: component.revision,
  componentGeneration: component.generation,
  operationId: operationID,
  runGeneration: snapshot.switchGeneration,
}
const receipt = {
  id: operationID,
  run_id: snapshot.runId,
  target: component.id,
  action: "restart",
  target_generation: component.generation,
  run_generation: snapshot.switchGeneration,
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

  it("rejects legacy ACK, spoofed run, stale generation and false terminal observations", () => {
    expect(restartOperationReceipt({ ok: true, name: "synthetic", pid: 101 }, {
      runId: snapshot.runId,
      runGeneration: snapshot.switchGeneration,
      targetId: component.id,
      targetGeneration: component.generation,
    })).toBeNull()
    expect(() => restartOperationReceipt({ ...receipt, run_id: "run_replaced" }, {
      runId: snapshot.runId,
      runGeneration: snapshot.switchGeneration,
      targetId: component.id,
      targetGeneration: component.generation,
    })).toThrow()
    expect(() => restartOperationReceipt({ ...receipt, target_generation: 3 }, {
      runId: snapshot.runId,
      runGeneration: snapshot.switchGeneration,
      targetId: component.id,
      targetGeneration: component.generation,
    })).toThrow()

    const terminal = { ...component, revision: 11, generation: 5, operation_id: operationID, operation_step: "ready" }
    expect(restartTerminalOutcome({ ...snapshot, revision: 11, targets: { [component.id]: terminal } }, binding)).toBe("ready")
    for (const changed of [
      { ...snapshot, runId: "run_replaced", revision: 11, targets: { [component.id]: terminal } },
      { ...snapshot, switchGeneration: 4, revision: 11, targets: { [component.id]: terminal } },
      { ...snapshot, revision: 11, targets: { [component.id]: { ...terminal, operation_id: "op_bbbbbbbbbbbbbbbbbbbbbbbb" } } },
      { ...snapshot, revision: 11, targets: { [component.id]: { ...terminal, generation: 3 } } },
      { ...snapshot, revision: 11, targets: { [component.id]: { ...terminal, revision: 10 } } },
      { ...snapshot, revision: 11, targets: { [component.id]: { ...terminal, stale: true } } },
    ]) {
      expect(restartTerminalOutcome(changed, binding)).toBeNull()
    }
  })

  it("renders a typed component inspector without treating the Go operator ACK as terminal success", async () => {
    const user = userEvent.setup()
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce({
        schema_version: 1,
        run_id: snapshot.runId,
        revision: 10,
        cursor: "signed",
        mode: "full",
        changed: true,
        resync_required: false,
        targets: [component],
        removed: [],
        errors: [],
      })
      .mockResolvedValueOnce({ ok: true, name: "synthetic", pid: 101 })
    const view = mount()
    await user.click(screen.getByRole("button", { name: "Inspect synthetic" }))
    await user.click(screen.getByRole("button", { name: "Restart" }))
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Confirm service restart" }))
    expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
      "runtime.service.restart", { Name: "synthetic" }, true,
      snapshot.targetId, snapshot.switchGeneration, snapshot.runId
    )
    expect(screen.getByText(/Terminal outcome unverified/)).toBeInTheDocument()
    view.update({
      ...snapshot,
      revision: 11,
      targets: { [component.id]: { ...component, revision: 11, generation: 5, operation_id: operationID, operation_step: "ready" } },
    })
    expect(screen.queryByText("Verified terminal ready for this Go operation")).not.toBeInTheDocument()
    expect(screen.getByText(/Terminal outcome unverified/)).toBeInTheDocument()
  })

  it("does not promote an ACK after the explicit verification timeout", async () => {
    const user = userEvent.setup()
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce({
        schema_version: 1, run_id: snapshot.runId, revision: 10,
        cursor: "signed", mode: "full", changed: true, resync_required: false,
        targets: [component], removed: [], errors: [],
      })
      .mockResolvedValueOnce(receipt)
    const view = mount()
    await user.click(screen.getByRole("button", { name: "Inspect synthetic" }))
    await user.click(screen.getByRole("button", { name: "Restart" }))
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Confirm service restart" }))
    expect(screen.getByText(/waiting for the matching Go operation terminal result/)).toBeInTheDocument()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
    view.update({ ...snapshot, revision: 11, targets: { [component.id]: { ...component, revision: 11, operation_id: "op_bbbbbbbbbbbbbbbbbbbbbbbb", operation_step: "ready" } } })
    expect(screen.queryByText("Verified terminal ready for this Go operation")).not.toBeInTheDocument()
  })
})
