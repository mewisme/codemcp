import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import type { RuntimeTargetView } from "@/native/runtime"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"
import { RuntimeStatusContext } from "@/runtime/status-store-context"

import { DesktopSystemCenter } from "./system-center"
import type { TunnelReconnectModel } from "./use-tunnel-reconnect"

vi.mock("../presentation/state", () => ({
  useDesktopPresentation: () => ({ preferences: { mode: "standard" } }),
}))
vi.mock("../lifecycle/developer-mode", () => ({
  useDesktopDeveloperMode: () => ({
    profile: { verified: false, source_dir: "", distribution: "" },
  }),
}))
vi.mock("../operator/use-dev-restart-status", () => ({
  useDesktopDevRestartStatus: () => ({ status: { phase: "idle" } }),
}))
vi.mock("@/components/layout/theme-provider", () => ({
  useTheme: () => ({ theme: "system", setTheme: vi.fn() }),
}))
vi.mock("../presentation/controls", () => ({
  DesktopPresentationControls: () => <div>Display controls</div>,
}))

const target = {
  target_id: "runtime-primary",
  name: "Primary WSL",
  kind: "wsl",
  distribution: "Ubuntu",
  platform: "linux",
} as RuntimeTargetView

const tunnel: TunnelReconnectModel = {
  status: null,
  stage: null,
  events: [],
  error: "",
  available: false,
  busy: false,
  reconnect: async () => {},
}

function component(
  id: string,
  overrides: Partial<RuntimeStatusSnapshot["targets"][string]> = {}
): RuntimeStatusSnapshot["targets"][string] {
  return {
    id,
    kind: "service",
    owner: `Go.${id}`,
    phase: "ready",
    health: "healthy",
    ready: true,
    enabled: true,
    configured: true,
    generation: 2,
    revision: 18,
    observed_at: "2026-10-18T10:00:00Z",
    stale: false,
    actions: [],
    ...overrides,
  }
}

function snapshot(
  overrides: Partial<RuntimeStatusSnapshot> = {}
): RuntimeStatusSnapshot {
  return {
    source: "go-status-sync",
    phase: "ready",
    targetId: "runtime-primary",
    switchGeneration: 7,
    runId: "run-primary",
    revision: 18,
    cursor: "cursor-18",
    error: "",
    sequence: 18,
    targets: {
      "service:ready": component("service:ready", {
        operation_id: "operation-ready",
        operation_step: "ready",
      }),
      "service:disabled": component("service:disabled", {
        enabled: false,
        phase: "disabled",
        health: "disabled",
        ready: false,
      }),
      "integration:unsupported": component("integration:unsupported", {
        kind: "integration",
        phase: "unsupported",
        health: "unsupported",
        ready: false,
      }),
      "service:unknown": component("service:unknown", {
        phase: "unknown",
        health: "unknown",
        ready: false,
        configured: null,
      }),
      "runtime:main": component("runtime:main", { kind: "runtime" }),
    },
    ...overrides,
  }
}

function mount(
  status: RuntimeStatusSnapshot,
  expected: { runId?: string; generation?: number } = {
    runId: "run-primary",
    generation: 7,
  }
) {
  const onOpenRuntime = vi.fn()
  const onOpenActivity = vi.fn()
  const store = {
    getSnapshot: () => status,
    subscribe: () => () => {},
  }
  const view = render(
    <RuntimeStatusContext.Provider value={store as never}>
      <TooltipProvider>
        <DesktopSystemCenter
          phase="connected"
          target={target}
          statusRunId={expected.runId}
          statusGeneration={expected.generation}
          tunnel={tunnel}
          open
          onOpenChange={vi.fn()}
          developerModeEnabled={false}
          onRefresh={vi.fn()}
          onOpenRuntime={onOpenRuntime}
          onOpenActivity={onOpenActivity}
          onOpenAppearance={vi.fn()}
          onOpenDeveloper={vi.fn()}
        />
      </TooltipProvider>
    </RuntimeStatusContext.Provider>
  )
  return { ...view, onOpenRuntime, onOpenActivity }
}

afterEach(() => cleanup())

describe("System Center authenticated component regressions", () => {
  it("counts only ready service/integration components, preserving disabled, unsupported and unknown as non-ready", () => {
    mount(snapshot())
    expect(screen.getByText("1 / 4 verified ready")).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Services" }))
    const list = screen
      .getByRole("dialog")
      .querySelector("[data-system-center-component-list]")
    expect(list).not.toBeNull()
    const rows = within(list as HTMLElement).getAllByRole("button", {
      name: /^Inspect /,
    })
    expect(rows).toHaveLength(4)
    expect(
      rows.map((row) => row.getAttribute("data-system-center-component"))
    ).toEqual([
      "integration:unsupported",
      "service:disabled",
      "service:ready",
      "service:unknown",
    ])
    expect(within(rows[0]).getAllByText("unsupported")).toHaveLength(2)
    expect(within(rows[1]).getAllByText("disabled")).toHaveLength(2)
    expect(within(rows[3]).getAllByText("unknown")).toHaveLength(2)
    fireEvent.click(rows[1])
    expect(
      screen.getByLabelText("Component details: disabled")
    ).toHaveTextContent("disabled")
    expect(
      screen.queryByRole("button", { name: /restart disabled/i })
    ).toBeNull()
  })

  it.each([
    [
      "wrong target",
      { targetId: "runtime-foreign" },
      { runId: "run-primary", generation: 7 },
    ],
    [
      "wrong run",
      { runId: "run-foreign" },
      { runId: "run-primary", generation: 7 },
    ],
    [
      "wrong generation",
      { switchGeneration: 8 },
      { runId: "run-primary", generation: 7 },
    ],
    ["missing expected run", {}, { runId: "", generation: 7 }],
    ["missing expected generation", {}, { runId: "run-primary" }],
    [
      "stale snapshot",
      { phase: "stale" as const },
      { runId: "run-primary", generation: 7 },
    ],
  ])(
    "fails closed for %s across summary, services and Go operation receipts",
    (_case, overrides, expected) => {
      const view = mount(snapshot(overrides), expected)
      expect(
        screen.getByText("Component health unobserved")
      ).toBeInTheDocument()
      fireEvent.mouseDown(screen.getByRole("tab", { name: "Services" }))
      expect(
        view.container.querySelectorAll("[data-system-center-component]")
      ).toHaveLength(0)
      expect(
        screen.getByText(/Waiting for an authenticated Go runtime snapshot/)
      ).toBeInTheDocument()
      fireEvent.mouseDown(screen.getByRole("tab", { name: "Activity" }))
      expect(screen.queryByText(/operation-ready/)).toBeNull()
      expect(
        view.container.querySelector('[data-operation-source="go"]')
      ).toBeNull()
    }
  )

  it("does not equate a connected native launcher with authenticated Go component proof", () => {
    const view = mount(snapshot({ targets: {} }))
    expect(screen.getByText("0 / 0 verified ready")).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Services" }))
    expect(
      screen.getByText("No runtime components available.")
    ).toBeInTheDocument()
    expect(
      view.container.querySelectorAll("[data-system-center-component]")
    ).toHaveLength(0)
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Activity" }))
    expect(screen.queryByLabelText("Operation Center receipts")).toBeNull()
  })
})
