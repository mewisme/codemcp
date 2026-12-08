import { act, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { RuntimeClientContext } from "@/lib/runtime-client-context"
import { invokeDesktopRuntimeOperation } from "@/native/operator"
import { DesktopRuntimeClient } from "@/runtime/runtime-client"
import type {
  RuntimeStatusSnapshot,
  RuntimeStatusStore,
} from "@/runtime/status-store"
import { RuntimeStatusContext } from "@/runtime/status-store-context"
import type { StatusSyncTarget } from "@/runtime/status-sync"

import { RuntimeComponentsExplorer } from "./runtime-components"

vi.mock("@/native/operator", () => ({
  invokeDesktopRuntimeOperation: vi.fn(),
}))

const baseTarget: StatusSyncTarget = {
  id: "service:telegram",
  kind: "service",
  owner: "telegram.Runtime",
  phase: "ready",
  health: "healthy",
  ready: true,
  stale: false,
  configured: true,
  enabled: true,
  generation: 5,
  revision: 10,
  observed_at: "2026-10-16T00:00:00Z",
  actions: [{ action: "restart", supported: true, allowed: false }],
}

const initial: RuntimeStatusSnapshot = {
  source: "go-status-sync",
  phase: "ready",
  targetId: "target_good",
  switchGeneration: 7,
  runId: "run_good",
  revision: 10,
  cursor: "signed",
  sequence: 1,
  error: "",
  targets: { "service:telegram": baseTarget },
}

const runtimeTarget: StatusSyncTarget = {
  id: "runtime",
  kind: "runtime",
  owner: "app.App",
  phase: "ready",
  health: "healthy",
  ready: true,
  stale: false,
  configured: null,
  enabled: null,
  // Go run generation; intentionally different from the native switch (7).
  generation: 11,
  revision: 9,
  observed_at: "2026-10-16T00:00:00Z",
}

function mount(snapshot: RuntimeStatusSnapshot = initial, compact = false) {
  let current = snapshot
  const listeners = new Set<() => void>()
  const store = {
    subscribe: (callback: () => void) => {
      listeners.add(callback)
      return () => {
        listeners.delete(callback)
      }
    },
    getSnapshot: () => current,
  } as RuntimeStatusStore
  const client = new DesktopRuntimeClient().withBinding({
    targetId: initial.targetId,
    generation: initial.switchGeneration,
    runId: initial.runId,
  })
  const view = render(
    <RuntimeClientContext.Provider value={client}>
      <RuntimeStatusContext.Provider value={store}>
        <RuntimeComponentsExplorer compact={compact} />
      </RuntimeStatusContext.Provider>
    </RuntimeClientContext.Provider>
  )
  const update = (next: RuntimeStatusSnapshot) =>
    act(() => {
      current = next
      for (const notify of listeners) notify()
    })
  return { ...view, update }
}

describe("RuntimeComponentsExplorer authorization and lifecycle", () => {
  beforeEach(() => vi.mocked(invokeDesktopRuntimeOperation).mockReset())

  it("bounds a large Go component inventory inside the list pane and exposes more rows on demand", async () => {
    const user = userEvent.setup()
    const targets: Record<string, StatusSyncTarget> = {}
    for (let i = 0; i < 135; i++) {
      const id = `service:component-${String(i).padStart(3, "0")}`
      targets[id] = {
        ...baseTarget,
        id,
        ready: i % 3 === 0,
        health: i % 3 === 0 ? "healthy" : "unknown",
        phase: i % 3 === 0 ? "ready" : "running",
      }
    }
    mount({ ...initial, targets })
    expect(
      screen.getByText(/135 components · 45 verified ready/)
    ).toBeInTheDocument()
    const list = document.querySelector("[data-component-list-scroll]")
    expect(list).toHaveClass("h-full", "min-h-0", "flex-1")
    expect(
      list?.querySelector("[data-operator-data-table] [data-operator-table-scroll]")
    ).toBeInTheDocument()
    expect(
      screen.getAllByRole("row").filter((row) => row.hasAttribute("data-operator-row-id"))
    ).toHaveLength(100)
    await user.click(
      screen.getByRole("button", { name: /Show more components/ })
    )
    expect(
      screen.getAllByRole("row").filter((row) => row.hasAttribute("data-operator-row-id"))
    ).toHaveLength(135)
  })

  it("uses an inline detail within one list ScrollArea in compact mode", async () => {
    const user = userEvent.setup()
    mount(initial, true)
    await user.click(screen.getByRole("row", { name: /telegram/ }))
    expect(
      document.querySelector(
        "[data-component-list-scroll] [data-component-detail]"
      )
    ).toBeInTheDocument()
    expect(
      document.querySelector("[data-component-inspector-scroll]")
    ).not.toBeInTheDocument()
  })

  it("presents independent component list and inspector scrolling with a keyboard-accessible back", async () => {
    const user = userEvent.setup()
    mount()
    expect(
      screen.getByText(/1 components · 1 verified ready/)
    ).toBeInTheDocument()
    expect(
      document.querySelector("[data-component-list-scroll]")
    ).toBeInTheDocument()
    expect(
      document.querySelector("[data-component-inspector-scroll]")
    ).not.toBeInTheDocument()

    const row = screen.getByRole("row", { name: /telegram/ })
    await user.click(row)
    expect(row).toHaveAttribute("aria-selected", "true")
    expect(row).toHaveAttribute("tabindex", "0")
    const inspector = document.querySelector(
      "[data-component-inspector-scroll]"
    )
    expect(inspector).toBeInTheDocument()
    expect(inspector).toHaveClass("h-full", "min-h-0")
    expect(document.querySelector("[data-component-panes]")).toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Back to component list" })
    )
    expect(row).toHaveFocus()
    expect(row).toHaveAttribute("aria-selected", "false")
    expect(
      document.querySelector("[data-component-inspector-scroll]")
    ).not.toBeInTheDocument()
  })

  it("renders inspect-only detail when the Go owner has not granted action permission", async () => {
    const user = userEvent.setup()
    mount()
    await user.click(screen.getByRole("row", { name: /telegram/ }))
    expect(screen.getAllByText("telegram.Runtime")).toHaveLength(2)
    expect(screen.getByText("restart: unavailable")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Restart" })).toBeDisabled()
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()
  })

  it("rechecks owner authority and never promotes a PID-only restart ACK into a receipt or verified success", async () => {
    const user = userEvent.setup()
    const allowed: StatusSyncTarget = {
      ...baseTarget,
      actions: [{ action: "restart", supported: true, allowed: true }],
    }
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce({
        schema_version: 1,
        run_id: "run_good",
        revision: 10,
        cursor: "signed",
        mode: "full",
        changed: true,
        resync_required: false,
        targets: [runtimeTarget, allowed],
        removed: [],
        errors: [],
      })
      .mockResolvedValueOnce({ ok: true, name: "telegram", pid: 77 })
    const view = mount({
      ...initial,
      targets: { runtime: runtimeTarget, [allowed.id]: allowed },
    })
    await user.click(screen.getByRole("row", { name: /telegram/ }))
    await user.click(screen.getByRole("button", { name: "Restart" }))
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "Restart telegram?"
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Confirm service restart",
      })
    )
    expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
      "runtime.status.sync",
      { targets: ["runtime", "service:telegram"] },
      false,
      "target_good",
      7,
      "run_good"
    )
    expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
      "runtime.service.restart",
      {
        target: "service:telegram",
        action: "restart",
        // Go run generation (runtime target), not the native switch (7).
        expected_run_generation: runtimeTarget.generation,
        expected_target_generation: 5,
        idempotency_key: expect.stringMatching(/^restart_[a-f0-9]{24}$/),
        confirm_disruption: true,
      },
      true,
      "target_good",
      7,
      "run_good"
    )
    expect(screen.getByText(/Terminal outcome unverified/)).toBeInTheDocument()
    view.update({
      ...initial,
      revision: 11,
      cursor: "next",
      targets: {
        runtime: runtimeTarget,
        "service:telegram": {
          ...allowed,
          revision: 11,
          generation: 6,
          ready: true,
        },
      },
    })
    expect(
      screen.queryByText("Verified terminal ready for this Go operation")
    ).not.toBeInTheDocument()
    expect(screen.getByText(/Terminal outcome unverified/)).toBeInTheDocument()
  })

  it("verifies only matching Go operation receipts and exact terminal status with current binding", async () => {
    const user = userEvent.setup()
    const allowed: StatusSyncTarget = {
      ...baseTarget,
      actions: [{ action: "restart", supported: true, allowed: true }],
    }
    const id = `op_${"a".repeat(24)}`
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce({
        schema_version: 1,
        run_id: "run_good",
        revision: 10,
        cursor: "signed",
        mode: "full",
        changed: true,
        resync_required: false,
        targets: [runtimeTarget, allowed],
        removed: [],
        errors: [],
      })
      .mockResolvedValueOnce({
        id,
        run_id: "run_good",
        target: "service:telegram",
        action: "restart",
        target_generation: 5,
        run_generation: runtimeTarget.generation,
        step: "verifying",
      })
    const view = mount({
      ...initial,
      targets: { runtime: runtimeTarget, [allowed.id]: allowed },
    })
    await user.click(screen.getByRole("row", { name: /telegram/ }))
    await user.click(screen.getByRole("button", { name: "Restart" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Confirm service restart",
      })
    )
    expect(
      screen.getByText(/waiting for the matching Go operation terminal result/)
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Restart" })).toBeDisabled()
    view.update({
      ...initial,
      revision: 11,
      targets: {
        runtime: runtimeTarget,
        [allowed.id]: {
          ...allowed,
          operation_id: `op_${"b".repeat(24)}`,
          operation_step: "ready",
          revision: 11,
          generation: 6,
        },
      },
    })
    expect(
      screen.queryByText("Verified terminal ready for this Go operation")
    ).not.toBeInTheDocument()
    view.update({
      ...initial,
      revision: 12,
      targets: {
        runtime: runtimeTarget,
        [allowed.id]: {
          ...allowed,
          operation_id: id,
          operation_step: "ready",
          revision: 12,
          generation: 6,
        },
      },
    })
    expect(
      screen.getByText("Verified terminal ready for this Go operation")
    ).toBeInTheDocument()
  })

  it("reports failed terminal Go operations without falsely claiming ready", async () => {
    const user = userEvent.setup()
    const allowed = {
      ...baseTarget,
      actions: [{ action: "restart", supported: true, allowed: true }],
    }
    const id = `op_${"c".repeat(24)}`
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce({
        schema_version: 1,
        run_id: "run_good",
        revision: 10,
        cursor: "signed",
        mode: "full",
        changed: true,
        resync_required: false,
        targets: [runtimeTarget, allowed],
        removed: [],
        errors: [],
      })
      .mockResolvedValueOnce({
        id,
        run_id: "run_good",
        target: "service:telegram",
        action: "restart",
        target_generation: 5,
        run_generation: runtimeTarget.generation,
        step: "verifying",
      })
    const view = mount({
      ...initial,
      targets: { runtime: runtimeTarget, [allowed.id]: allowed },
    })
    await user.click(screen.getByRole("row", { name: /telegram/ }))
    await user.click(screen.getByRole("button", { name: "Restart" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Confirm service restart",
      })
    )
    view.update({
      ...initial,
      revision: 12,
      targets: {
        runtime: runtimeTarget,
        [allowed.id]: {
          ...allowed,
          phase: "failed",
          health: "unhealthy",
          ready: false,
          operation_id: id,
          operation_step: "failed",
          revision: 12,
          generation: 6,
        },
      },
    })
    expect(screen.getByText(/Go operation ended: failed/)).toBeInTheDocument()
    expect(
      screen.queryByText("Verified terminal ready for this Go operation")
    ).not.toBeInTheDocument()
  })

  it("denies a changed target generation and never dispatches a mutation", async () => {
    const user = userEvent.setup()
    const allowed: StatusSyncTarget = {
      ...baseTarget,
      actions: [{ action: "restart", supported: true, allowed: true }],
    }
    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValueOnce({
      schema_version: 1,
      run_id: "run_good",
      revision: 11,
      cursor: "changed",
      mode: "full",
      changed: true,
      resync_required: false,
      targets: [runtimeTarget, { ...allowed, revision: 11 }],
      removed: [],
      errors: [],
    })
    mount({
      ...initial,
      targets: { runtime: runtimeTarget, [allowed.id]: allowed },
    })
    await user.click(screen.getByRole("row", { name: /telegram/ }))
    await user.click(screen.getByRole("button", { name: "Restart" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Confirm service restart",
      })
    )
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.filter(
          ([operation]) => operation === "runtime.service.restart"
        )
    ).toHaveLength(0)
  })

  it("preserves the last observed list and inspector during resync but revokes mutations", async () => {
    const user = userEvent.setup()
    const allowed: StatusSyncTarget = {
      ...baseTarget,
      actions: [{ action: "restart", supported: true, allowed: true }],
    }
    const view = mount({
      ...initial,
      targets: { runtime: runtimeTarget, [allowed.id]: allowed },
    })
    await user.click(screen.getByRole("row", { name: /telegram/ }))
    expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled()
    const selectedRow = screen.getByRole("row", { name: /telegram/ })
    const inspector = document.querySelector(
      "[data-component-inspector-scroll]"
    )
    view.update({
      ...initial,
      phase: "stale",
      targets: {},
      error: "connection lost",
    })
    expect(
      screen.getByText(/Displaying last observed Go status/)
    ).toBeInTheDocument()
    expect(screen.getByText(/current readiness unverified/)).toBeInTheDocument()
    expect(screen.getByRole("row", { name: /telegram/ })).toBe(
      selectedRow
    )
    expect(document.querySelector("[data-component-inspector-scroll]")).toBe(
      inspector
    )
    expect(screen.getByRole("button", { name: "Restart" })).toBeDisabled()
    expect(screen.getByText("Stale")).toBeInTheDocument()
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()
    view.update({
      ...initial,
      phase: "loading",
      targets: {},
    })
    expect(screen.getByRole("row", { name: /telegram/ })).toBe(
      selectedRow
    )
    view.update({
      ...initial,
      phase: "ready",
      revision: 11,
      targets: {
        runtime: runtimeTarget,
        [allowed.id]: { ...allowed, revision: 11 },
      },
    })
    expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled()
  })

  it("does not show a cached component inventory after an actual run switch", async () => {
    const user = userEvent.setup()
    const view = mount()
    await user.click(screen.getByRole("row", { name: /telegram/ }))
    view.update({
      ...initial,
      phase: "loading",
      targetId: "different-target",
      runId: "different-run",
      switchGeneration: 8,
      targets: {},
    })
    expect(
      screen.queryByRole("button", { name: "Inspect telegram" })
    ).not.toBeInTheDocument()
    expect(screen.getByText(/Component status unknown/)).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Restart" })
    ).not.toBeInTheDocument()
  })
})
