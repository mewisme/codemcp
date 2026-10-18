import "@testing-library/jest-dom/vitest"

import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { callIntegration } from "@/operator/integrations/model"

import { RuntimeDiagnosticsPanel } from "./runtime-diagnostics"
import {
  parseRuntimeAbout,
  parseRuntimeHealth,
  parseRuntimeInterfaces,
} from "./runtime-diagnostics-model"
import { RuntimeObservabilityPanel } from "./runtime-observability"
import { parseTelemetryDetails } from "./runtime-observability-model"

vi.mock("@/operator/integrations/model", () => ({ callIntegration: vi.fn() }))
const invoke = vi.mocked(callIntegration)
const binding = {
  connected: true,
  targetId: "target-A",
  generation: 2,
  runId: "run-A",
}
const target = {
  target_id: "target-A",
  name: "WSL",
  state: "ready",
  ownership_conflict: false,
  diagnostics: [],
  readiness: [],
} as unknown as NonNullable<
  Parameters<typeof RuntimeDiagnosticsPanel>[0]["target"]
>
const connection = {
  phase: "connected",
  control_connected: true,
  stream_connected: true,
  run_id: "run-A",
  runtime_replacements: 0,
  reconnect_attempt: 0,
} as Parameters<typeof RuntimeDiagnosticsPanel>[0]["connection"]
const snapshot = {
  source: "go-status-sync",
  phase: "ready",
  targetId: "target-A",
  runId: "run-A",
  switchGeneration: 2,
  revision: 1,
  cursor: "c",
  targets: {},
  sequence: 0,
  error: "",
} as Parameters<typeof RuntimeDiagnosticsPanel>[0]["snapshot"]

function diagnostics(connected = true) {
  return render(
    <RuntimeDiagnosticsPanel
      binding={{ ...binding, connected }}
      target={target}
      connection={connection}
      snapshot={snapshot}
      onRefresh={vi.fn()}
      onOpenComponents={vi.fn()}
      onOpenMaintenance={vi.fn()}
    />
  )
}

describe("Bound Go runtime read controls", () => {
  beforeEach(() => invoke.mockReset())
  afterEach(() => cleanup())

  it("requires explicit interaction and projects health.read, version.about and network.interfaces.list", async () => {
    const user = userEvent.setup()
    invoke.mockImplementation(async (_binding, operation) => {
      if (operation === "health.read")
        return { ok: true, private_token: "SECRET_FROM_GO" }
      if (operation === "version.about")
        return {
          version: "0.4.0-dev",
          commit: "abc123",
          runtime_running: false,
          server_uptime: "0s",
          config_root: "SECRET_FROM_GO",
        }
      if (operation === "network.interfaces.list")
        return [
          {
            name: "eth0",
            addresses: [
              { address: "192.168.1.10", scope: "lan", interface: "eth0" },
            ],
          },
        ]
      return null
    })
    diagnostics()
    expect(invoke).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Read Go health" }))
    expect(await screen.findByText("Go config health")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Read Go version" }))
    expect(await screen.findByText("0.4.0-dev")).toBeInTheDocument()
    expect(screen.getByText("Not observed")).toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "List network interfaces" })
    )
    const network = await screen.findByRole("region", {
      name: "Discovered Go network interfaces",
    })
    expect(within(network).getByText("eth0")).toBeInTheDocument()
    expect(within(network).getByText("192.168.1.10 (lan)")).toBeInTheDocument()
    expect(
      invoke.mock.calls.map(([received, operation]) => [received, operation])
    ).toEqual([
      [binding, "health.read"],
      [binding, "version.about"],
      [binding, "network.interfaces.list"],
    ])
    expect(screen.queryByText("SECRET_FROM_GO")).not.toBeInTheDocument()
  })

  it("disables runtime reads offline and rejects forged or malformed Go payloads", async () => {
    diagnostics(false)
    for (const name of [
      "Read Go health",
      "Read Go version",
      "List network interfaces",
    ])
      expect(screen.getByRole("button", { name })).toBeDisabled()
    expect(invoke).not.toHaveBeenCalled()
    expect(() => parseRuntimeHealth({ ok: "true" })).toThrow()
    expect(() =>
      parseRuntimeAbout({
        version: "0.1",
        runtime_running: "true",
        server_uptime: "0s",
      })
    ).toThrow()
    expect(() =>
      parseRuntimeInterfaces([
        {
          name: "eth0",
          addresses: [{ address: "malicious<script>", scope: "lan" }],
        },
      ])
    ).toThrow()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("discards late health.read results after target and run replacement", async () => {
    const user = userEvent.setup()
    let finish!: (payload: unknown) => void
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const view = diagnostics()
    await user.click(screen.getByRole("button", { name: "Read Go health" }))
    expect(invoke).toHaveBeenCalledWith(binding, "health.read")
    view.rerender(
      <RuntimeDiagnosticsPanel
        binding={{
          ...binding,
          targetId: "target-B",
          runId: "run-B",
          generation: 3,
        }}
        target={{ ...target!, target_id: "target-B" }}
        connection={{ ...connection, run_id: "run-B" }}
        snapshot={{
          ...snapshot,
          targetId: "target-B",
          runId: "run-B",
          switchGeneration: 3,
        }}
        onRefresh={vi.fn()}
        onOpenComponents={vi.fn()}
        onOpenMaintenance={vi.fn()}
      />
    )
    finish({ ok: true })
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Read Go health" })
      ).toBeEnabled()
    )
    expect(screen.queryByText("Go config health")).not.toBeInTheDocument()
  })

  it("exposes telemetry.show only on explicit request and never renders private endpoint or identity", async () => {
    const user = userEvent.setup()
    const telemetry = {
      persisted_enabled: true,
      effective_enabled: true,
      source: "config",
      environment_override: false,
      endpoint_available: true,
      identity_present: true,
    }
    invoke.mockImplementation(async (_binding, operation) => {
      if (operation === "telemetry.status") return telemetry
      if (operation === "telemetry.show")
        return {
          ...telemetry,
          product: "CodeMCP",
          endpoint_host: "SECRET_ENDPOINT",
          identity: "SECRET_ID",
        }
      if (operation === "notification.status")
        return { stopped: false, providers: [] }
      if (operation === "status.overview")
        return {
          telegram_enabled: false,
          telegram_configured: false,
          telegram_running: false,
          telegram_healthy: false,
          telegram_topics_enabled: false,
          telegram_topics_supported: false,
          telegram_topics_effective: false,
          telegram_topics_store_healthy: false,
          telegram_topics_repairing: false,
          logs_mini_app_enabled: false,
          logs_mini_app_available: false,
          logs_mini_app_effective: false,
          approval_notifications_ready: false,
          completion_notifications_ready: false,
        }
      return null
    })
    render(
      <RuntimeObservabilityPanel
        binding={binding}
        snapshot={snapshot}
        onOpenComponents={vi.fn()}
        onOpenConfiguration={vi.fn()}
      />
    )
    await screen.findByText("Product telemetry")
    await waitFor(() =>
      expect(
        invoke.mock.calls.some(([, op]) => op === "telemetry.status")
      ).toBe(true)
    )
    expect(invoke.mock.calls.some(([, op]) => op === "telemetry.show")).toBe(
      false
    )
    await user.click(
      screen.getByRole("button", { name: "Show telemetry details" })
    )
    const detail = await screen.findByRole("region", {
      name: "Go telemetry details",
    })
    expect(within(detail).getByText("CodeMCP")).toBeInTheDocument()
    expect(invoke).toHaveBeenCalledWith(binding, "telemetry.show")
    expect(screen.queryByText("SECRET_ENDPOINT")).not.toBeInTheDocument()
    expect(screen.queryByText("SECRET_ID")).not.toBeInTheDocument()
    expect(
      parseTelemetryDetails({
        ...telemetry,
        product: "CodeMCP",
        endpoint_host: "SECRET_ENDPOINT",
      })
    ).not.toHaveProperty("endpointHost")
  })
})
