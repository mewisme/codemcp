import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { RuntimeObservabilityPanel } from "./runtime-observability"
import { readObservability } from "./runtime-observability-model"
import { RuntimeSecurityPanel } from "./runtime-security"
import {
  exportConfiguration,
  verifyConfiguration,
} from "./runtime-security-model"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))

const native = vi.mocked(invokeDesktopRuntimeOperation)
const binding = {
  connected: true,
  targetId: "runtime-a",
  generation: 12,
  runId: "run-a",
}
const auth = {
  mcp_enabled: true,
  mcp_configured: true,
  mcp_legacy_bearer: false,
  unauthenticated_loopback: false,
  cleartext_http: false,
}
const overview = {
  telegram_enabled: true,
  telegram_configured: true,
  telegram_running: true,
  telegram_healthy: true,
  telegram_topics_enabled: true,
  telegram_topics_supported: true,
  telegram_topics_effective: true,
  telegram_topics_store_healthy: true,
  telegram_topics_repairing: false,
  logs_mini_app_enabled: false,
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
const snapshot = {
  source: "go-status-sync" as const,
  phase: "ready" as const,
  targetId: binding.targetId,
  switchGeneration: binding.generation,
  runId: binding.runId,
  revision: 1,
  cursor: "cursor",
  sequence: 0,
  error: "",
  targets: {},
}

describe("Go runtime configuration and overview UI parity", () => {
  beforeEach(() => {
    native.mockReset()
    native.mockImplementation(async (operation) => {
      if (operation === "auth.status") return auth
      if (operation === "notification.status")
        return { stopped: false, providers: [] }
      if (operation === "telemetry.status") return telemetry
      if (operation === "status.overview") return overview
      throw new Error("Unexpected native operation: " + operation)
    })
  })

  it("routes the visible verify action to Go without confirmation and exposes only bounded metadata", async () => {
    native.mockImplementation(async (operation) => {
      if (operation === "config.verify")
        return {
          Format: "json",
          Files: 3,
          secret: "DO_NOT_EXPOSE",
          diagnostics: "PRIVATE_DIAGNOSTICS",
        }
      if (operation === "auth.status") return auth
      if (operation === "notification.status")
        return { stopped: false, providers: [] }
      throw new Error("Unexpected native operation")
    })
    const user = userEvent.setup()
    render(createElement(RuntimeSecurityPanel, { binding }))
    await user.click(
      screen.getByRole("button", { name: "Verify configuration" })
    )
    await waitFor(() =>
      expect(native).toHaveBeenCalledWith(
        "config.verify",
        {},
        false,
        "runtime-a",
        12,
        "run-a"
      )
    )
    expect(
      await screen.findByText("Verified configuration: 3 files (json)")
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toContain("DO_NOT_EXPOSE")
    expect(document.body.textContent).not.toContain("PRIVATE_DIAGNOSTICS")
    native.mockResolvedValueOnce({
      format: "<PRIVATE>".repeat(20),
      files: -1,
      credentials: "LEAK",
    })
    const verified = await verifyConfiguration(binding)
    expect(verified).toEqual({
      format: "<PRIVATE>".repeat(20).slice(0, 50),
      files: null,
    })
    expect(JSON.stringify(verified)).not.toContain("LEAK")
  })

  it("requires explicit true native confirmation for the visible safe-export handler and rejects unsafe bundles", async () => {
    const safe = JSON.stringify({ secret_policy: "excluded", files: [] })
    native.mockImplementation(async (operation) => {
      if (operation === "config.export")
        return { Data: btoa(safe), sensitive_path: "/private/config" }
      if (operation === "auth.status") return auth
      if (operation === "notification.status")
        return { stopped: false, providers: [] }
      throw new Error("Unexpected native operation")
    })
    const clipboard = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined)
    try {
      const user = userEvent.setup()
      render(createElement(RuntimeSecurityPanel, { binding }))
      await user.click(screen.getByRole("button", { name: "Copy safe export" }))
      await waitFor(() =>
        expect(native).toHaveBeenCalledWith(
          "config.export",
          {},
          true,
          "runtime-a",
          12,
          "run-a"
        )
      )
      await waitFor(() => expect(clipboard).toHaveBeenCalledWith(safe))
      expect(document.body.textContent).not.toContain("/private/config")
      expect(await exportConfiguration(binding)).toBe(safe)
      native.mockResolvedValueOnce({
        Data: btoa(JSON.stringify({ secret_policy: "included", files: [] })),
      })
      await expect(exportConfiguration(binding)).rejects.toThrow(
        /secret exclusion/
      )
      expect(clipboard).toHaveBeenCalledTimes(1)
    } finally {
      clipboard.mockRestore()
    }
  })

  it("rejects disconnected and unbound config/overview calls before invoking the native operator", async () => {
    for (const invalid of [
      { ...binding, connected: false },
      { ...binding, runId: "" },
      { ...binding, targetId: "" },
      { ...binding, generation: undefined },
    ]) {
      await expect(verifyConfiguration(invalid)).rejects.toThrow(/binding/)
      await expect(exportConfiguration(invalid)).rejects.toThrow(/binding/)
      await expect(readObservability(invalid)).rejects.toThrow(/binding/)
    }
    expect(native).not.toHaveBeenCalled()
  })

  it("loads Go status.overview from the actual observability panel and strips unrelated private fields", async () => {
    native.mockImplementation(async (operation) => {
      if (operation === "status.overview")
        return {
          ...overview,
          telegram_token: "PRIVATE_TOKEN",
          runtime_error: "PRIVATE_PATH",
        }
      if (operation === "telemetry.status") return telemetry
      if (operation === "notification.status")
        return { stopped: false, providers: [] }
      throw new Error("Unexpected native operation")
    })
    render(
      createElement(RuntimeObservabilityPanel, {
        binding,
        snapshot,
        onOpenComponents: vi.fn(),
        onOpenConfiguration: vi.fn(),
      })
    )
    await waitFor(() =>
      expect(native).toHaveBeenCalledWith(
        "status.overview",
        {},
        false,
        "runtime-a",
        12,
        "run-a"
      )
    )
    expect(
      await screen.findByText("Legacy /status approval prerequisite")
    ).toBeInTheDocument()
    expect(
      screen.getByText("Legacy /status completion prerequisite")
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toContain("PRIVATE_TOKEN")
    expect(document.body.textContent).not.toContain("PRIVATE_PATH")
    const result = await readObservability(binding)
    expect(result.overview?.notifications).toEqual({
      approvalReady: true,
      completionReady: false,
    })
    expect(JSON.stringify(result)).not.toContain("PRIVATE_TOKEN")
    expect(JSON.stringify(result)).not.toContain("PRIVATE_PATH")
  })

  it("refuses stale or foreign bindings in visible UI and never reuses the previous run", async () => {
    const user = userEvent.setup()
    const panel = render(createElement(RuntimeSecurityPanel, { binding }))
    await screen.findByText("Configured")
    panel.rerender(
      createElement(RuntimeSecurityPanel, {
        binding: { ...binding, connected: false },
      })
    )
    expect(
      screen.getByRole("button", { name: "Verify configuration" })
    ).toBeDisabled()
    expect(
      screen.getByRole("button", { name: "Copy safe export" })
    ).toBeDisabled()
    const prior = native.mock.calls.length
    await user.click(
      screen.getByRole("button", { name: "Verify configuration" })
    )
    await user.click(screen.getByRole("button", { name: "Copy safe export" }))
    expect(native).toHaveBeenCalledTimes(prior)
    panel.unmount()

    const stale = {
      ...binding,
      targetId: "runtime-b",
      generation: 13,
      runId: "run-b",
    }
    const observation = render(
      createElement(RuntimeObservabilityPanel, {
        binding: stale,
        snapshot,
        onOpenComponents: vi.fn(),
        onOpenConfiguration: vi.fn(),
      })
    )
    await waitFor(() =>
      expect(native).toHaveBeenCalledWith(
        "status.overview",
        {},
        false,
        "runtime-b",
        13,
        "run-b"
      )
    )
    expect(screen.queryByText("Go owner not observed")).not.toBeInTheDocument()
    observation.rerender(
      createElement(RuntimeObservabilityPanel, {
        binding: { ...stale, connected: false },
        snapshot,
        onOpenComponents: vi.fn(),
        onOpenConfiguration: vi.fn(),
      })
    )
    const count = native.mock.calls.length
    expect(
      screen.getByRole("button", { name: "Disable telemetry" })
    ).toBeDisabled()
    expect(native).toHaveBeenCalledTimes(count)
  })
})
