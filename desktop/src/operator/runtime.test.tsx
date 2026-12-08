import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { RuntimeTargetView } from "@/native/runtime"
import * as integrationModel from "@/operator/integrations/model"

import { DesktopRuntimeOperatorPage } from "./runtime"

const target: RuntimeTargetView = {
  target_id: "wsl:Ubuntu-24.04",
  kind: "wsl",
  name: "WSL Ubuntu-24.04",
  platform: "linux",
  arch: "amd64",
  runtime_version: "0.0.1-dev",
  protocol_version: 1,
  config_root_id: "test",
  binary_installed: true,
  configured: true,
  running: true,
  managed: true,
  ownership_conflict: false,
  state: "ready",
  recovery: "none",
  degraded: false,
  lifecycle_operations: ["runtime.restart", "runtime.down"],
  readiness: [],
  diagnostics: [],
  selected: true,
  active: true,
}

describe("Runtime management card", () => {
  it("opens the setup wizard from Configuration without requiring a connected runtime", async () => {
    const user = userEvent.setup()
    const onOpenSetupWizard = vi.fn()
    render(
      <DesktopRuntimeOperatorPage
        target={null}
        phase="disconnected"
        initialSection="configuration"
        onRefresh={() => {}}
        onOpenSetupWizard={onOpenSetupWizard}
      />
    )
    expect(screen.getByRole("tab", { name: "Configuration" })).toHaveAttribute(
      "data-state",
      "active"
    )
    await user.click(screen.getByRole("button", { name: "Run Setup Wizard" }))
    expect(onOpenSetupWizard).toHaveBeenCalledOnce()
  })

  it("offers a dedicated diagnostics and tools pane without reading Go while offline", async () => {
    const user = userEvent.setup()
    render(
      <DesktopRuntimeOperatorPage
        target={target}
        phase="disconnected"
        onRefresh={() => {}}
      />
    )
    await user.click(screen.getByRole("tab", { name: "Diagnostics & tools" }))
    expect(
      await screen.findByRole("region", {
        name: "Runtime diagnostics and tools",
      })
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Run Go doctor" })).toBeDisabled()
    await user.click(
      screen.getByRole("button", { name: "Go component inspector" })
    )
    expect(screen.getByRole("tab", { name: "Components" })).toHaveAttribute(
      "data-state",
      "active"
    )
  })
  it("keeps telemetry, notifications, and Telegram in the runtime pane without an offline poller", async () => {
    const user = userEvent.setup()
    render(
      <DesktopRuntimeOperatorPage
        target={target}
        phase="disconnected"
        onRefresh={() => {}}
      />
    )
    const sections = screen.getByRole("tablist", {
      name: "Runtime management sections",
    })
    expect(sections).toHaveAttribute("data-variant", "line")
    await user.click(
      screen.getByRole("tab", { name: "Telemetry & notifications" })
    )
    expect(
      await screen.findByRole("region", {
        name: "Runtime telemetry and notification diagnostics",
      })
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Connect the current Go runtime/)
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Enable telemetry" })
    ).toBeDisabled()
    await user.click(
      screen.getByRole("button", { name: "Open Telegram configuration" })
    )
    expect(screen.getByRole("tab", { name: "Configuration" })).toHaveAttribute(
      "data-state",
      "active"
    )
  })
  it("summarizes readiness and reveals configuration details on demand", async () => {
    const user = userEvent.setup()
    render(
      <DesktopRuntimeOperatorPage
        target={{
          ...target,
          readiness: [
            {
              id: "admin-http",
              label: "admin-http",
              ready: true,
              configured: true,
            },
            {
              id: "telegram",
              label: "telegram",
              ready: false,
              configured: false,
            },
          ],
        }}
        phase="connected"
        onRefresh={() => {}}
      />
    )
    expect(screen.getByText("1 / 2 ready")).toBeInTheDocument()
    expect(
      screen.getByRole("progressbar", { name: "Component readiness" })
    ).toHaveAttribute("aria-valuenow", "1")
    expect(
      screen.queryByRole("columnheader", { name: "Configuration" })
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "View details" }))
    expect(
      screen.getByRole("columnheader", { name: "Configuration" })
    ).toBeInTheDocument()
    expect(screen.getAllByText("Not configured")).toHaveLength(2)
  })

  it("shows the compact target identity and keeps runtime controls accessible", async () => {
    const refresh = vi.fn()
    render(
      <DesktopRuntimeOperatorPage
        target={target}
        phase="connected"
        onRefresh={refresh}
      />
    )

    const card = document.querySelector("[data-runtime-management-card]")
    const header = card?.querySelector("[data-slot=card-header]") as HTMLElement
    expect(card).toHaveTextContent("WSL Ubuntu-24.04")
    expect(card).toHaveTextContent("linux / amd64")
    expect(card).toHaveTextContent("0.0.1-dev")
    expect(card).toHaveTextContent("Connected")
    expect(header.querySelector("[data-slot=card-action]")).not.toBeNull()
    expect(
      header.querySelector("[aria-label='Refresh runtime']")
    ).not.toBeNull()
    expect(
      header.querySelector("[aria-label='More runtime actions']")
    ).not.toBeNull()
    expect(
      screen.queryByRole("button", { name: "Restart" })
    ).not.toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Refresh runtime" }))
    expect(refresh).toHaveBeenCalledOnce()
    await user.click(
      screen.getByRole("button", { name: "More runtime actions" })
    )
    expect(
      await screen.findByRole("menuitem", { name: "Restart runtime" })
    ).toBeEnabled()
    expect(screen.getByRole("menuitem", { name: "Stop runtime" })).toBeEnabled()
    expect(
      screen.getByRole("menuitem", { name: "Retry attachment" })
    ).toHaveAttribute("aria-disabled", "true")
  })

  it("shows a target-selection fallback without enabling managed actions", () => {
    render(
      <DesktopRuntimeOperatorPage
        target={null}
        phase="disconnected"
        onRefresh={() => {}}
      />
    )
    expect(screen.getByText("No runtime selected")).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "More runtime actions" })
    ).toBeDisabled()
  })

  it("never mounts development lifecycle details with Developer Mode off", () => {
    window.localStorage.removeItem("codemcp-desktop-developer-mode-v1")
    render(
      <DesktopRuntimeOperatorPage
        target={target}
        phase="connected"
        onRefresh={() => {}}
      />
    )
    expect(document.querySelector("[data-dev-restart-lifecycle]")).toBeNull()
    expect(screen.queryByText("Development rebuild & restart")).toBeNull()
    expect(
      screen.getByRole("heading", { name: "Runtime components" })
    ).toBeInTheDocument()
  })

  it("shows only bounded Go configuration snapshot rows from the current runtime session", async () => {
    const invoke = vi
      .spyOn(integrationModel, "callIntegration")
      .mockImplementation(async (binding, operation) => {
        expect(binding).toEqual({
          connected: true,
          targetId: "wsl:Ubuntu-24.04",
          generation: 4,
          runId: "run-current",
        })
        if (operation === "config.path") {
          return {
            exists: true,
            file: "config.json",
            format: "json",
            revision: 2,
            absolute_path: "/private/root",
          }
        }
        if (operation === "config.snapshot.read") {
          return [
            {
              key: "transports.http.mcp.auth.token",
              label: "MCP access token",
              kind: "secret",
              value: "<redacted>",
              secret: true,
              configured: true,
            },
            {
              key: "integrations.codegraph.enabled",
              label: "CodeGraph enabled",
              kind: "boolean",
              value: "true",
              secret: false,
              configured: true,
            },
            ...Array.from({ length: 85 }, (_, index) => ({
              key: `runtime.fixture.${index}`,
              label: `Additional runtime setting ${index + 1}`,
              kind: "string",
              value: `value-${index}`,
              secret: false,
              configured: true,
            })),
          ]
        }
        throw new Error("Unexpected operation")
      })
    try {
      const user = userEvent.setup()
      render(
        <DesktopRuntimeOperatorPage
          target={target}
          phase="connected"
          session={{
            targetId: target.target_id,
            generation: 4,
            runId: "run-current",
          }}
          onRefresh={() => {}}
        />
      )
      await user.click(screen.getByRole("tab", { name: "Configuration" }))
      expect(
        await screen.findByText(
          /config.json · json · Present · 87 safely projected settings/
        )
      ).toBeInTheDocument()
      expect(screen.queryByText("MCP access token")).not.toBeInTheDocument()
      expect(
        screen.queryByLabelText("Safe Go configuration snapshot")
      ).not.toBeInTheDocument()
      await user.click(
        screen.getByRole("button", { name: "Show safe settings" })
      )
      const snapshot = screen.getByLabelText("Safe Go configuration snapshot")
      expect(snapshot).toHaveClass("h-56", "overflow-hidden")
      expect(screen.getByText("MCP access token")).toBeInTheDocument()
      expect(screen.getByText("<redacted>")).toBeInTheDocument()
      expect(screen.getByText("CodeGraph enabled")).toBeInTheDocument()
      expect(screen.getByText("true")).toBeInTheDocument()
      expect(
        screen.getByText("Additional runtime setting 85")
      ).toBeInTheDocument()
      await user.click(
        screen.getByRole("button", { name: "Hide safe settings" })
      )
      expect(screen.queryByText("MCP access token")).not.toBeInTheDocument()
      expect(document.body.textContent).not.toContain("/private/root")
      expect(invoke).toHaveBeenCalledWith(expect.any(Object), "config.path")
      expect(invoke).toHaveBeenCalledWith(
        expect.any(Object),
        "config.snapshot.read"
      )
    } finally {
      invoke.mockRestore()
    }
  })

  it("discards an older configuration reply after the inspected runtime changes", async () => {
    let releaseOld: (value: unknown) => void = () => {}
    const oldSource = new Promise<unknown>((resolve) => {
      releaseOld = resolve
    })
    const invoke = vi
      .spyOn(integrationModel, "callIntegration")
      .mockImplementation(async (binding, operation) => {
        if (operation === "config.snapshot.read") return []
        if (operation === "config.path") {
          if (binding.runId === "run-old") return oldSource
          return { exists: true, file: "current.json", format: "json", revision: 4 }
        }
        throw new Error("Unexpected operation")
      })
    try {
      const user = userEvent.setup()
      const page = render(
        <DesktopRuntimeOperatorPage
          target={target}
          phase="connected"
          session={{
            targetId: target.target_id,
            generation: 1,
            runId: "run-old",
          }}
          onRefresh={() => {}}
        />
      )
      await user.click(screen.getByRole("tab", { name: "Configuration" }))
      page.rerender(
        <DesktopRuntimeOperatorPage
          target={target}
          phase="connected"
          session={{
            targetId: target.target_id,
            generation: 2,
            runId: "run-current",
          }}
          onRefresh={() => {}}
        />
      )
      expect(
        await screen.findByText(/current.json · json · Present/)
      ).toBeInTheDocument()
      releaseOld({ exists: true, file: "old.json", format: "json", revision: 3 })
      expect(screen.queryByText(/old.json/)).not.toBeInTheDocument()
    } finally {
      invoke.mockRestore()
    }
  })
})
