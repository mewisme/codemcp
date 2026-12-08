import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"
import { RuntimeStatusContext } from "@/runtime/status-store-context"
import { DesktopTitlebarSlotContext } from "@/shell/titlebar-slots"

import {
  clearFinishedProcess,
  type DomainBinding,
  inspectCompletionHealth,
  inspectDomainFeed,
  listDomain,
  viewDomain,
} from "./domain-client"
import { ActivityDomainPanel } from "./domain-panel"

vi.mock("./domain-client", async (original) => ({
  ...(await original<typeof import("./domain-client")>()),
  listDomain: vi.fn(),
  viewDomain: vi.fn(),
  clearFinishedProcess: vi.fn(),
  inspectCompletionHealth: vi.fn(),
  inspectDomainFeed: vi.fn(),
}))

const binding: DomainBinding = {
  targetId: "target_a",
  generation: 4,
  runId: "run_a",
  workspaceId: "ws_a",
  connected: true,
}
const execution = {
  id: "exec_one",
  workspace_id: "ws_a",
  tool: "run_command",
  status: "success",
  started_at: "2026-10-17T00:00:00Z",
}
const process = {
  id: "proc_one",
  execution_id: "exec_one",
  pid: 12,
  command: "echo hi",
  cwd: "/repo",
  started_at: "2026-10-17T00:00:00Z",
  running: false,
}
const completion = {
  id: "completion_one",
  sequence: 1,
  agent_id: "agent_one",
  workspace_id: "ws_a",
  status: "completed",
  title: "Task complete",
  created_at: "2026-10-17T00:00:00Z",
}

describe("Go execution/process/completion Activity panels", () => {
  beforeEach(() => {
    vi.mocked(listDomain).mockReset().mockResolvedValue([])
    vi.mocked(viewDomain).mockReset()
    vi.mocked(clearFinishedProcess)
      .mockReset()
      .mockResolvedValue({ deleted: true })
    vi.mocked(inspectCompletionHealth).mockReset()
    vi.mocked(inspectDomainFeed).mockReset()
  })

  it.each([
    ["executions", ["Refresh executions", "Inspect Go feed snapshot"]],
    ["processes", ["Refresh processes"]],
    [
      "completions",
      ["Refresh completions", "Inspect Go feed snapshot", "Current / Doctor"],
    ],
  ] as const)(
    "places %s actions in the shell header without creating a card header",
    (type, labels) => {
      const slot = document.createElement("div")
      document.body.appendChild(slot)
      try {
        const view = render(
          <DesktopTitlebarSlotContext.Provider
            value={{
              left: null,
              pageActions: null,
              headerPageActions: slot,
              pageLeading: null,
              right: null,
            }}
          >
            <ActivityDomainPanel
              type={type}
              binding={binding}
              compactWhenEmpty
            />
          </DesktopTitlebarSlotContext.Provider>
        )
        const region = screen.getByRole("region", {
          name: `${type} Go records`,
        })
        expect(region.querySelector("[data-slot=card-header]")).toBeNull()
        expect(region.querySelector("[data-desktop-page-actions]")).toBeNull()
        const actions = slot.querySelector("[data-desktop-page-actions]")
        expect(actions).toHaveAttribute(
          "data-desktop-page-actions-layout",
          "header"
        )
        expect(actions?.querySelectorAll("button")).toHaveLength(labels.length)
        for (const label of labels) {
          const button = within(slot).getByRole("button", { name: label })
          expect(button).toHaveAttribute("title", label)
          expect(button).toHaveAttribute("data-size", "sm")
          expect(button).toHaveTextContent(label)
        }
        view.unmount()
      } finally {
        slot.remove()
      }
    }
  )

  it("runs completion actions in compact titlebar mode and removes them when unmounted", async () => {
    const user = userEvent.setup()
    const slot = document.createElement("div")
    document.body.appendChild(slot)
    vi.mocked(inspectDomainFeed).mockResolvedValue({
      latest_sequence: 9,
      records: [],
    })
    try {
      const view = render(
        <DesktopTitlebarSlotContext.Provider
          value={{
            left: null,
            pageActions: slot,
            pageLeading: null,
            right: null,
          }}
        >
          <TooltipProvider>
            <ActivityDomainPanel
              type="completions"
              binding={binding}
              compactWhenEmpty
            />
          </TooltipProvider>
        </DesktopTitlebarSlotContext.Provider>
      )
      const actions = slot.querySelector("[data-desktop-page-actions]")
      expect(actions).toHaveAttribute(
        "data-desktop-page-actions-layout",
        "titlebar"
      )
      expect(
        slot.querySelectorAll("[data-desktop-page-actions-separator]")
      ).toHaveLength(1)
      for (const label of [
        "Refresh completions",
        "Inspect Go feed snapshot",
        "Current / Doctor",
      ]) {
        const button = within(slot).getByRole("button", { name: label })
        expect(button).toHaveAttribute("data-size", "icon-sm")
        expect(
          button.querySelector("[data-desktop-action-label]")
        ).toBeInTheDocument()
      }
      await waitFor(() => expect(listDomain).toHaveBeenCalled())
      await user.click(
        within(slot).getByRole("button", { name: "Inspect Go feed snapshot" })
      )
      await waitFor(() => expect(inspectDomainFeed).toHaveBeenCalled())
      expect(
        await screen.findByText(/Feed snapshot · sequence 9/)
      ).toBeInTheDocument()
      view.unmount()
      expect(slot).toBeEmptyDOMElement()
    } finally {
      slot.remove()
    }
  })

  it("requires selected workspace/run before dispatching queries", () => {
    render(
      <ActivityDomainPanel
        type="executions"
        binding={{ ...binding, workspaceId: "", runId: "", connected: false }}
      />
    )
    expect(
      screen.getByRole("button", { name: "Refresh executions" })
    ).toBeDisabled()
    expect(
      screen.getByText(/Select a registered workspace/)
    ).toBeInTheDocument()
    expect(listDomain).not.toHaveBeenCalled()
  })

  it("distinguishes a missing workspace from an invalid runtime identity", () => {
    const view = render(
      <ActivityDomainPanel
        type="processes"
        binding={{ ...binding, workspaceId: "" }}
      />
    )
    expect(screen.getByRole("status")).toHaveTextContent(
      "Select a registered workspace"
    )
    view.rerender(
      <ActivityDomainPanel
        type="processes"
        binding={{ ...binding, connected: false }}
      />
    )
    expect(screen.getByRole("status")).toHaveTextContent(
      "Connect to a valid Go runtime session"
    )
    view.rerender(
      <ActivityDomainPanel
        type="processes"
        binding={{ ...binding, generation: -1 }}
      />
    )
    expect(
      screen.getByRole("button", { name: "Refresh processes" })
    ).toBeDisabled()
    expect(listDomain).not.toHaveBeenCalled()
  })

  it.each([
    ["executions", execution, "Inspect execution exec_one"],
    ["processes", process, "Inspect process proc_one"],
    ["completions", completion, "Inspect completion completion_one"],
  ] as const)(
    "polls mounted %s records and stops after unmount",
    async (type, item, label) => {
      vi.useFakeTimers()
      try {
        vi.mocked(listDomain)
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([item])
        const view = render(
          <ActivityDomainPanel type={type} binding={binding} />
        )
        await act(async () => {
          await Promise.resolve()
        })
        expect(listDomain).toHaveBeenCalledTimes(1)
        expect(screen.getByRole("status")).toHaveTextContent(
          `No retained ${type}`
        )
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5000)
        })
        expect(listDomain).toHaveBeenCalledTimes(2)
        expect(screen.getByRole("button", { name: label })).toBeInTheDocument()
        view.unmount()
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10000)
        })
        expect(listDomain).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it("skips overlapping polls and preserves records through a transient error", async () => {
    vi.useFakeTimers()
    try {
      let rejectPoll!: (reason: Error) => void
      vi.mocked(listDomain)
        .mockResolvedValueOnce([execution])
        .mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              rejectPoll = reject
            })
        )
        .mockResolvedValueOnce([{ ...execution, id: "exec_new" }])
      const view = render(
        <ActivityDomainPanel type="executions" binding={binding} />
      )
      await act(async () => {
        await Promise.resolve()
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      expect(
        screen.getByRole("region", { name: "executions Go records" })
      ).toHaveAttribute("aria-busy", "true")
      expect(screen.getByRole("status")).toHaveTextContent(
        "Refreshing executions"
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15000)
      })
      expect(listDomain).toHaveBeenCalledTimes(2)
      await act(async () => {
        rejectPoll(new Error("network unavailable"))
      })
      expect(screen.getByRole("alert")).toHaveTextContent("network unavailable")
      expect(
        screen.getByRole("button", { name: "Inspect execution exec_one" })
      ).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      expect(
        screen.getByRole("button", { name: "Inspect execution exec_new" })
      ).toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("refreshes when canonical runtime status changes before the next poll", async () => {
    let snapshot = {
      phase: "ready",
      targetId: binding.targetId,
      switchGeneration: binding.generation,
      runId: binding.runId,
      targets: {},
    } as RuntimeStatusSnapshot
    const subscribers = new Set<() => void>()
    const store = {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        subscribers.add(listener)
        return () => {
          subscribers.delete(listener)
        }
      },
    }
    vi.mocked(listDomain)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([execution])
    render(
      <RuntimeStatusContext.Provider value={store as never}>
        <ActivityDomainPanel type="executions" binding={binding} />
      </RuntimeStatusContext.Provider>
    )
    await waitFor(() => expect(listDomain).toHaveBeenCalledTimes(1))
    await act(async () => {
      snapshot = {
        ...snapshot,
        targets: {
          execution: {
            id: "execution",
            kind: "execution",
            owner: "go",
            phase: "ready",
            health: "healthy",
            ready: true,
            enabled: true,
            configured: true,
            generation: 4,
            revision: 2,
            observed_at: "2026-10-17T00:00:00Z",
            stale: false,
          },
        },
      } as RuntimeStatusSnapshot
      subscribers.forEach((notify) => notify())
      await Promise.resolve()
    })
    await waitFor(() => expect(listDomain).toHaveBeenCalledTimes(2))
    expect(
      screen.getByRole("button", { name: "Inspect execution exec_one" })
    ).toBeInTheDocument()
  })

  describe("with a canonical status store", () => {
    const executionTarget = (revision: number, phase = "ready") => ({
      id: "execution",
      kind: "execution",
      owner: "go",
      phase,
      health: "healthy",
      ready: true,
      enabled: true,
      configured: true,
      generation: 4,
      revision,
      observed_at: "2026-10-17T00:00:00Z",
      stale: false,
    })
    const ready = (
      targets: Record<string, unknown> = {},
      overrides: Partial<RuntimeStatusSnapshot> = {}
    ) =>
      ({
        phase: "ready",
        targetId: binding.targetId,
        switchGeneration: binding.generation,
        runId: binding.runId,
        targets,
        ...overrides,
      }) as unknown as RuntimeStatusSnapshot
    function fakeStore(initial: RuntimeStatusSnapshot) {
      let current = initial
      const listeners = new Set<() => void>()
      return {
        getSnapshot: () => current,
        subscribe: (listener: () => void) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        publish(next: RuntimeStatusSnapshot) {
          current = next
          listeners.forEach((listener) => listener())
        },
      }
    }
    const mountWith = (
      store: ReturnType<typeof fakeStore> | null,
      value: DomainBinding = binding
    ) => (
      <RuntimeStatusContext.Provider value={store as never}>
        <ActivityDomainPanel type="executions" binding={value} />
      </RuntimeStatusContext.Provider>
    )

    beforeEach(() => {
      vi.useFakeTimers()
      vi.mocked(listDomain).mockReset()
    })
    afterEach(() => vi.useRealTimers())

    it("refreshes on a status signal when the collection transitions from empty to non-empty", async () => {
      vi.mocked(listDomain)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([execution])
      const store = fakeStore(ready())
      const view = render(mountWith(store))
      await act(async () => await Promise.resolve())
      expect(listDomain).toHaveBeenCalledTimes(1)
      await act(async () =>
        store.publish(ready({ execution: executionTarget(2) }))
      )
      await act(async () => await Promise.resolve())
      expect(listDomain).toHaveBeenCalledTimes(2)
      expect(
        screen.getByRole("button", { name: "Inspect execution exec_one" })
      ).toBeInTheDocument()
      view.unmount()
    })

    it("refreshes on a status signal when a target becomes a tombstone or is removed", async () => {
      vi.mocked(listDomain)
        .mockResolvedValueOnce([execution])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
      const store = fakeStore(ready({ execution: executionTarget(2) }))
      const view = render(mountWith(store))
      await act(async () => await Promise.resolve())
      await act(async () =>
        store.publish(ready({ execution: executionTarget(3, "removed") }))
      )
      await act(async () => await Promise.resolve())
      expect(listDomain).toHaveBeenCalledTimes(2)
      await act(async () => store.publish(ready({})))
      await act(async () => await Promise.resolve())
      expect(listDomain).toHaveBeenCalledTimes(3)
      view.unmount()
    })

    it("polls every 30s when the store is bound and every 5s when there is no store", async () => {
      vi.mocked(listDomain).mockResolvedValue([])
      const bound = render(mountWith(fakeStore(ready())))
      await act(async () => await Promise.resolve())
      await act(async () => vi.advanceTimersByTimeAsync(29_000))
      expect(listDomain).toHaveBeenCalledTimes(1)
      await act(async () => vi.advanceTimersByTimeAsync(1_000))
      expect(listDomain).toHaveBeenCalledTimes(2)
      bound.unmount()

      vi.mocked(listDomain).mockClear()
      const unbound = render(mountWith(null))
      await act(async () => await Promise.resolve())
      await act(async () => vi.advanceTimersByTimeAsync(5_000))
      expect(listDomain).toHaveBeenCalledTimes(2)
      unbound.unmount()
    })

    it("keeps the 5s poll while the store belongs to another run and ignores its signals", async () => {
      vi.mocked(listDomain).mockResolvedValue([])
      const store = fakeStore(ready({}, { runId: "run_other" }))
      const view = render(mountWith(store))
      await act(async () => await Promise.resolve())
      await act(async () =>
        store.publish(
          ready({ execution: executionTarget(2) }, { runId: "run_other" })
        )
      )
      await act(async () => await Promise.resolve())
      expect(listDomain).toHaveBeenCalledTimes(1)
      await act(async () => vi.advanceTimersByTimeAsync(5_000))
      expect(listDomain).toHaveBeenCalledTimes(2)
      view.unmount()
    })

    it("discards the late result of a replaced run and re-hydrates the new run", async () => {
      let resolveOld!: (rows: (typeof execution)[]) => void
      vi.mocked(listDomain)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveOld = resolve
            })
        )
        .mockResolvedValueOnce([{ ...execution, id: "exec_new" }])
      const store = fakeStore(ready())
      const view = render(mountWith(store))
      await act(async () => await Promise.resolve())
      const next = { ...binding, runId: "run_b", generation: 5 }
      await act(async () =>
        store.publish(ready({}, { runId: "run_b", switchGeneration: 5 }))
      )
      view.rerender(mountWith(store, next))
      await act(async () => await Promise.resolve())
      await act(async () => resolveOld([execution]))
      expect(listDomain).toHaveBeenCalledTimes(2)
      expect(
        screen.getByRole("button", { name: "Inspect execution exec_new" })
      ).toBeInTheDocument()
      expect(
        screen.queryByRole("button", { name: "Inspect execution exec_one" })
      ).not.toBeInTheDocument()
      view.unmount()
    })
  })

  it.each(["executions", "completions"] as const)(
    "does not reserve empty height above the %s event stream",
    async (type) => {
      render(
        <ActivityDomainPanel type={type} binding={binding} compactWhenEmpty />
      )
      await waitFor(() => expect(listDomain).toHaveBeenCalled())
      const domain = screen.getByRole("region", { name: `${type} Go records` })
      expect(domain).toHaveClass("shrink-0")
      expect(domain).not.toHaveClass("flex-1")
      expect(domain.querySelector("[data-activity-domain-panes]")).toBeNull()
    }
  )

  it("keeps the independent pane layout when retained records become available", async () => {
    vi.mocked(listDomain).mockResolvedValue([execution])
    render(
      <ActivityDomainPanel
        type="executions"
        binding={binding}
        compactWhenEmpty
      />
    )
    await screen.findByRole("button", { name: "Inspect execution exec_one" })
    const domain = screen.getByRole("region", { name: "executions Go records" })
    expect(domain).toHaveClass("flex-1")
    expect(
      domain.querySelector("[data-activity-domain-scroll]")
    ).toHaveAttribute("data-slot", "scroll-area")
  })

  it("shows Go execution details and bounded stdout independently of runtime event stream", async () => {
    const user = userEvent.setup()
    vi.mocked(listDomain).mockResolvedValue([execution])
    vi.mocked(viewDomain).mockResolvedValue({
      execution,
      stdout: "result",
      stderr: "",
      latest_sequence: 5,
    })
    render(<ActivityDomainPanel type="executions" binding={binding} />)
    expect(
      await screen.findByRole("button", { name: "Inspect execution exec_one" })
    ).toBeEnabled()
    const domain = screen.getByRole("region", { name: "executions Go records" })
    expect(domain).toHaveClass("flex-1", "min-h-0")
    expect(domain.querySelector("[data-activity-domain-scroll]")).toHaveClass(
      "flex-1",
      "min-h-0"
    )
    await user.click(
      screen.getByRole("button", { name: "Inspect execution exec_one" })
    )
    await waitFor(() =>
      expect(viewDomain).toHaveBeenCalledWith(binding, "executions", "exec_one")
    )
    expect(domain.querySelector("[data-activity-domain-panes]")).toHaveClass(
      "overflow-hidden",
      "grid-rows-[minmax(0,1fr)]"
    )
    expect(domain.querySelector("[data-activity-domain-list]")).toHaveClass(
      "min-h-0",
      "overflow-hidden"
    )
    expect(
      domain.querySelector("[data-activity-domain-inspector-scroll]")
    ).toHaveAttribute("data-slot", "scroll-area")
    expect(screen.getByText("result")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Close Go inspector" }))
    expect(domain.querySelector("[data-domain-detail]")).toBeNull()
  })

  it("explicitly confirms a finished-process cleanup and reloads Go state", async () => {
    const user = userEvent.setup()
    vi.mocked(listDomain).mockResolvedValue([process])
    vi.mocked(viewDomain).mockResolvedValue(process)
    render(<ActivityDomainPanel type="processes" binding={binding} />)
    await user.click(
      await screen.findByRole("button", { name: "Inspect process proc_one" })
    )
    await screen.findByRole("button", { name: "Clear finished" })
    await user.click(screen.getByRole("button", { name: "Clear finished" }))
    const dialog = screen.getByRole("alertdialog")
    expect(clearFinishedProcess).not.toHaveBeenCalled()
    await user.click(
      within(dialog).getByRole("button", { name: "Clear finished process" })
    )
    await waitFor(() =>
      expect(clearFinishedProcess).toHaveBeenCalledWith(binding, process)
    )
    expect(listDomain).toHaveBeenCalledTimes(2)
  })

  it("keeps feed snapshots distinct from completion doctor/current", async () => {
    const user = userEvent.setup()
    vi.mocked(inspectDomainFeed).mockResolvedValue({
      latest_sequence: 23,
      records: [],
    })
    vi.mocked(inspectCompletionHealth).mockResolvedValue({
      doctor: { status: "healthy" },
      current: null,
    })
    render(<ActivityDomainPanel type="completions" binding={binding} />)
    await user.click(
      screen.getByRole("button", { name: "Inspect Go feed snapshot" })
    )
    expect(
      await screen.findByText(/Feed snapshot · sequence 23/)
    ).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Current / Doctor" }))
    expect(
      await screen.findByText("Completion current and doctor snapshot")
    ).toBeInTheDocument()
  })

  it("does not retain records from a replaced runtime after delayed Go fetch", async () => {
    let finish!: (value: (typeof execution)[]) => void
    vi.mocked(listDomain)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve as typeof finish
          })
      )
      .mockResolvedValueOnce([])
    const view = render(
      <ActivityDomainPanel type="executions" binding={binding} />
    )
    await waitFor(() => expect(listDomain).toHaveBeenCalledTimes(1))
    view.rerender(
      <ActivityDomainPanel
        type="executions"
        binding={{ ...binding, runId: "run_new" }}
      />
    )
    await act(async () => finish([execution]))
    await waitFor(() => expect(listDomain).toHaveBeenCalledTimes(2))
    expect(
      screen.queryByRole("button", { name: "Inspect execution exec_one" })
    ).not.toBeInTheDocument()
  })

  it("ignores a stale runtime fetch error after switching bindings", async () => {
    let rejectOld!: (reason: Error) => void
    vi.mocked(listDomain)
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectOld = reject
          })
      )
      .mockResolvedValueOnce([{ ...execution, id: "exec_current" }])
    const view = render(
      <ActivityDomainPanel type="executions" binding={binding} />
    )
    await waitFor(() => expect(listDomain).toHaveBeenCalledTimes(1))
    view.rerender(
      <ActivityDomainPanel
        type="executions"
        binding={{ ...binding, runId: "run_current" }}
      />
    )
    await screen.findByRole("button", {
      name: "Inspect execution exec_current",
    })
    await act(async () => rejectOld(new Error("old runtime disconnected")))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Inspect execution exec_current" })
    ).toBeInTheDocument()
  })
})
