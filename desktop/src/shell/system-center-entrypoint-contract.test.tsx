import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import type { RuntimeTargetView } from "@/native/runtime"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"
import { RuntimeStatusContext } from "@/runtime/status-store-context"

import { DesktopSystemCenter } from "./system-center"
import type { TunnelReconnectModel } from "./use-tunnel-reconnect"

const mocks = vi.hoisted(() => ({
  restart: { phase: "idle" },
  developerProfile: { verified: false, source_dir: "", distribution: "" },
}))
vi.mock("../presentation/state", () => ({
  useDesktopPresentation: () => ({ preferences: { mode: "standard" } }),
}))
vi.mock("../lifecycle/developer-mode", () => ({
  useDesktopDeveloperMode: () => ({ profile: mocks.developerProfile }),
}))
vi.mock("../operator/use-dev-restart-status", () => ({
  useDesktopDevRestartStatus: () => ({ status: mocks.restart }),
}))
vi.mock("@/components/layout/theme-provider", () => ({
  useTheme: () => ({ theme: "system", setTheme: vi.fn() }),
}))
vi.mock("../presentation/controls", () => ({
  DesktopPresentationControls: () => <div>Display controls</div>,
}))

const target = {
  target_id: "target-one",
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

function snapshot(
  overrides: Partial<RuntimeStatusSnapshot> = {}
): RuntimeStatusSnapshot {
  return {
    source: "go-status-sync",
    phase: "ready",
    targetId: "target-one",
    switchGeneration: 3,
    runId: "run-one",
    revision: 9,
    cursor: "cursor",
    error: "",
    sequence: 9,
    targets: {
      "service:worker": {
        id: "service:worker",
        kind: "service",
        owner: "Go.Worker",
        phase: "ready",
        health: "healthy",
        ready: true,
        enabled: true,
        configured: true,
        generation: 3,
        revision: 9,
        observed_at: "2026-10-18T10:00:00Z",
        stale: false,
        operation_id: "operation-one",
        operation_step: "ready",
        actions: [],
      },
    },
    ...overrides,
  }
}

function mount(
  options: {
    developerModeEnabled?: boolean
    status?: RuntimeStatusSnapshot
    expectedRun?: string
    expectedGeneration?: number
    compact?: boolean
  } = {}
) {
  const {
    developerModeEnabled = false,
    status = snapshot(),
    expectedRun = "run-one",
    compact = false,
  } = options
  const expectedGeneration =
    "expectedGeneration" in options ? options.expectedGeneration : 3
  const onOpenRuntime = vi.fn()
  const onOpenActivity = vi.fn()
  const onOpenDeveloper = vi.fn()
  const onOpenChange = vi.fn()
  const store = {
    getSnapshot: () => status,
    subscribe: () => () => {},
  }
  render(
    <RuntimeStatusContext.Provider value={store as never}>
      <TooltipProvider>
        <DesktopSystemCenter
          phase="connected"
          target={target}
          statusRunId={expectedRun}
          statusGeneration={expectedGeneration}
          tunnel={tunnel}
          open
          onOpenChange={onOpenChange}
          compact={compact}
          developerModeEnabled={developerModeEnabled}
          onRefresh={vi.fn()}
          onOpenRuntime={onOpenRuntime}
          onOpenActivity={onOpenActivity}
          onOpenAppearance={vi.fn()}
          onOpenDeveloper={onOpenDeveloper}
        />
      </TooltipProvider>
    </RuntimeStatusContext.Provider>
  )
  return { onOpenRuntime, onOpenActivity, onOpenDeveloper, onOpenChange }
}

afterEach(() => cleanup())

describe("System Center titlebar entrypoint runtime boundaries", () => {
  it("renders authenticated Go component detail and bound Runtime navigation", () => {
    const handlers = mount()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Services" }))
    fireEvent.click(screen.getByRole("button", { name: "Inspect worker" }))
    expect(screen.getByLabelText(/Component details:/)).toHaveTextContent(
      "Go.Worker"
    )
    fireEvent.click(
      screen.getByRole("button", { name: "Open runtime management" })
    )
    expect(handlers.onOpenRuntime).toHaveBeenCalledOnce()
  })

  it("rejects a foreign-run Go component snapshot in the titlebar", () => {
    mount({ status: snapshot({ runId: "run_foreign" }) })
    expect(screen.getByText("Component health unobserved")).toBeInTheDocument()
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Services" }))
    expect(screen.queryByRole("button", { name: "Inspect worker" })).toBeNull()
  })

  it("does not expose Developer tools in normal System Center mode", () => {
    mount({ developerModeEnabled: false })
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Tools" }))
    expect(screen.queryByText("Developer tools")).toBeNull()
    cleanup()
    mount({ developerModeEnabled: true })
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Tools" }))
    expect(screen.getByText("Developer tools")).toBeInTheDocument()
  })

  it.each([false, true])(
    "keeps Go component proof and runtime navigation separate from native proof in developer mode %s",
    (developerModeEnabled) => {
      const handlers = mount({ developerModeEnabled })
      expect(
        screen.getByRole("button", { name: /^System Center:/ })
      ).toHaveAttribute("aria-expanded", "true")
      fireEvent.mouseDown(screen.getByRole("tab", { name: "Services" }))
      expect(
        screen.getByRole("button", { name: "Inspect worker" })
      ).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "Inspect worker" }))
      expect(screen.getByLabelText(/Component details:/)).toHaveTextContent(
        "Go.Worker"
      )
      fireEvent.click(
        screen.getByRole("button", { name: "Open runtime management" })
      )
      expect(handlers.onOpenChange).toHaveBeenCalledWith(false)
      expect(handlers.onOpenRuntime).toHaveBeenCalledOnce()
      expect(handlers.onOpenActivity).not.toHaveBeenCalled()
      expect(handlers.onOpenDeveloper).not.toHaveBeenCalled()
    }
  )

  it.each([
    ["target", { targetId: "target-other" }, "run-one", 3],
    ["run", {}, "run-two", 3],
    ["generation", {}, "run-one", 4],
    ["unavailable", { phase: "stale" as const }, "run-one", 3],
    ["missing run proof", {}, "", 3],
    ["missing generation proof", {}, "run-one", -1],
  ])(
    "rejects %s stale Go proof in Services, Activity and summary",
    (_name, overrides, expectedRun, expectedGeneration) => {
      mount({
        status: snapshot(overrides),
        expectedRun,
        expectedGeneration:
          expectedGeneration < 0 ? undefined : expectedGeneration,
      })
      expect(
        screen.getByText("Component health unobserved")
      ).toBeInTheDocument()
      fireEvent.click(screen.getByRole("tab", { name: "Services" }))
      expect(
        screen.queryByRole("button", { name: "Inspect worker" })
      ).toBeNull()
      fireEvent.click(screen.getByRole("tab", { name: "Activity" }))
      expect(screen.queryByText("operation-one")).toBeNull()
      expect(screen.queryByText("Go.Worker")).toBeNull()
    }
  )

  it.each([false, true])(
    "gates Developer tools behind actual developer mode %s",
    (developerModeEnabled) => {
      const handlers = mount({ developerModeEnabled })
      expect(
        screen.getByRole("button", { name: /^System Center:/ })
      ).toHaveAttribute("aria-expanded", "true")
      fireEvent.mouseDown(screen.getByRole("tab", { name: "Tools" }))
      expect(screen.queryByText("Developer tools") !== null).toBe(
        developerModeEnabled
      )
      if (developerModeEnabled) {
        fireEvent.click(
          screen.getByRole("button", { name: "Source & developer settings" })
        )
        expect(handlers.onOpenDeveloper).toHaveBeenCalledOnce()
      } else {
        expect(
          screen.queryByRole("button", { name: "Source & developer settings" })
        ).toBeNull()
        expect(handlers.onOpenDeveloper).not.toHaveBeenCalled()
      }
    }
  )
})
