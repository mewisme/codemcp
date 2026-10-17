import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type {
  DesktopConnectionSnapshot,
  RuntimeTargetView,
} from "@/native/runtime"
import { callIntegration } from "@/operator/integrations/model"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"

import { RuntimeDiagnosticsPanel } from "./runtime-diagnostics"

vi.mock("@/operator/integrations/model", () => ({ callIntegration: vi.fn() }))
const invoke = vi.mocked(callIntegration)
const binding = {
  connected: true,
  targetId: "target",
  generation: 1,
  runId: "current-run",
}
const target = {
  target_id: "target",
  name: "Runtime",
  state: "ready",
  ownership_conflict: false,
  diagnostics: [],
  readiness: [
    { id: "completion", label: "Completion", configured: true, ready: false },
  ],
} as unknown as RuntimeTargetView
const connection = {
  phase: "connected",
  control_connected: true,
  stream_connected: true,
  run_id: "current-run",
  runtime_replacements: 0,
  reconnect_attempt: 0,
} as DesktopConnectionSnapshot
const snapshot = {
  source: "go-status-sync",
  phase: "ready",
  targetId: "target",
  runId: "current-run",
  switchGeneration: 1,
  revision: 2,
  cursor: "c",
  targets: {},
  sequence: 1,
  error: "",
} as RuntimeStatusSnapshot
function mount(connected: boolean, revision = snapshot) {
  return render(
    <RuntimeDiagnosticsPanel
      binding={{ ...binding, connected }}
      target={target}
      connection={connection}
      snapshot={revision}
      onOpenComponents={vi.fn()}
      onOpenMaintenance={vi.fn()}
      onRefresh={vi.fn()}
    />
  )
}
describe("Runtime diagnostics pane", () => {
  beforeEach(() => invoke.mockReset())
  it("does not read or probe the Go runtime when mounted offline", () => {
    mount(false)
    expect(screen.getByRole("button", { name: "Run Go doctor" })).toBeDisabled()
    expect(screen.getByText("completion")).toBeInTheDocument()
    expect(screen.getByText("no native failure observed")).toBeInTheDocument()
    expect(invoke).not.toHaveBeenCalled()
  })
  it("reads Go doctor only on explicit click, bound to target/run/generation", async () => {
    const user = userEvent.setup()
    invoke.mockResolvedValueOnce({
      healthy: false,
      warnings: 1,
      errors: 0,
      components: [
        {
          id: "telegram",
          domain: "runtime",
          state: "degraded",
          severity: "warning",
          summary: "hidden operator diagnostics",
        },
      ],
    })
    mount(true)
    expect(invoke).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Run Go doctor" }))
    expect(await screen.findByText("telegram")).toBeInTheDocument()
    expect(invoke).toHaveBeenCalledWith(binding, "doctor.read")
    expect(
      screen.queryByText("hidden operator diagnostics")
    ).not.toBeInTheDocument()
  })
  it("separates status revision belonging to a previous run", () => {
    mount(true, { ...snapshot, runId: "previous" })
    expect(screen.getByText("status binding stale")).toBeInTheDocument()
    expect(invoke).not.toHaveBeenCalled()
  })
})
