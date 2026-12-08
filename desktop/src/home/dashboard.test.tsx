import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createElement, type ReactNode } from "react"
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom"
import { toast } from "sonner"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() },
}))

import type { ApprovalRequest } from "@/lib/api-types"
import type { StatusOverview, Workspace } from "@/lib/runtime-domain"
import type { DesktopOperatorState } from "@/native/operator"
import type { RuntimeTargetView } from "@/native/runtime"
import type { DesktopRuntimeClient } from "@/runtime/runtime-client"
import {
  type RuntimeStatusSnapshot,
  RuntimeStatusStore,
} from "@/runtime/status-store"
import { RuntimeStatusContext } from "@/runtime/status-store-context"

import type { OperatorAgent } from "../operator/client"
import { DesktopHomeDashboard } from "./dashboard"
import { type HomeInsightReaders, useHomeInsights } from "./insights"

const target = {
  target_id: "target_1",
  name: "Runtime A",
  state: "ready",
  degraded: false,
} as RuntimeTargetView

const status = {
  runtime_running: true,
  mcp_http_enabled: true,
  tunnel_enabled: false,
  telegram_enabled: true,
  telegram_healthy: true,
} as StatusOverview

const workspaces: Workspace[] = [
  { id: "workspace-a", path: "/project/a", available: true },
  { id: "workspace-b", path: "/project/b", available: false },
  { id: "workspace-c", path: "/project/c", available: true },
]

const agents = [
  {
    id: "agent_running",
    workspace_id: "workspace-a",
    backend: "chatgpt-web",
    state: "running",
    depth: 0,
  },
  {
    id: "agent_idle",
    workspace_id: "workspace-c",
    backend: "chatgpt-web",
    state: "idle",
    depth: 0,
  },
  {
    id: "agent_working",
    workspace_id: "workspace-c",
    backend: "codex",
    state: "working",
    depth: 0,
  },
] as OperatorAgent[]

const requests = [
  {
    id: "approval_pending",
    workspace_id: "workspace-a",
    status: "pending",
    title: "Allow tool?",
  },
  {
    id: "approval_done",
    workspace_id: "workspace-a",
    status: "approved",
    title: "Approved tool",
  },
] as ApprovalRequest[]

const operator: DesktopOperatorState = {
  target_id: "target_1",
  run_id: "run_1",
  connection_generation: 1,
  connected: true,
  streams: {
    "runtime.activity": {
      events: [
        {
          sequence: 10,
          kind: "tool_call",
          phase: "start",
          tool: "project_context",
          time: "2026-10-09T08:00:00Z",
        },
        {
          sequence: 11,
          kind: "session",
          phase: "opened",
          time: "2026-10-09T08:01:00Z",
        },
      ],
      latest_sequence: 11,
      gap_count: 0,
      synchronized: true,
      resync_required: false,
      last_gap_reason: "",
    },
  },
}

function createReaders({
  failing = false,
  operatorState = operator,
  agentRows = agents,
  requestRows = requests,
}: {
  failing?: boolean
  operatorState?: DesktopOperatorState
  agentRows?: OperatorAgent[]
  requestRows?: ApprovalRequest[]
} = {}) {
  return {
    agents: vi
      .fn()
      .mockImplementation(() =>
        failing
          ? Promise.reject(new Error("agent data unavailable"))
          : Promise.resolve(agentRows)
      ),
    requests: vi
      .fn()
      .mockImplementation(() =>
        failing
          ? Promise.reject(new Error("request data unavailable"))
          : Promise.resolve(requestRows)
      ),
    operator: vi.fn().mockResolvedValue(operatorState),
  } as HomeInsightReaders
}

function RouteStatus() {
  const location = useLocation()
  return (
    <output data-testid="home-route">
      {location.pathname + location.search}
    </output>
  )
}

function Fixture({
  readers,
  connected = true,
  phase = "connected",
  projects = workspaces,
  overview = status,
}: {
  readers: HomeInsightReaders
  connected?: boolean
  phase?: "connected" | "disconnected"
  projects?: Workspace[]
  overview?: StatusOverview | null
}) {
  const insights = useHomeInsights({
    targetId: target.target_id,
    generation: 1,
    runId: "run_1",
    connected,
    readers,
  })
  return (
    <MemoryRouter initialEntries={["/home"]}>
      <RouteStatus />
      <Routes>
        <Route
          path="/home"
          element={
            <DesktopHomeDashboard
              phase={phase}
              activeTarget={target}
              workspaces={projects}
              status={overview}
              overviewLoading={false}
              overviewError=""
              onRetry={() => {}}
              insights={insights}
            />
          }
        />
        <Route path="/agents" element={<p>Agents destination</p>} />
        <Route path="/approvals" element={<p>Approvals destination</p>} />
        <Route path="/runtime" element={<p>Runtime destination</p>} />
        <Route path="/activity" element={<p>Activity destination</p>} />
        <Route path="/connections" element={<p>Connections destination</p>} />
        <Route path="/workspaces" element={<p>Workspaces destination</p>} />
      </Routes>
    </MemoryRouter>
  )
}

describe("Desktop Home command dashboard", () => {
  it("shows unique actionable metrics, work, approvals and recent events without redundant runtime cards", async () => {
    render(<Fixture readers={createReaders()} />)
    const home = document.querySelector(
      "[data-desktop-home-dashboard]"
    ) as HTMLElement
    expect(home).toBeInTheDocument()
    await waitFor(() => {
      expect(
        within(home).getByRole("button", { name: "Open active agents" })
      ).toHaveTextContent("2")
      expect(
        within(home).getByRole("button", { name: "Open pending approvals" })
      ).toHaveTextContent("1")
    })
    expect(
      within(home).getByRole("button", { name: "Open workspaces" })
    ).toHaveTextContent("2")
    expect(within(home).getByText("Needs attention")).toBeInTheDocument()
    expect(within(home).getByText("Current work")).toBeInTheDocument()
    expect(within(home).getByText("Recent activity")).toBeInTheDocument()
    expect(within(home).getByText("Project access")).toBeInTheDocument()
    expect(within(home).queryByText("Admin")).not.toBeInTheDocument()
    expect(within(home).getByText("workspace-b")).toBeInTheDocument()
    expect(within(home).getByText("project_context")).toBeInTheDocument()
    expect(within(home).queryByText("Running work")).not.toBeInTheDocument()
    expect(within(home).queryByText("Runtime health")).not.toBeInTheDocument()
    expect(within(home).queryByText("Active target")).not.toBeInTheDocument()
    expect(
      within(home).getByRole("button", { name: "Inspect agent agent_running" })
    ).toBeInTheDocument()
    expect(
      within(home).queryByRole("button", { name: "Inspect agent agent_idle" })
    ).not.toBeInTheDocument()
  })

  it("navigates from active agent to its exact workspace-scoped detail page", async () => {
    const user = userEvent.setup()
    render(<Fixture readers={createReaders()} />)
    await user.click(
      await screen.findByRole("button", { name: "Inspect agent agent_running" })
    )
    expect(screen.getByTestId("home-route")).toHaveTextContent(
      "/agents?workspace_id=workspace-a&resource_id=agent_running"
    )
    expect(screen.getByText("Agents destination")).toBeInTheDocument()
  })

  it("opens the exact pending approval request rather than a generic summary", async () => {
    const user = userEvent.setup()
    render(<Fixture readers={createReaders()} />)
    const pending = await screen.findByRole("button", {
      name: "Open pending approvals",
    })
    expect(pending).toHaveTextContent("1")
    expect(
      await screen.findByRole("button", {
        name: "Review approval approval_pending",
      })
    ).toHaveTextContent("Allow tool?")
    await user.click(
      screen.getByRole("button", { name: "Review approval approval_pending" })
    )
    expect(screen.getByText("Approvals destination")).toBeInTheDocument()
    expect(screen.getByTestId("home-route")).toHaveTextContent(
      "/approvals?workspace_id=workspace-a&resource_id=approval_pending"
    )
  })

  it("never invents zero agents or zero requests when the operator is unavailable", async () => {
    const readers = createReaders({ failing: true })
    render(<Fixture readers={readers} />)
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Some operational data could not be loaded.",
        expect.objectContaining({ id: "desktop-home-load-error" })
      )
    )
    expect(
      screen.getByRole("button", { name: "Open active agents" })
    ).toHaveTextContent("—")
    expect(
      screen.getByRole("button", { name: "Open pending approvals" })
    ).toHaveTextContent("—")
    expect(screen.queryByText("No active agents")).not.toBeInTheDocument()
    expect(
      screen.queryByText("No pending decisions or runtime issues.")
    ).not.toBeInTheDocument()
  })

  it("does not fetch operator data while disconnected or claim that the runtime is healthy", async () => {
    const readers = createReaders()
    render(
      <Fixture
        readers={readers}
        connected={false}
        phase="disconnected"
        overview={null}
        projects={[]}
      />
    )
    expect(
      screen.queryByText("Connect to a runtime to see current operations.")
    ).not.toBeInTheDocument()
    expect(readers.agents).not.toHaveBeenCalled()
    expect(readers.requests).not.toHaveBeenCalled()
    expect(readers.operator).not.toHaveBeenCalled()
    expect(
      screen.getByRole("button", { name: "Open active agents" })
    ).toHaveTextContent("—")
    expect(
      screen.queryByText("No pending decisions or runtime issues.")
    ).not.toBeInTheDocument()
  })

  it("does not display activity for a different target or connection generation", async () => {
    const readers = createReaders({
      operatorState: {
        ...operator,
        target_id: "another_target",
        connection_generation: 3,
      },
    })
    render(<Fixture readers={readers} projects={[]} />)
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Open active agents" })
      ).toHaveTextContent("2")
    )
    expect(screen.queryByText("Recent activity")).not.toBeInTheDocument()
  })

  it("shows an unobtrusive all-clear state only when the runtime and operational lists are healthy", async () => {
    render(
      <Fixture
        readers={createReaders({ agentRows: [], requestRows: [] })}
        projects={[workspaces[0]]}
      />
    )
    expect(
      await screen.findByText("No pending decisions or runtime issues.")
    ).toBeInTheDocument()
    expect(document.querySelector("[data-home-attention]")).toBeNull()
    expect(screen.getByText("No active agents")).toBeInTheDocument()
  })

  it("surfaces an enabled but unhealthy integration without claiming all clear", async () => {
    const user = userEvent.setup()
    render(
      <Fixture
        readers={createReaders({ agentRows: [], requestRows: [] })}
        projects={[workspaces[0]]}
        overview={{
          ...status,
          tunnel_enabled: true,
          tunnel_ready: false,
        }}
      />
    )
    const serviceIssue = await screen.findByRole("button", {
      name: /Tunnel needs review/,
    })
    expect(
      screen.queryByText("No pending decisions or runtime issues.")
    ).toBeNull()
    await user.click(serviceIssue)
    expect(screen.getByTestId("home-route")).toHaveTextContent("/connections")
  })
})

describe("Home insights status-driven refresh", () => {
  const agentTarget = (revision: number) => ({
    id: "agent:one",
    kind: "agent",
    owner: "agent.Manager",
    phase: "ready",
    health: "healthy",
    ready: true,
    enabled: true,
    configured: true,
    generation: 1,
    revision,
    observed_at: "2026-11-19T00:00:00Z",
    stale: false,
  })
  const ready = (
    targets: Record<string, unknown> = {},
    overrides: Partial<RuntimeStatusSnapshot> = {}
  ) =>
    ({
      phase: "ready",
      targetId: "target_1",
      switchGeneration: 1,
      runId: "run_1",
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
  const wrapperFor =
    (store: unknown) =>
    ({ children }: { children: ReactNode }) =>
      createElement(
        RuntimeStatusContext.Provider,
        { value: store as never },
        children
      )
  const mount = (
    store: unknown,
    readers: HomeInsightReaders,
    runId = "run_1"
  ) =>
    renderHook(
      ({ run }) =>
        useHomeInsights({
          targetId: "target_1",
          generation: 1,
          runId: run,
          connected: true,
          readers,
        }),
      { wrapper: wrapperFor(store), initialProps: { run: runId } }
    )

  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("refreshes once per status signal, including empty to non-empty agents, instead of polling", async () => {
    const readers = createReaders()
    const store = fakeStore(ready())
    const view = mount(store, readers)
    await act(async () => await Promise.resolve())
    expect(readers.agents).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTimeAsync(20_000))
    expect(readers.agents).toHaveBeenCalledTimes(1)
    await act(async () => store.publish(ready({ "agent:one": agentTarget(2) })))
    await act(async () => await Promise.resolve())
    expect(readers.agents).toHaveBeenCalledTimes(2)
    expect(readers.requests).toHaveBeenCalledTimes(2)
    view.unmount()
  })

  it("coalesces signals that arrive during a refresh into one follow-up", async () => {
    let release!: (rows: OperatorAgent[]) => void
    const readers = createReaders()
    vi.mocked(readers.agents)
      .mockResolvedValueOnce(agents)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve
          })
      )
    const store = fakeStore(ready({ "agent:one": agentTarget(1) }))
    const view = mount(store, readers)
    await act(async () => await Promise.resolve())
    await act(async () => store.publish(ready({ "agent:one": agentTarget(2) })))
    await act(async () => store.publish(ready({ "agent:one": agentTarget(3) })))
    await act(async () => store.publish(ready({ "agent:one": agentTarget(4) })))
    expect(readers.agents).toHaveBeenCalledTimes(2)
    await act(async () => release(agents))
    await act(async () => await Promise.resolve())
    expect(readers.agents).toHaveBeenCalledTimes(3)
    view.unmount()
  })

  it("uses a 30s lost-event fallback when bound and the 15s fallback when no store exists", async () => {
    const boundReaders = createReaders()
    const bound = mount(fakeStore(ready()), boundReaders)
    await act(async () => await Promise.resolve())
    await act(async () => vi.advanceTimersByTimeAsync(29_000))
    expect(boundReaders.agents).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTimeAsync(1_000))
    expect(boundReaders.agents).toHaveBeenCalledTimes(2)
    bound.unmount()

    const unboundReaders = createReaders()
    const unbound = mount(null, unboundReaders)
    await act(async () => await Promise.resolve())
    await act(async () => vi.advanceTimersByTimeAsync(14_000))
    expect(unboundReaders.agents).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTimeAsync(1_000))
    expect(unboundReaders.agents).toHaveBeenCalledTimes(2)
    unbound.unmount()
  })

  it("discards the late result of a replaced run and re-hydrates the new run", async () => {
    let resolveOld!: (rows: OperatorAgent[]) => void
    const readers = createReaders()
    vi.mocked(readers.agents)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve
          })
      )
      .mockResolvedValueOnce([agents[0]])
    const store = fakeStore(ready())
    const view = mount(store, readers)
    await act(async () => await Promise.resolve())
    await act(async () =>
      store.publish(
        ready({}, { runId: "run_2" } as Partial<RuntimeStatusSnapshot>)
      )
    )
    view.rerender({ run: "run_2" })
    await act(async () => await Promise.resolve())
    await act(async () => resolveOld(agents))
    expect(readers.agents).toHaveBeenCalledTimes(2)
    expect(view.result.current.agents).toEqual([agents[0]])
    view.unmount()
  })

  it("runs exactly one Go status loop for many subscribers without parallel timer loops", async () => {
    const syncStatus = vi
      .fn()
      .mockResolvedValueOnce({
        schema_version: 1,
        run_id: "run_1",
        revision: 1,
        cursor: "c1",
        mode: "full",
        changed: true,
        resync_required: false,
        targets: [agentTarget(1)],
        removed: [],
        errors: [],
      })
      .mockImplementation(() => new Promise(() => {}))
    const store = new RuntimeStatusStore(
      { syncStatus } as unknown as DesktopRuntimeClient,
      { targetId: "target_1", generation: 1, runId: "run_1" }
    )
    const first = createReaders()
    const second = createReaders()
    const view = renderHook(
      () => [
        useHomeInsights({
          targetId: "target_1",
          generation: 1,
          runId: "run_1",
          connected: true,
          readers: first,
        }),
        useHomeInsights({
          targetId: "target_1",
          generation: 1,
          runId: "run_1",
          connected: true,
          readers: second,
        }),
      ],
      { wrapper: wrapperFor(store) }
    )
    await act(async () => vi.advanceTimersByTimeAsync(0))
    await act(async () => vi.advanceTimersByTimeAsync(14_000))
    // One full read plus a single pending long poll, regardless of subscribers.
    expect(syncStatus).toHaveBeenCalledTimes(2)
    expect(first.agents).toHaveBeenCalledTimes(2)
    expect(second.agents).toHaveBeenCalledTimes(2)
    await act(async () => vi.advanceTimersByTimeAsync(15_000))
    expect(syncStatus).toHaveBeenCalledTimes(2)
    // Bound fallback is 30s, so no 15s timer runs in parallel.
    expect(first.agents).toHaveBeenCalledTimes(2)
    await act(async () => vi.advanceTimersByTimeAsync(1_000))
    expect(first.agents).toHaveBeenCalledTimes(3)
    view.unmount()
  })
})
