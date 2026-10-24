import { cleanup, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { DesktopRuntimeBinding } from "@/runtime/runtime-client"

import { DesktopShellRoutes } from "./routes"

const spies = vi.hoisted(() => ({
  agents: vi.fn(),
  approvals: vi.fn(),
  activity: vi.fn(),
  advanced: vi.fn(),
}))

vi.mock("../operator/agents", () => ({
  DesktopAgentsPage: (props: Record<string, unknown>) => {
    spies.agents(props)
    return <div>Agents route</div>
  },
}))
vi.mock("../operator/approvals", () => ({
  DesktopApprovalsPage: (props: Record<string, unknown>) => {
    spies.approvals(props)
    return <div>Approvals route</div>
  },
}))
vi.mock("../operator/activity/route", () => ({
  DesktopActivityRoute: (props: Record<string, unknown>) => {
    spies.activity(props)
    return <div>Activity route</div>
  },
}))
vi.mock("../operator/catalog", () => ({
  DesktopOperationBrowser: (props: Record<string, unknown>) => {
    spies.advanced(props)
    return <div>Advanced route</div>
  },
}))

const binding: DesktopRuntimeBinding = {
  targetId: "target_active",
  generation: 7,
  runId: "run_active",
}

function mount(
  url: string,
  {
    phase = "connected",
    session = binding,
    activeTargetId = "target_active",
    developerModeEnabled = false,
  }: {
    phase?: string
    session?: DesktopRuntimeBinding | null
    activeTargetId?: string
    developerModeEnabled?: boolean
  } = {}
) {
  const runtime = {
    phase,
    activeTarget: { target_id: activeTargetId },
    refresh: vi.fn(),
  }
  render(
    <MemoryRouter initialEntries={[url]}>
      <DesktopShellRoutes
        activePath={url.split("?")[0]}
        layout={{ route: "/home" } as never}
        updateLayout={vi.fn()}
        runtime={runtime as never}
        boundRuntimeClient={{} as never}
        session={session ?? null}
        operatorConnection={{ phase: "connected" } as never}
        webviewObscured={false}
        overlayReady
        developerModeEnabled={developerModeEnabled}
        onWorkspaceMenuOpenChange={vi.fn()}
        settingsPage={<div>Settings route</div>}
        setupClient={{} as never}
        onSelectRuntimeTarget={vi.fn()}
      />
    </MemoryRouter>
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe("React deep link operator authorization boundary", () => {
  it.each([
    ["/agents?workspace_id=ws_allowed&resource_id=agent_one", "agents"],
    [
      "/approvals?workspace_id=ws_allowed&resource_id=approval_one",
      "approvals",
    ],
    ["/activity?workspace_id=ws_allowed&resource_id=event_one", "activity"],
  ] as const)(
    "forwards deep-link scope on %s only with the matching connected target/run",
    async (url, route) => {
      mount(url)
      await waitFor(() => expect(spies[route]).toHaveBeenCalled())
      expect(spies[route].mock.lastCall?.[0]).toMatchObject({
        targetId: "target_active",
        workspaceId: "ws_allowed",
      })
      if (route !== "activity") {
        expect(spies[route].mock.lastCall?.[0]).toMatchObject({
          focusId: url.includes("agent_one") ? "agent_one" : "approval_one",
          generation: 7,
          runId: "run_active",
          connected: true,
        })
      }
    }
  )

  it.each([
    ["disconnected", { phase: "disconnected" }],
    ["mismatched target", { activeTargetId: "target_foreign" }],
    ["absent session", { session: null }],
    ["absent run", { session: { ...binding, runId: "" } }],
    [
      "absent generation",
      { session: { targetId: binding.targetId, runId: binding.runId } },
    ],
  ])(
    "withholds deep-link focus and workspace when runtime proof is %s",
    async (_reason, options) => {
      mount(
        "/approvals?workspace_id=ws_private&resource_id=approval_private",
        options
      )
      await screen.findByText("Approvals route")
      expect(spies.approvals.mock.lastCall?.[0]).toMatchObject({
        workspaceId: undefined,
        focusId: undefined,
      })
    }
  )

  it.each([
    ["disconnected", { phase: "disconnected" }],
    ["mismatched target", { activeTargetId: "target_foreign" }],
    ["absent run", { session: { ...binding, runId: "" } }],
    [
      "absent generation",
      { session: { targetId: binding.targetId, runId: binding.runId } },
    ],
  ])(
    "withholds Activity workspace scope when runtime proof is %s",
    async (_reason, options) => {
      mount("/activity?workspace_id=ws_private", options)
      await screen.findByText("Activity route")
      expect(spies.activity.mock.lastCall?.[0]).toMatchObject({
        workspaceId: undefined,
      })
    }
  )

  it("does not promote a direct advanced URL into permission when developer mode is off", async () => {
    mount("/advanced?workspace_id=ws_private&resource_id=operation_private")
    await waitFor(() =>
      expect(screen.queryByText("Advanced route")).not.toBeInTheDocument()
    )
    expect(spies.advanced).not.toHaveBeenCalled()
  })

  it("opens the explicitly enabled developer page with the live runtime binding, not query-supplied authority", async () => {
    mount(
      "/advanced?target_id=target_foreign&run_id=run_foreign&generation=100",
      {
        developerModeEnabled: true,
      }
    )
    await screen.findByText("Advanced route")
    expect(spies.advanced.mock.lastCall?.[0]).toMatchObject({
      targetId: "target_active",
      generation: 7,
      runId: "run_active",
      connected: true,
    })
  })
})
