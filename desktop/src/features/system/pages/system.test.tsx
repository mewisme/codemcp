import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { adminApi } from "@/lib/api"
import type { RuntimeClient } from "@/lib/runtime-client"
import { RuntimeClientProvider } from "@/lib/runtime-client-provider"
import { SystemPage } from "@/features/system/pages/system"

const runtimeClient: RuntimeClient = {
  status: () => adminApi.status(),
  doctor: () => adminApi.doctor(),
  about: () => adminApi.about(),
  workspaces: () => adminApi.workspaces(),
  workspace: (id) => adminApi.workspace(id),
  tools: () => adminApi.tools(),
  settings: () => adminApi.settings("", ""),
  setSetting: (key, value, options) =>
    adminApi.setSetting(key, value, options?.action ?? "set"),
}

describe("SystemPage", () => {
  beforeEach(() => {
    vi.spyOn(adminApi, "status").mockResolvedValue({
      runtime_running: true,
      mcp_http_enabled: true,
      admin_enabled: true,
      tunnel_enabled: true,
      tunnel_configured: true,
      tunnel_running: true,
      tunnel_ready: true,
      telegram_enabled: true,
      telegram_configured: true,
      telegram_running: true,
      telegram_healthy: true,
      telegram_topics_enabled: true,
      telegram_topics_supported: true,
      telegram_topics_effective: true,
      telegram_topics_store_healthy: true,
      telegram_topics_repairing: false,
      logs_mini_app_enabled: true,
      logs_mini_app_available: true,
      logs_mini_app_effective: true,
      typesafe_enabled: true,
      typesafe_configured: true,
      typesafe_available: true,
      semantic_approval_enabled: true,
      semantic_approval_effective: true,
    })
    vi.spyOn(adminApi, "telemetry").mockResolvedValue({
      persisted_enabled: true,
      effective_enabled: true,
      source: "config",
      environment_override: false,
      endpoint_available: true,
      identity_present: true,
    })
    vi.spyOn(adminApi, "doctor").mockResolvedValue({ healthy: true })
    vi.spyOn(adminApi, "about").mockResolvedValue({ version: "test" })
    vi.spyOn(adminApi, "notificationStatus").mockResolvedValue({ ready: true })
    vi.spyOn(adminApi, "telegramSetup").mockResolvedValue(
      {} as Awaited<ReturnType<typeof adminApi.telegramSetup>>
    )
    vi.spyOn(adminApi, "runtimeAction").mockResolvedValue({})
    vi.spyOn(adminApi, "setTelemetry").mockResolvedValue({
      persisted_enabled: false,
      effective_enabled: false,
      source: "config",
      environment_override: false,
      endpoint_available: true,
      identity_present: true,
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it("uses canonical runtime and Telegram read models and actions", async () => {
    const user = userEvent.setup()
    render(
      <RuntimeClientProvider client={runtimeClient}>
        <SystemPage />
      </RuntimeClientProvider>
    )
    expect(await screen.findByText("Healthy")).toBeInTheDocument()
    expect(screen.getAllByText("Running").length).toBeGreaterThan(0)
    expect(screen.getByText("Telegram topics")).toBeInTheDocument()
    expect(screen.getByText("Activity Mini App")).toBeInTheDocument()
    expect(screen.getByText("TypeSafe")).toBeInTheDocument()
    expect(screen.getByText("Semantic approval")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Restart" }))
    await waitFor(() =>
      expect(adminApi.runtimeAction).toHaveBeenCalledWith("restart")
    )
    await user.click(screen.getByRole("button", { name: "Disable" }))
    await waitFor(() =>
      expect(adminApi.setTelemetry).toHaveBeenCalledWith(false)
    )
    expect(screen.getByText("Notifications")).toBeInTheDocument()
    const token = screen.getByPlaceholderText("Bot token")
    const userID = screen.getByPlaceholderText("Authorized user ID")
    expect(token).toHaveAttribute("type", "password")
    await user.type(token, "bot-token-fixture")
    await user.type(userID, "12345")
    await user.click(screen.getByRole("button", { name: "Configure" }))
    await waitFor(() =>
      expect(adminApi.telegramSetup).toHaveBeenCalledWith(
        "bot-token-fixture",
        12345
      )
    )
    expect(token).toHaveValue("")
  })
})
