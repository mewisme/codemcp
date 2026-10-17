import { render, screen, waitFor } from "@testing-library/react"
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
function mount(
  connected: boolean,
  revision = snapshot,
  currentBinding = binding,
  currentConnection = connection
) {
  return render(
    <RuntimeDiagnosticsPanel
      binding={{ ...currentBinding, connected }}
      target={target}
      connection={currentConnection}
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
  it("loads the Go tool inventory on demand without showing native tool schemas", async () => {
    const user = userEvent.setup()
    const active = {
      connected: true,
      targetId: "target-new",
      runId: "run-new",
      generation: 6,
    }
    invoke.mockResolvedValueOnce([
      {
        name: "safe_tool",
        title: "Safe inventory tool",
        description: "Read-only operator capability",
        inputSchema: { api_key: "SECRET_SCHEMA" },
        outputSchema: { token: "SECRET_SCHEMA" },
      },
    ])
    mount(
      true,
      { ...snapshot, targetId: active.targetId, runId: active.runId },
      active
    )
    expect(invoke).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Load Go tools" }))
    expect(await screen.findByText("Safe inventory tool")).toBeInTheDocument()
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      active,
      "tools.inventory.read"
    )
    expect(screen.queryByText("SECRET_SCHEMA")).not.toBeInTheDocument()
  })
  it("separates status revision belonging to a previous run", () => {
    mount(true, { ...snapshot, runId: "previous" })
    expect(screen.getByText("status binding stale")).toBeInTheDocument()
    expect(invoke).not.toHaveBeenCalled()
  })

  it.each([
    [
      "Run Go doctor",
      "doctor.read",
      { healthy: true, warnings: 0, errors: 0, components: [] },
      "Reported healthy",
    ],
    [
      "Load Go tools",
      "tools.inventory.read",
      [
        {
          name: "safe_tool",
          title: "Safe tool",
          description: "Safe description",
          inputSchema: { secret: "DO_NOT_RENDER" },
        },
      ],
      "Safe tool",
    ],
    [
      "List runtime services",
      "runtime.service.list",
      {
        pid: 99,
        services: ["approval", "invalid service\n"],
        secret: "DO_NOT_RENDER",
      },
      "approval",
    ],
  ] as const)(
    "reads %s only when clicked using the latest target/run/generation",
    async (label, operation, payload, visible) => {
      const user = userEvent.setup()
      invoke.mockResolvedValueOnce(payload)
      const active = {
        connected: true,
        targetId: "target-B",
        runId: "run-B",
        generation: 8,
      }
      const view = mount(
        true,
        { ...snapshot, targetId: "target-B", runId: "run-B" },
        active
      )
      expect(invoke).not.toHaveBeenCalled()
      await user.click(screen.getByRole("button", { name: label }))
      expect(await screen.findByText(visible)).toBeInTheDocument()
      expect(invoke).toHaveBeenCalledExactlyOnceWith(active, operation)
      expect(screen.queryByText("DO_NOT_RENDER")).not.toBeInTheDocument()
      if (operation === "runtime.service.list")
        expect(screen.queryByText("invalid service")).not.toBeInTheDocument()
      view.unmount()
    }
  )

  it.each([
    ["Run Go doctor", "doctor.read"],
    ["Load Go tools", "tools.inventory.read"],
    ["List runtime services", "runtime.service.list"],
  ] as const)("fails safely when %s rejects", async (label, operation) => {
    const user = userEvent.setup()
    invoke.mockRejectedValueOnce(new Error("PRIVATE_BACKEND_ERROR"))
    mount(true)
    await user.click(screen.getByRole("button", { name: label }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "refused this diagnostic operation or returned an invalid response"
    )
    expect(screen.queryByText("PRIVATE_BACKEND_ERROR")).not.toBeInTheDocument()
    expect(invoke).toHaveBeenCalledExactlyOnceWith(binding, operation)
    expect(screen.getByRole("button", { name: label })).toBeEnabled()
  })

  it("disables all Go reads when disconnected or the run is unbound", () => {
    const view = mount(false)
    for (const label of [
      "Run Go doctor",
      "Load Go tools",
      "List runtime services",
    ])
      expect(screen.getByRole("button", { name: label })).toBeDisabled()
    view.unmount()
    mount(true, snapshot, { ...binding, runId: "" })
    for (const label of [
      "Run Go doctor",
      "Load Go tools",
      "List runtime services",
    ])
      expect(screen.getByRole("button", { name: label })).toBeDisabled()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("reports disconnected control, stream and stale owner binding without probing", () => {
    mount(true, { ...snapshot, targetId: "old-target" }, binding, {
      ...connection,
      control_connected: false,
      stream_connected: false,
    })
    expect(screen.getByText("status binding stale")).toBeInTheDocument()
    expect(screen.getAllByText("Disconnected")).toHaveLength(2)
    expect(invoke).not.toHaveBeenCalled()
  })

  it("discards a read result from an obsolete run after rebinding", async () => {
    let finish!: (value: unknown) => void
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const user = userEvent.setup()
    const view = mount(true)
    await user.click(screen.getByRole("button", { name: "Run Go doctor" }))
    expect(invoke).toHaveBeenCalledExactlyOnceWith(binding, "doctor.read")
    view.rerender(
      <RuntimeDiagnosticsPanel
        binding={{ ...binding, runId: "new-run", generation: 2 }}
        target={target}
        connection={{ ...connection, run_id: "new-run" }}
        snapshot={{ ...snapshot, runId: "new-run" }}
        onOpenComponents={vi.fn()}
        onOpenMaintenance={vi.fn()}
        onRefresh={vi.fn()}
      />
    )
    finish({
      healthy: false,
      warnings: 1,
      errors: 0,
      components: [{ id: "obsolete", state: "degraded", severity: "warning" }],
    })
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Run Go doctor" })
      ).toBeEnabled()
    )
    expect(screen.queryByText("obsolete")).not.toBeInTheDocument()
    expect(invoke).toHaveBeenCalledTimes(1)
  })
})
