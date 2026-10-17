import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { RuntimeTargetView } from "@/native/runtime"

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
})
