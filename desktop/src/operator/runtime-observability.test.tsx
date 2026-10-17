import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { callIntegration } from "@/operator/integrations/model"
import type { RuntimeStatusSnapshot } from "@/runtime/status-store"

import { RuntimeObservabilityPanel } from "./runtime-observability"

vi.mock("@/operator/integrations/model", () => ({ callIntegration: vi.fn() }))
const invoke = vi.mocked(callIntegration)
const binding = {
  connected: true,
  targetId: "target",
  generation: 9,
  runId: "run9",
}
const snapshot: RuntimeStatusSnapshot = {
  source: "go-status-sync",
  phase: "ready",
  targetId: "target",
  switchGeneration: 9,
  runId: "run9",
  revision: 1,
  cursor: "cursor",
  sequence: 0,
  error: "",
  targets: {
    "service:completion-notifications": {
      id: "service:completion-notifications",
      kind: "service",
      owner: "notification.CompletionHook",
      phase: "unknown",
      health: "unknown",
      ready: false,
      enabled: true,
      configured: null,
      generation: 1,
      revision: 1,
      observed_at: "2026-10-17",
      stale: false,
      reason_code: "registration_failed",
    },
    "service:background-notifications": {
      id: "service:background-notifications",
      kind: "service",
      owner: "notification.BackgroundJobBridge",
      phase: "ready",
      health: "healthy",
      ready: true,
      enabled: true,
      configured: null,
      generation: 1,
      revision: 1,
      observed_at: "2026-10-17",
      stale: false,
    },
  },
}
const overview = {
  telegram_enabled: true,
  telegram_configured: true,
  telegram_running: true,
  telegram_healthy: false,
  telegram_topics_enabled: true,
  telegram_topics_supported: false,
  telegram_topics_effective: false,
  telegram_topics_store_healthy: false,
  telegram_topics_repairing: false,
  logs_mini_app_enabled: true,
  logs_mini_app_available: false,
  logs_mini_app_effective: false,
  approval_notifications_ready: true,
  completion_notifications_ready: false,
}
const telemetry = {
  persisted_enabled: true,
  effective_enabled: true,
  source: "config",
  environment_override: false,
  endpoint_available: true,
  identity_present: false,
}
describe("Runtime observability panel", () => {
  beforeEach(() => {
    invoke.mockReset()
    invoke.mockImplementation(async (_binding, id) => {
      if (id === "telemetry.status") return telemetry
      if (id === "notification.status")
        return {
          stopped: false,
          providers: [
            {
              provider: "shell",
              enabled: true,
              registered: true,
              available: true,
              health: "healthy",
            },
          ],
        }
      if (id === "status.overview") return overview
      if (id === "telemetry.disable")
        return {
          ...telemetry,
          persisted_enabled: false,
          effective_enabled: false,
        }
      throw new Error("Unexpected operation")
    })
  })
  it("never polls or mutates while disconnected", () => {
    render(
      <RuntimeObservabilityPanel
        binding={{ ...binding, connected: false }}
        snapshot={snapshot}
        onOpenComponents={vi.fn()}
        onOpenConfiguration={vi.fn()}
      />
    )
    expect(
      screen.getByText(/Connect the current Go runtime/)
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Disable telemetry" })
    ).toBeDisabled()
    expect(invoke).not.toHaveBeenCalled()
  })
  it("shows independent hook/bridge states and confirms telemetry mutation", async () => {
    const user = userEvent.setup()
    const configure = vi.fn()
    render(
      <RuntimeObservabilityPanel
        binding={binding}
        snapshot={snapshot}
        onOpenComponents={vi.fn()}
        onOpenConfiguration={configure}
      />
    )
    expect(
      await screen.findByText("Completion hook registration")
    ).toBeInTheDocument()
    const sources = screen.getAllByRole("group", {
      name: "Go owner component status",
    })[0]
    expect(within(sources).getByText(/registration_failed/)).toBeInTheDocument()
    expect(
      within(sources).getByText(/notification.BackgroundJobBridge/)
    ).toBeInTheDocument()
    expect(invoke.mock.calls.map((call) => call[1])).toEqual([
      "telemetry.status",
      "notification.status",
      "status.overview",
    ])
    await user.click(
      screen.getByRole("button", { name: "Open Telegram configuration" })
    )
    expect(configure).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole("button", { name: "Disable telemetry" }))
    const confirm = screen.getByRole("alertdialog")
    expect(
      invoke.mock.calls.some((call) => call[1] === "telemetry.disable")
    ).toBe(false)
    await user.click(within(confirm).getByRole("button", { name: "Confirm" }))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        binding,
        "telemetry.disable",
        {},
        true
      )
    )
  })
  it("does not use status from previous run and preserves unobserved label", async () => {
    render(
      <RuntimeObservabilityPanel
        binding={binding}
        snapshot={{ ...snapshot, runId: "previous-run" }}
        onOpenComponents={vi.fn()}
        onOpenConfiguration={vi.fn()}
      />
    )
    await screen.findByText("Completion hook registration")
    expect(screen.queryByText("registration_failed")).not.toBeInTheDocument()
    expect(screen.getAllByText("unobserved").length).toBeGreaterThan(0)
  })
  it("discards late telemetry and notification data after an actual runtime run switch", async () => {
    let releaseOld!: (value: unknown) => void
    invoke.mockImplementation((current, id) => {
      if (id === "telemetry.status" && current.runId === binding.runId)
        return new Promise((resolve) => {
          releaseOld = resolve
        })
      if (id === "telemetry.status")
        return Promise.resolve({
          ...telemetry,
          effective_enabled: false,
          persisted_enabled: false,
        })
      if (id === "notification.status")
        return Promise.resolve({ stopped: false, providers: [] })
      return Promise.resolve(overview)
    })
    const view = render(
      <RuntimeObservabilityPanel
        binding={binding}
        snapshot={snapshot}
        onOpenComponents={vi.fn()}
        onOpenConfiguration={vi.fn()}
      />
    )
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3))
    const nextBinding = { ...binding, runId: "run10", generation: 10 }
    view.rerender(
      <RuntimeObservabilityPanel
        binding={nextBinding}
        snapshot={{
          ...snapshot,
          runId: nextBinding.runId,
          switchGeneration: nextBinding.generation,
          targets: {},
        }}
        onOpenComponents={vi.fn()}
        onOpenConfiguration={vi.fn()}
      />
    )
    expect(
      await screen.findByRole("button", { name: "Enable telemetry" })
    ).toBeInTheDocument()
    await act(async () => {
      releaseOld(telemetry)
    })
    expect(
      screen.getByRole("button", { name: "Enable telemetry" })
    ).toBeEnabled()
    expect(
      screen.getByRole("button", { name: "Disable telemetry" })
    ).toBeDisabled()
    expect(
      invoke.mock.calls.filter(([current]) => current.runId === "run10")
    ).toHaveLength(3)
  })
  it("keeps Go owner evidence visible but stale through resync and rejects a different run", async () => {
    const view = render(
      <RuntimeObservabilityPanel
        binding={binding}
        snapshot={snapshot}
        onOpenComponents={vi.fn()}
        onOpenConfiguration={vi.fn()}
      />
    )
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3))
    const groups = screen.getAllByRole("group", {
      name: "Go owner component status",
    })
    expect(within(groups[0]).getByText("ready")).toBeInTheDocument()
    view.rerender(
      <RuntimeObservabilityPanel
        binding={binding}
        snapshot={{ ...snapshot, phase: "loading", targets: {}, revision: 0 }}
        onOpenComponents={vi.fn()}
        onOpenConfiguration={vi.fn()}
      />
    )
    expect(
      screen.getByText(/Showing last observed components as stale/)
    ).toBeInTheDocument()
    expect(
      within(groups[0]).getByText(/Last observed: ready/)
    ).toBeInTheDocument()
    expect(within(groups[0]).getAllByText("stale")).toHaveLength(2)
    expect(invoke).toHaveBeenCalledTimes(3)
    view.rerender(
      <RuntimeObservabilityPanel
        binding={binding}
        snapshot={{
          ...snapshot,
          phase: "loading",
          runId: "new-run",
          targets: {},
        }}
        onOpenComponents={vi.fn()}
        onOpenConfiguration={vi.fn()}
      />
    )
    expect(
      screen.queryByText(/Showing last observed components as stale/)
    ).not.toBeInTheDocument()
    expect(
      within(groups[0]).queryByText(/Last observed: ready/)
    ).not.toBeInTheDocument()
  })
})
