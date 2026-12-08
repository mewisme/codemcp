import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { ThemeProvider } from "@/components/layout/theme-provider"
import type { SettingResult } from "@/lib/api-types"
import type { RuntimeClient } from "@/lib/runtime-client"
import { RuntimeClientProvider } from "@/lib/runtime-client-provider"
import {
  DesktopRuntimeClient,
  type DesktopRuntimeInvoke,
} from "@/runtime/runtime-client"

import { DesktopApp } from "./app"
import * as desktopNative from "./native"
import { DEFAULT_CANVAS_BACKGROUND } from "./presentation/model"
import type { DesktopSetupClient } from "./setup/client"
import type { LauncherOnboardingState, SetupInventory } from "./setup/types"

const nativeOverlayFixture = vi.hoisted(() => ({ native: false }))
const nativeWindowFixture = vi.hoisted(() => ({
  isMaximized: vi.fn(async () => false),
  isFocused: vi.fn(async () => true),
  onFocusChanged: vi.fn(async () => () => {}),
  onResized: vi.fn(async () => () => {}),
  close: vi.fn(async () => {}),
  minimize: vi.fn(async () => {}),
  toggleMaximize: vi.fn(async () => {}),
  startDragging: vi.fn(async () => {}),
  startResizeDragging: vi.fn(async () => {}),
}))

vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/core")>()
  return {
    ...actual,
    isTauri: () => nativeOverlayFixture.native,
    invoke: (...args: Parameters<typeof actual.invoke>) =>
      args[0] === "desktop_host_platform"
        ? Promise.resolve("windows")
        : actual.invoke(...args),
  }
})

vi.mock("@tauri-apps/api/window", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/window")>()),
  getCurrentWindow: () => nativeWindowFixture,
}))

describe("DesktopApp setup gate", () => {
  it("rejects a direct Advanced deep link while Developer Mode is disabled", async () => {
    window.localStorage.clear()
    window.location.hash = "#/advanced"
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")
    await waitFor(() => expect(window.location.hash).toBe("#/runtime"))
    expect(
      within(screen.getByLabelText("CodeMCP Desktop navigation")).queryByRole(
        "button",
        { name: "Advanced" }
      )
    ).not.toBeInTheDocument()
  })
  beforeEach(() => {
    nativeOverlayFixture.native = false
    window.localStorage.clear()
    window.location.hash = ""
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    })
    Element.prototype.scrollIntoView = vi.fn()
  })

  it("keeps Runtime Components inside the pane-owned viewport instead of page scrolling", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "Runtime" }))

    const layout = await waitFor(() => {
      const layout = document.querySelector("[data-runtime-component-layout]")
      expect(layout).toBeInTheDocument()
      return layout
    })
    expect(layout).toHaveClass("h-full", "min-h-0", "overflow-hidden")
    expect(layout?.closest("[data-desktop-pane-viewport]")).toBeInTheDocument()
    expect(layout?.closest("[data-desktop-page-scroll]")).toBeNull()
    expect(layout?.querySelector("[data-runtime-overview-scroll]")).toHaveClass(
      "min-h-0",
      "shrink-0"
    )
    expect(layout?.querySelector("[data-runtime-components-card]")).toHaveClass(
      "h-[28rem]",
      "shrink-0",
      "overflow-hidden"
    )
    expect(layout?.querySelector("[data-component-list-scroll]")).toBeNull()
    expect(
      screen.getByText(/Go component inventory and readiness unobserved/)
    ).toBeInTheDocument()
  })

  it("keeps one full-width status bar beneath the sidebar and page across routes", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))

    await screen.findByLabelText("CodeMCP Desktop navigation")
    const statusBar = document.querySelector<HTMLElement>(
      "[data-desktop-statusbar]"
    )
    const sidebar = screen.getByLabelText("CodeMCP Desktop navigation")

    expect(statusBar).toHaveClass("h-7", "w-full", "shrink-0")
    expect(statusBar?.closest("[data-slot=sidebar-wrapper]")).toBeNull()
    expect(statusBar?.previousElementSibling).toContainElement(sidebar)
    expect(statusBar?.parentElement?.firstElementChild).toHaveAttribute(
      "data-desktop-titlebar"
    )
    expect(
      await within(statusBar!).findByText("Runtime Connected")
    ).toBeVisible()
    expect(statusBar).toHaveTextContent("Native CodeMCP")

    await user.click(screen.getByRole("button", { name: "Agents" }))
    expect(document.querySelectorAll("[data-desktop-statusbar]")).toHaveLength(
      1
    )
    expect(
      document.querySelector("[data-desktop-statusbar-runtime]")
    ).toHaveAttribute("data-runtime-phase", "connected")
  })

  it("uses a closer top-right toast only on native WebView pages", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")

    act(() => {
      toast.info("Desktop toast position", {
        id: "desktop-toast-position-test",
        duration: Infinity,
      })
    })

    const toaster = () =>
      document.querySelector<HTMLElement>("[data-sonner-toaster]")
    await waitFor(() =>
      expect(toaster()).toHaveAttribute("data-x-position", "center")
    )
    expect(toaster()?.style.getPropertyValue("--offset-top")).toBe(
      "calc(2.25rem + 3.5rem + 0.5rem)"
    )

    await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
    await screen.findByText("Native ChatGPT surface unavailable")
    await waitFor(() =>
      expect(toaster()).toHaveAttribute("data-x-position", "right")
    )
    expect(toaster()?.style.getPropertyValue("--offset-top")).toBe(
      "calc(2.25rem + 0.5rem)"
    )

    await user.click(screen.getByRole("button", { name: "Agents" }))
    await waitFor(() =>
      expect(toaster()).toHaveAttribute("data-x-position", "center")
    )
    expect(toaster()?.style.getPropertyValue("--offset-top")).toBe(
      "calc(2.25rem + 3.5rem + 0.5rem)"
    )
    expect(document.querySelectorAll("[data-sonner-toaster]")).toHaveLength(1)
    act(() => toast.dismiss("desktop-toast-position-test"))
  })

  it("shows first-run setup until onboarding is completed", async () => {
    const client = setupClient(false)

    renderDesktop(client)

    expect(
      document.querySelector("[data-desktop-titlebar]")
    ).toBeInTheDocument()
    expect(screen.getByRole("group", { name: "Window controls" })).toBeVisible()
    expect(
      await screen.findByText("Choose a runtime target")
    ).toBeInTheDocument()
    expect(
      screen.queryByLabelText("CodeMCP Desktop navigation")
    ).not.toBeInTheDocument()
  })

  it("does not replace an unreadable saved setup with first-run state", async () => {
    const client = setupClient(true)
    const originalRead = client.readOnboarding
    let reads = 0
    client.readOnboarding = async () => {
      if (++reads === 1) throw new Error("launcher state unavailable")
      return originalRead()
    }

    const user = userEvent.setup()
    renderDesktop(client)
    expect(
      await screen.findByText(/Unable to read saved Desktop setup/)
    ).toHaveTextContent("launcher state unavailable")
    expect(screen.queryByLabelText("Setup steps")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Retry setup state" }))
    expect(
      await screen.findByLabelText("CodeMCP Desktop navigation")
    ).toBeInTheDocument()
  })

  it("opens Runtime Configuration with the canonical inventory after completion", async () => {
    const client = setupClient(true)
    const user = userEvent.setup()

    renderDesktop(client)

    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "Settings" }))
    expect(
      await screen.findByRole("tablist", { name: "Settings sections" })
    ).toHaveAttribute("data-variant", "line")
    expect(screen.queryByRole("tab", { name: "Setup" })).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Runtime" }))
    await user.click(await screen.findByRole("tab", { name: "Configuration" }))

    await waitFor(() =>
      expect(
        document.querySelector("[data-desktop-titlebar-page-label]")
      ).toHaveTextContent("Runtime")
    )
    expect(document.querySelector("[data-desktop-page-title]")).toBeNull()
    const toolbar = document.querySelector("[data-desktop-canvas-header]")
    expect(toolbar).not.toHaveTextContent("Runtime")
    expect(toolbar?.querySelector("[data-slot='breadcrumb']")).toBeNull()
    expect(toolbar?.querySelector("[data-slot='separator']")).toHaveClass(
      "h-5!",
      "self-center!"
    )
    expect(
      screen.queryByRole("heading", { name: "Setup" })
    ).not.toBeInTheDocument()
    expect(screen.getByRole("tab", { name: "Configuration" })).toHaveAttribute(
      "data-state",
      "active"
    )
    expect(await screen.findByText("Runtime target")).toBeInTheDocument()
    expect(screen.getByText("CodeMCP runtime")).toBeInTheDocument()
    expect(screen.getByText("Cloudflare Quick Tunnel")).toBeInTheDocument()
  })

  it("reopens setup from Runtime and closes without rewriting completed onboarding", async () => {
    const client = setupClient(true)
    const persist = vi.spyOn(client, "saveOnboarding")
    const user = userEvent.setup()
    renderDesktop(client)

    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "Runtime" }))
    await user.click(await screen.findByRole("tab", { name: "Configuration" }))
    await user.click(screen.getByRole("button", { name: "Run Setup Wizard" }))

    expect(
      (await screen.findAllByLabelText("Setup steps")).length
    ).toBeGreaterThan(0)
    await user.click(screen.getByRole("button", { name: "Close" }))
    expect(
      await screen.findByRole("tab", { name: "Configuration" })
    ).toHaveAttribute("data-state", "active")
    expect(persist).not.toHaveBeenCalled()
    expect((await client.readOnboarding()).completed).toBe(true)
  })

  it("keeps one session-bound Setup client while navigating between Desktop pages", async () => {
    const client = setupClient(true)
    const bindings: Array<{
      targetId: string
      generation?: number
      runId?: string
    }> = []
    client.withRuntimeSession = (binding) => {
      bindings.push(binding)
      return client
    }
    const user = userEvent.setup()
    renderDesktop(client)

    await screen.findByLabelText("CodeMCP Desktop navigation")
    await screen.findByRole("button", { name: "OpenAI Workspace" })
    const active = {
      targetId: "target_0123456789abcdef",
      generation: 1,
      runId: "run_fixture",
    }
    expect(bindings.at(-1)).toEqual(active)
    const initialBindings = bindings.length

    await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
    await screen.findByText("Native ChatGPT surface unavailable")
    await user.click(screen.getByRole("button", { name: "Runtime" }))
    await user.click(await screen.findByRole("tab", { name: "Configuration" }))
    await screen.findByText("Runtime target")
    await user.click(screen.getByRole("button", { name: "Settings" }))
    await waitFor(() =>
      expect(
        document.querySelector("[data-desktop-titlebar-page-label]")
      ).toHaveTextContent("Appearance")
    )

    // Route changes do not create or switch a runtime session.
    expect(bindings).toHaveLength(initialBindings)
    expect(bindings.at(-1)).toEqual(active)
  })

  it("loads generic Runtime configuration as read-only through the bound native session", async () => {
    const client = setupClient(true)
    let items = configSettingsFixture()
    const calls: Array<{
      operation: string
      target?: string
      generation?: number
      run?: string
    }> = []
    const invoke: DesktopRuntimeInvoke = async (
      operation,
      input,
      _confirmed,
      target,
      generation,
      run
    ) => {
      calls.push({ operation, target, generation, run })
      if (operation === "config.list") return structuredClone(items) as never
      if (operation === "config.set") {
        const update = input as { Key: string; Value: string }
        items = items.map((item) =>
          item.Spec.Key === update.Key ? { ...item, Value: update.Value } : item
        )
        return structuredClone(
          items.find((item) => item.Spec.Key === update.Key)
        ) as never
      }
      throw new Error("Unexpected operation " + operation)
    }
    const runtime = new DesktopRuntimeClient(invoke)
    client.withRuntimeSession = (binding) => {
      const bound = runtime.withBinding(binding)
      return {
        ...client,
        settings: () => bound.settings({ includeCatalog: true }),
        setSetting: (key, value, options) =>
          bound.setSetting(key, value, options),
      }
    }
    const user = userEvent.setup()
    renderDesktop(client)

    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
    await screen.findByText("Native ChatGPT surface unavailable")
    await user.click(screen.getByRole("button", { name: "Runtime" }))
    await user.click(await screen.findByRole("tab", { name: "Configuration" }))
    await screen.findByText("MCP HTTP port")
    expect(
      screen.queryByRole("textbox", { name: "Value" })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Save" })
    ).not.toBeInTheDocument()

    expect(calls.some((call) => call.operation === "config.list")).toBe(true)
    expect(calls.some((call) => call.operation === "config.set")).toBe(false)
    expect(
      calls.every(
        (call) =>
          call.target === "target_0123456789abcdef" &&
          call.generation === 1 &&
          call.run === "run_fixture"
      )
    ).toBe(true)
  })

  it("does not invoke Runtime configuration while a native session has no run ID", async () => {
    const client = setupClient(true)
    const targets = client.targets.bind(client)
    client.targets = async () => {
      const next = await targets()
      delete next.connection.run_id
      return next
    }
    const settings = vi.spyOn(client, "settings")
    const user = userEvent.setup()
    renderDesktop(client)

    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "Runtime" }))
    await user.click(await screen.findByRole("tab", { name: "Configuration" }))
    expect(screen.getByRole("status")).toHaveTextContent(
      "Configuration is unavailable"
    )
    expect(settings).not.toHaveBeenCalled()
  })

  it("places runtime configuration only in Runtime and keeps Settings desktop-only", async () => {
    const client = setupClient(true)
    const inspect = vi.spyOn(client, "inspect")
    const user = userEvent.setup()
    renderDesktop(client)

    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "Settings" }))
    expect(screen.queryByRole("tab", { name: "Setup" })).not.toBeInTheDocument()
    expect(inspect).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Runtime" }))
    expect(
      screen.getByRole("tablist", { name: "Runtime management sections" })
    ).toBeInTheDocument()
    await user.click(await screen.findByRole("tab", { name: "Configuration" }))
    await screen.findByText("Runtime target")
    expect(inspect).toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Settings" }))
    expect(screen.queryByRole("tab", { name: "Setup" })).not.toBeInTheDocument()
  })

  it("groups native notifications under Desktop subtabs without changing their settings", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))

    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "Settings" }))

    const primaryTabs = screen.getByRole("tablist", {
      name: "Settings sections",
    })
    expect(
      within(primaryTabs).queryByRole("tab", { name: "Notifications" })
    ).not.toBeInTheDocument()

    await user.click(within(primaryTabs).getByRole("tab", { name: "Desktop" }))
    const desktopTabs = screen.getByRole("tablist", {
      name: "Desktop sections",
    })
    expect(within(desktopTabs).getAllByRole("tab")).toHaveLength(2)
    const generalTab = within(desktopTabs).getByRole("tab", { name: "General" })
    const notificationsTab = within(desktopTabs).getByRole("tab", {
      name: "Notifications",
    })
    expect(generalTab).toHaveAttribute("data-state", "active")
    expect(generalTab.querySelector("svg")).toBeNull()
    expect(notificationsTab.querySelector("svg")).toBeNull()
    const generalCard = screen
      .getByText("Desktop preferences")
      .closest('[data-slot="card"]')
    expect(generalCard).not.toBeNull()
    expect(
      within(generalCard as HTMLElement).getByRole("button", {
        name: "Build number",
      })
    ).toBeVisible()
    expect(
      within(generalCard as HTMLElement).getByRole("button", {
        name: "Hide to tray",
      })
    ).toBeInTheDocument()
    expect(
      within(generalCard as HTMLElement).getByRole("button", {
        name: "Quit Desktop",
      })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Build number" })
    ).not.toHaveAttribute("title")

    await user.click(
      within(desktopTabs).getByRole("tab", { name: "Notifications" })
    )

    expect(
      within(desktopTabs).getByRole("tab", { name: "Notifications" })
    ).toHaveAttribute("data-state", "active")
    expect(
      screen.queryByRole("button", { name: "Build number" })
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole("switch", {
        name: "Enable Desktop system notifications",
      })
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Shell and Telegram channels are managed separately/)
    ).toBeInTheDocument()

    await user.click(within(desktopTabs).getByRole("tab", { name: "General" }))
    expect(screen.getByRole("button", { name: "Build number" })).toBeVisible()
    expect(
      screen.queryByRole("switch", {
        name: "Enable Desktop system notifications",
      })
    ).not.toBeInTheDocument()
  })

  it("unlocks Developer Mode in Settings but keeps source/profile controls under Runtime", async () => {
    const client = setupClient(true)
    const setSetting = vi.spyOn(client, "setSetting")
    const user = userEvent.setup()
    const { unmount } = renderDesktop(client)

    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "Settings" }))
    await user.click(screen.getByRole("tab", { name: "Desktop" }))
    expect(
      screen.queryByRole("tab", { name: "Developer" })
    ).not.toBeInTheDocument()
    expect(screen.queryByText("Developer options")).not.toBeInTheDocument()

    const buildNumber = screen.getByRole("button", { name: "Build number" })
    for (let click = 0; click < 6; click++) {
      await user.click(buildNumber)
      expect(screen.queryByText("Developer options")).not.toBeInTheDocument()
      expect(
        screen.queryByText("Developer mode unlocked")
      ).not.toBeInTheDocument()
    }

    await user.click(buildNumber)
    expect(
      await screen.findByRole("button", { name: "Disable Developer Mode" })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("tab", { name: "Developer" })
    ).not.toBeInTheDocument()
    expect(
      await screen.findByText("Developer mode unlocked")
    ).toBeInTheDocument()
    expect(setSetting).not.toHaveBeenCalled()

    await user.click(screen.getByRole("tab", { name: "Notifications" }))
    expect(screen.queryByText("Developer options")).not.toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "General" }))
    expect(screen.queryByText("Developer options")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Runtime" }))
    await user.click(screen.getByRole("tab", { name: "Developer" }))
    expect(await screen.findByText("Developer options")).toBeInTheDocument()

    unmount()
    const remounted = renderDesktop(client)
    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "Settings" }))
    await user.click(screen.getByRole("tab", { name: "Desktop" }))
    expect(screen.queryByText("Developer options")).not.toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Disable Developer Mode" })
    ).toBeVisible()
    expect(
      screen.queryByRole("tab", { name: "Developer" })
    ).not.toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Disable Developer Mode" })
    )
    expect(screen.queryByText("Developer options")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Build number" })).toBeVisible()
    expect(setSetting).not.toHaveBeenCalled()

    remounted.unmount()
    renderDesktop(client)
    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "Settings" }))
    await user.click(screen.getByRole("tab", { name: "Desktop" }))
    expect(screen.queryByText("Developer options")).not.toBeInTheDocument()
  })

  it("opens the dedicated Prompts, Skills, and classified resources route from navigation", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "Prompts" }))
    const tabs = await screen.findByRole("tablist", {
      name: "Authored resources",
    })
    expect(within(tabs).getByRole("tab", { name: "Prompts" })).toHaveAttribute(
      "data-state",
      "active"
    )
    await user.click(within(tabs).getByRole("tab", { name: "Skills" }))
    expect(
      await screen.findByRole("region", { name: "Skill Manager" })
    ).toBeInTheDocument()
    await user.click(
      within(tabs).getByRole("tab", { name: "Rules, Memory & Plans" })
    )
    expect(
      screen.getByText(/agent-only tools cannot be promoted/)
    ).toBeInTheDocument()
  })

  it("opens the conventional LLM management route with provider, models and credential sections", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "LLM Providers" }))
    expect(
      await screen.findByRole("region", { name: "LLM providers" })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Add provider" })
    ).toBeInTheDocument()
    expect(
      document.querySelector("[data-desktop-titlebar-page-label]")
    ).toHaveTextContent("LLM Providers")
  })

  it("renders the Desktop control center and routes between shell areas", async () => {
    const client = setupClient(true)
    const user = userEvent.setup()

    renderDesktop(client)

    expect(
      document.querySelector("[data-desktop-titlebar]")
    ).toBeInTheDocument()
    expect(
      await screen.findByRole(
        "button",
        { name: "Open active agents" },
        { timeout: 5000 }
      )
    ).toBeInTheDocument()
    expect(document.querySelector("[data-desktop-home-columns]")).toHaveClass(
      "grid"
    )
    expect(document.getElementById("desktop-home-layout")).toBeNull()
    expect(document.querySelector("[data-desktop-page-title]")).toBeNull()
    expect(
      document.querySelector("[data-desktop-titlebar-page-label]")
    ).toHaveTextContent("Home")
    expect(screen.getByText("Current work")).toBeInTheDocument()
    expect(screen.getByText("Project access")).toBeInTheDocument()
    expect(screen.queryByText("Running work")).not.toBeInTheDocument()
    expect(screen.queryByText("Runtime health")).not.toBeInTheDocument()
    expect(await screen.findByText("ws_test")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
    expect(
      await screen.findByText("Native ChatGPT surface unavailable")
    ).toBeInTheDocument()
    expect(
      document.querySelector("[data-desktop-header-page-controls]")
    ).toContainElement(screen.getByRole("button", { name: /OpenAI Tunnel:/ }))
    expect(
      document
        .querySelector("[data-desktop-header-page-controls]")
        ?.closest("[data-slot='scroll-area']")
    ).toBeInTheDocument()
    expect(
      document.querySelector("[data-desktop-header-page-actions]")
    ).toContainElement(screen.getByRole("button", { name: "Browse Prompts" }))
    expect(
      document.querySelector("[data-desktop-header-actions-layout]")
    ).not.toContainElement(
      screen.getByRole("button", { name: /OpenAI Tunnel:/ })
    )
    expect(
      document.querySelector("[data-desktop-header-actions-layout]")
    ).toContainElement(screen.getByRole("button", { name: /^System Center:/ }))

    await user.click(screen.getByRole("button", { name: "Agents" }))
    expect(
      screen.queryByRole("button", { name: /OpenAI Tunnel:/ })
    ).not.toBeInTheDocument()
    expect(
      document.querySelector("[data-desktop-titlebar-page-label]")
    ).toHaveTextContent("Agents")
    expect(document.querySelector("[data-desktop-page-title]")).toBeNull()
    expect(
      await screen.findByRole("button", { name: "Refresh agents" })
    ).toBeInTheDocument()
    expect(
      document.querySelector(
        "[data-desktop-header-page-actions] [data-desktop-page-actions]"
      )
    ).toContainElement(screen.getByRole("button", { name: "Refresh agents" }))
    expect(
      screen.queryByRole("heading", { name: "Agents" })
    ).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Activity" }))
    expect(
      await screen.findByRole("button", { name: "Refresh activity" })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("heading", { name: "Activity & logs" })
    ).not.toBeInTheDocument()

    expect(
      JSON.parse(
        window.localStorage.getItem("codemcp-desktop-layout-v1") ?? "{}"
      )
    ).toMatchObject({ route: "/activity" })
  })

  it("opens the Desktop Command Center from the titlebar", async () => {
    const client = setupClient(true)
    const user = userEvent.setup()

    renderDesktop(client)
    await screen.findByRole(
      "button",
      { name: "Open active agents" },
      { timeout: 5000 }
    )

    const jump = screen.getByRole("button", { name: /Jump to/i })
    expect(jump.closest("[data-desktop-titlebar]")).toBeInTheDocument()
    expect(jump).toHaveTextContent("CodeMCP Desktop")
    expect(jump).toHaveTextContent("Ctrl K")
    expect(
      screen.queryByRole("combobox", { name: "Active runtime target" })
    ).toBeNull()
    expect(
      document.querySelector("[data-desktop-system-center-trigger]")
    ).toHaveAttribute("aria-label", expect.stringMatching(/^System Center:/))
    await user.click(jump)
    expect(
      await screen.findByPlaceholderText(
        "Search commands, pages, and settings..."
      )
    ).toBeInTheDocument()
  })

  it("opens the Desktop Command Center from Ctrl+K", async () => {
    const client = setupClient(true)
    const user = userEvent.setup()

    renderDesktop(client)
    await screen.findByRole(
      "button",
      { name: "Open active agents" },
      { timeout: 5000 }
    )

    await user.keyboard("{Control>}k{/Control}")

    expect(
      await screen.findByPlaceholderText(
        "Search commands, pages, and settings..."
      )
    ).toBeInTheDocument()
  })

  it("waits for WebView parking confirmation before mounting the OpenAI Command Center", async () => {
    nativeOverlayFixture.native = true
    let parked!: () => void
    const parkPending = new Promise<void>((resolve) => {
      parked = resolve
    })
    let openAIRouteShown = false
    const routeGate = vi
      .spyOn(desktopNative, "setDesktopSurfaceRouteActive")
      .mockImplementation((active) => {
        if (active) {
          openAIRouteShown = true
          return Promise.resolve()
        }
        return openAIRouteShown ? parkPending : Promise.resolve()
      })
    try {
      const user = userEvent.setup()
      renderDesktop(setupClient(true))
      await screen.findByLabelText("CodeMCP Desktop navigation")
      await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
      await screen.findByText("Native ChatGPT surface unavailable")
      expect(openAIRouteShown).toBe(true)
      await user.click(screen.getByRole("button", { name: /Jump to/i }))
      expect(
        screen.queryByPlaceholderText("Search commands, pages, and settings...")
      ).toBeNull()
      parked()
      expect(
        await screen.findByPlaceholderText(
          "Search commands, pages, and settings..."
        )
      ).toBeInTheDocument()
    } finally {
      parked()
      routeGate.mockRestore()
    }
  })

  it("retries a transient native parking failure before showing a Desktop overlay", async () => {
    nativeOverlayFixture.native = true
    let routeActivated = false
    let attempts = 0
    const routeGate = vi
      .spyOn(desktopNative, "setDesktopSurfaceRouteActive")
      .mockImplementation(async (active) => {
        if (active) routeActivated = true
        if (!active && routeActivated && ++attempts === 1)
          throw new Error("Desktop profile cleanup is busy")
      })
    const errorToast = vi.spyOn(toast, "error")
    try {
      const user = userEvent.setup()
      renderDesktop(setupClient(true))
      await screen.findByLabelText("CodeMCP Desktop navigation")
      await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
      await screen.findByText("Native ChatGPT surface unavailable")
      await user.click(screen.getByRole("button", { name: /Jump to/i }))

      expect(
        screen.queryByPlaceholderText("Search commands, pages, and settings...")
      ).toBeNull()
      expect(
        await screen.findByPlaceholderText(
          "Search commands, pages, and settings..."
        )
      ).toBeInTheDocument()
      expect(attempts).toBe(2)
      expect(errorToast).not.toHaveBeenCalledWith(
        "Unable to move ChatGPT behind the Desktop dialog.",
        expect.anything()
      )
    } finally {
      routeGate.mockRestore()
      errorToast.mockRestore()
    }
  })

  it("keeps the Desktop overlay gated after repeated native parking failures", async () => {
    nativeOverlayFixture.native = true
    let routeActivated = false
    let failedAttempts = 0
    const routeGate = vi
      .spyOn(desktopNative, "setDesktopSurfaceRouteActive")
      .mockImplementation(async (active) => {
        if (active) routeActivated = true
        if (!active && routeActivated) {
          failedAttempts++
          throw new Error("native controller is still onscreen")
        }
      })
    const errorToast = vi.spyOn(toast, "error")
    try {
      const user = userEvent.setup()
      renderDesktop(setupClient(true))
      await screen.findByLabelText("CodeMCP Desktop navigation")
      await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
      await screen.findByText("Native ChatGPT surface unavailable")
      await user.click(screen.getByRole("button", { name: /Jump to/i }))
      await waitFor(() => expect(failedAttempts).toBe(3))
      expect(
        screen.queryByPlaceholderText("Search commands, pages, and settings...")
      ).toBeNull()
      expect(errorToast).toHaveBeenCalledWith(
        "Unable to move ChatGPT behind the Desktop dialog.",
        { description: "Error: native controller is still onscreen" }
      )
    } finally {
      routeGate.mockRestore()
      errorToast.mockRestore()
    }
  })

  it("parks native ChatGPT before showing System Center and restores its route after closing", async () => {
    nativeOverlayFixture.native = true
    let routeActivated = false
    let releasePark!: () => void
    const parkPending = new Promise<void>((resolve) => {
      releasePark = resolve
    })
    const routeGate = vi
      .spyOn(desktopNative, "setDesktopSurfaceRouteActive")
      .mockImplementation(async (active) => {
        if (active) routeActivated = true
        if (!active && routeActivated) await parkPending
      })
    try {
      const user = userEvent.setup()
      renderDesktop(setupClient(true))
      await screen.findByLabelText("CodeMCP Desktop navigation")
      await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
      await screen.findByText("Native ChatGPT surface unavailable")

      const trigger = screen.getByRole("button", { name: /^System Center:/ })
      await user.click(trigger)
      expect(document.querySelector("[data-desktop-system-center]")).toBeNull()
      releasePark()
      await waitFor(() =>
        expect(
          document.querySelector("[data-desktop-system-center]")
        ).toBeInTheDocument()
      )
      await user.keyboard("{Escape}")
      await waitFor(() => expect(routeGate).toHaveBeenLastCalledWith(true))
    } finally {
      releasePark()
      routeGate.mockRestore()
    }
  })

  it("groups quick appearance controls with labeled theme choices and a settings shortcut", async () => {
    const client = setupClient(true)
    const user = userEvent.setup()
    renderDesktop(client)
    await screen.findByRole(
      "button",
      { name: "Open active agents" },
      { timeout: 5000 }
    )

    await user.click(screen.getByRole("button", { name: /^System Center:/ }))
    await user.click(screen.getByRole("tab", { name: "Tools" }))
    const popover = document.querySelector("[data-desktop-system-center]")
    expect(popover).toBeInTheDocument()
    expect(popover).toHaveClass("p-0", "gap-0")
    expect(popover).toHaveClass("w-[25rem]")
    // Constrain the entire popover; only the tab body may scroll. The
    // Services list must never paint under the pinned footer when crowded.
    expect(popover).toHaveClass("flex-col", "overflow-hidden")
    expect(popover?.className).toContain(
      "--radix-popover-content-available-height"
    )
    expect(popover?.querySelector("[data-slot='tabs']")).toHaveClass(
      "min-h-0",
      "overflow-hidden"
    )
    const scrollBody = popover?.querySelector(
      "[data-desktop-system-center-scroll]"
    )
    expect(scrollBody).toHaveClass("min-h-0", "flex-1", "overflow-hidden")
    expect(
      scrollBody?.querySelector("[data-slot='scroll-area-viewport']")
    ).toBeInTheDocument()
    expect(
      popover?.querySelector("[data-desktop-system-center-footer]")
    ).toHaveClass("shrink-0", "bg-popover")
    expect(
      screen.getByRole("radiogroup", { name: "Desktop display mode" })
    ).toHaveClass("grid", "w-full", "grid-cols-2")
    expect(
      screen.getByRole("radiogroup", { name: "Desktop theme" })
    ).toHaveClass("grid", "w-full", "grid-cols-3")
    expect(
      screen.getByRole("radio", { name: "Light theme" })
    ).toHaveTextContent("Light")
    expect(
      screen.getByRole("radio", { name: "System theme" })
    ).toHaveTextContent("System")
    expect(
      document.querySelector("[data-desktop-notifications-page]")
    ).not.toBeInTheDocument()
    await user.click(
      screen.getByRole("button", {
        name: "Desktop notification quick settings",
      })
    )
    expect(
      await screen.findByRole("switch", {
        name: "Enable Desktop system notifications",
      })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Copy safe system summary" })
    ).toBeEnabled()
    await user.click(
      screen.getByRole("button", { name: "Appearance settings" })
    )
    expect(screen.getByRole("tab", { name: "Appearance" })).toBeInTheDocument()
  })

  it("keeps all four System Center tab bodies inside one bounded ScrollArea with a pinned footer", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: /^System Center:/ }))

    const popover = document.querySelector("[data-desktop-system-center]")
    const tabs = popover?.querySelector("[data-slot='tabs']")
    const scroll = popover?.querySelector("[data-desktop-system-center-scroll]")
    const viewport = scroll?.querySelector("[data-slot='scroll-area-viewport']")
    const footer = popover?.querySelector("[data-desktop-system-center-footer]")
    expect(popover).toHaveClass("flex", "flex-col", "overflow-hidden")
    expect(popover?.className).toContain("h-[min(36rem")
    expect(tabs).toHaveClass("flex-1", "min-h-0", "overflow-hidden")
    expect(scroll).toHaveClass(
      "h-0",
      "min-h-0",
      "w-full",
      "flex-1",
      "overflow-hidden"
    )
    expect(viewport).toBeInTheDocument()
    expect(footer).toHaveClass("shrink-0")
    expect(footer?.closest("[data-slot='scroll-area']")).toBeNull()
    const tabList = popover?.querySelector("[data-slot='tabs-list']")
    expect(tabList?.closest("[data-slot='scroll-area']")).toBeNull()

    for (const [label, value] of [
      ["Services", "services"],
      ["Activity", "activity"],
      ["Tools", "tools"],
      ["Overview", "overview"],
    ]) {
      if (viewport instanceof HTMLElement) viewport.scrollTop = 120
      await user.click(screen.getByRole("tab", { name: label }))
      expect(viewport).toHaveProperty("scrollTop", 0)
      const panel = popover?.querySelector(
        `[data-slot='tabs-content'][data-state='active'][data-orientation='horizontal']`
      )
      expect(panel).toHaveAttribute("data-state", "active")
      expect(panel).toHaveAttribute("data-slot", "tabs-content")
      expect(panel).toHaveAttribute("id", expect.stringContaining(value))
      expect(viewport).toContainElement(panel as HTMLElement)
      expect(panel).toHaveClass("min-w-0")
      expect(
        popover?.querySelector("[data-desktop-system-center-footer]")
      ).toBe(footer)
      expect(
        popover?.querySelectorAll("[data-slot='scroll-area']")
      ).toHaveLength(1)
    }
  })

  it("opens the full canonical Activity journal from the source-tagged Operation Center", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: /^System Center:/ }))
    await user.click(screen.getByRole("tab", { name: "Activity" }))
    expect(screen.getByText("Operation Center")).toBeInTheDocument()
    expect(screen.getByText(/no automatic retries/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Full activity" }))
    expect(
      document.querySelector("[data-desktop-system-center]")
    ).not.toBeInTheDocument()
    expect(
      await screen.findByRole("tab", { name: "Tool calls" })
    ).toBeInTheDocument()
    expect(screen.getByRole("tab", { name: "Activity" })).toHaveAttribute(
      "data-state",
      "active"
    )
  })

  it("keeps four System Center destinations and gates Developer tools inside Tools", async () => {
    window.localStorage.setItem("codemcp-desktop-developer-mode-v1", "true")
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")

    await user.click(screen.getByRole("button", { name: /^System Center:/ }))
    const popover = document.querySelector("[data-desktop-system-center]")
    expect(popover).toHaveClass("w-[32rem]", "max-w-[calc(100vw-1rem)]")

    const tabList = await screen.findByRole("tablist", {
      name: "System Center sections",
    })
    expect(tabList).toHaveClass("w-full", "flex-wrap", "h-auto!")
    expect(tabList.closest("[data-slot='scroll-area']")).toBeNull()
    for (const label of ["Overview", "Services", "Activity", "Tools"]) {
      expect(within(tabList).getByRole("tab", { name: label })).toBeVisible()
    }

    expect(within(tabList).queryByRole("tab", { name: "Developer" })).toBeNull()
    await user.click(within(tabList).getByRole("tab", { name: "Tools" }))
    expect(await screen.findByText("WSL development source")).toBeVisible()
    expect(
      popover?.querySelector("[data-desktop-system-center-scroll]")
    ).toHaveClass("min-h-0", "flex-1")
  })

  it("switches System Center to a bounded Dialog in a narrow or short window", async () => {
    const original = window.matchMedia
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("max-width: 580px"),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    })
    try {
      const user = userEvent.setup()
      renderDesktop(setupClient(true))
      await screen.findByLabelText("CodeMCP Desktop navigation")
      const trigger = screen.getByRole("button", { name: /^System Center:/ })
      await user.click(trigger)
      const dialog = screen.getByRole("dialog", { name: "System Center" })
      expect(dialog).toHaveAttribute("data-desktop-system-center")
      expect(dialog).toHaveClass("min-h-0", "overflow-hidden")
      expect(
        dialog.querySelector("[data-desktop-system-center-scroll]")
      ).toHaveClass("min-h-0", "flex-1", "overflow-hidden")
      expect(
        dialog.querySelector("[data-desktop-system-center-footer]")
      ).toHaveClass("shrink-0")
      expect(within(dialog).getAllByRole("tab")).toHaveLength(4)
      await user.keyboard("{Escape}")
      await waitFor(() => expect(trigger).toHaveFocus())
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: original,
      })
    }
  })

  it("supports keyboard navigation across four System Center sections and restores trigger focus", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")

    const trigger = screen.getByRole("button", { name: /^System Center:/ })
    await user.click(trigger)
    const sections = screen.getByRole("tablist", {
      name: "System Center sections",
    })
    const tabs = within(sections).getAllByRole("tab")
    expect(tabs.map((item) => item.textContent)).toEqual([
      "Overview",
      "Services",
      "Activity",
      "Tools",
    ])
    expect(tabs[0]).toHaveAttribute("aria-selected", "true")
    tabs[0].focus()
    await user.keyboard("{ArrowRight}")
    expect(tabs[1]).toHaveFocus()
    expect(tabs[1]).toHaveAttribute("aria-selected", "true")
    await user.keyboard("{End}")
    expect(tabs[3]).toHaveAttribute("aria-selected", "true")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(document.querySelector("[data-desktop-system-center]")).toBeNull()
  })

  it("keeps one permanent sidebar trigger and a clickable collapsed logo", async () => {
    const client = setupClient(true)
    const user = userEvent.setup()
    renderDesktop(client)
    await screen.findByLabelText("CodeMCP Desktop navigation")
    const appButton = screen.getByRole("button", { name: "CodeMCP Desktop" })
    const runtimeButton = screen.getByRole("button", { name: "Runtime status" })
    const headerTrigger = document.querySelector(
      "[data-desktop-sidebar-trigger='header']"
    )
    expect(headerTrigger).toBeInTheDocument()
    expect(
      document.querySelector("[data-desktop-sidebar-trigger='sidebar']")
    ).toBeNull()
    expect(document.querySelector("[data-slot='sidebar-header']")).toHaveClass(
      "h-14",
      "shrink-0",
      "flex-row",
      "items-center"
    )
    expect(document.querySelector("[data-desktop-canvas-header]")).toHaveClass(
      "h-14"
    )
    await user.click(headerTrigger as HTMLElement)
    expect(document.querySelector("[data-slot='sidebar']")).toHaveAttribute(
      "data-collapsible",
      "icon"
    )
    expect(headerTrigger).toBeVisible()
    expect(
      document.querySelector(
        "[data-desktop-canvas-header] [data-slot='separator']"
      )
    ).toBeVisible()
    expect(appButton).toBeVisible()
    expect(appButton.closest("[data-slot='sidebar-menu']")).not.toHaveClass(
      "group-data-[collapsible=icon]:hidden"
    )
    await user.click(headerTrigger as HTMLElement)
    expect(document.querySelector("[data-slot='sidebar']")).toHaveAttribute(
      "data-state",
      "expanded"
    )
    expect(headerTrigger).toBeVisible()
    await user.click(headerTrigger as HTMLElement)
    expect(appButton).toHaveClass("h-10")
    expect(appButton.closest("[data-slot='sidebar-menu']")).not.toHaveClass(
      "group-data-[collapsible=icon]:hidden"
    )
    expect(appButton.querySelector("img")).toHaveClass("size-9")
    expect(runtimeButton).toHaveClass(
      "group-data-[collapsible=icon]:mx-auto",
      "group-data-[collapsible=icon]:size-9!"
    )
    expect(runtimeButton.querySelector("span")).toHaveClass(
      "group-data-[collapsible=icon]:hidden"
    )
    await user.click(runtimeButton)
    expect(
      document.querySelector("[data-desktop-titlebar-page-label]")
    ).toHaveTextContent("Runtime")
    expect(document.querySelector("[data-desktop-page-title]")).toBeNull()
  })

  it("moves the same shell actions into the titlebar, tracks the current page, and restores Header mode", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")

    await user.click(screen.getByRole("button", { name: "Settings" }))
    await user.click(await screen.findByRole("radio", { name: "Titlebar" }))

    const titlebar = document.querySelector(
      "[data-desktop-titlebar]"
    ) as HTMLElement
    expect(titlebar).toHaveAttribute("data-header-layout", "titlebar")
    expect(titlebar).toHaveClass("h-9")
    expect(document.querySelector("[data-desktop-canvas-header]")).toBeNull()
    expect(document.querySelector("[data-desktop-page-title]")).toBeNull()
    expect(
      within(titlebar).getByRole("button", { name: "Toggle Sidebar" })
    ).toBeVisible()
    expect(
      within(titlebar).getByRole("button", { name: "Toggle Sidebar" })
    ).toHaveClass("size-7!")
    expect(
      within(titlebar).getByRole("button", { name: /^System Center:/ })
    ).toBeVisible()
    expect(
      within(titlebar).getByRole("button", { name: /^System Center:/ })
    ).toHaveAttribute("data-status-tone", "neutral")
    expect(
      within(titlebar).getByRole("button", { name: /^System Center:/ })
    ).toHaveAttribute("data-size", "icon-sm")
    expect(
      within(titlebar)
        .getByRole("button", { name: /^System Center:/ })
        .querySelector("[data-slot='badge']")
    ).toBeNull()
    expect(
      titlebar.querySelector('[data-desktop-header-actions-layout="titlebar"]')
    ).toHaveClass("gap-1")
    expect(
      within(titlebar).getAllByRole("button", { name: /^System Center:/ })
    ).toHaveLength(1)
    expect(
      within(titlebar).getByRole("button", { name: "Jump to" })
    ).toHaveTextContent(/CodeMCP Desktop\s*\/\s*Appearance/)
    expect(
      document.querySelectorAll("[data-desktop-system-center-trigger]")
    ).toHaveLength(1)

    await user.click(screen.getByRole("button", { name: "Agents" }))
    expect(
      within(titlebar).getByRole("button", { name: "Jump to" })
    ).toHaveTextContent(/CodeMCP Desktop\s*\/\s*Agents/)
    const refreshAgents = await within(titlebar).findByRole("button", {
      name: "Refresh agents",
    })
    expect(refreshAgents).toBeVisible()
    expect(refreshAgents).toHaveAttribute("data-size", "icon-sm")
    expect(
      refreshAgents.closest("[data-desktop-page-actions]")
    ).toHaveAttribute("data-desktop-page-actions-layout", "titlebar")
    expect(
      titlebar.querySelector("[data-desktop-page-actions-separator]")
    ).toBeInTheDocument()
    await user.hover(refreshAgents)
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Refresh agents"
    )
    await user.unhover(refreshAgents)
    const trigger = within(titlebar).getByRole("button", {
      name: "Toggle Sidebar",
    })
    await user.click(trigger)
    expect(document.querySelector("[data-slot='sidebar']")).toHaveAttribute(
      "data-collapsible",
      "icon"
    )
    const logo = screen.getByRole("button", { name: "CodeMCP Desktop" })
    expect(logo).toBeVisible()
    await user.click(logo)
    expect(
      within(titlebar).getByRole("button", { name: "Jump to" })
    ).toHaveTextContent(/CodeMCP Desktop\s*\/\s*Home/)
    expect(
      within(titlebar).getByRole("button", { name: "Refresh overview" })
    ).toBeVisible()
    await user.click(within(titlebar).getByRole("button", { name: "Jump to" }))
    expect(
      await screen.findByRole("dialog", { name: "CodeMCP Command Center" })
    ).toBeVisible()
    await user.keyboard("{Escape}")

    await user.click(screen.getByRole("button", { name: "Settings" }))
    await user.click(screen.getByRole("radio", { name: "Header" }))
    expect(titlebar).toHaveAttribute("data-header-layout", "header")
    expect(titlebar).toHaveClass("h-9")
    expect(
      document.querySelector("[data-desktop-canvas-header]")
    ).toBeInTheDocument()
    expect(document.querySelector("[data-desktop-page-title]")).toBeNull()
    expect(
      within(titlebar).getByRole("button", { name: "Jump to" })
    ).toHaveTextContent(/CodeMCP Desktop\s*\/\s*Appearance/)
    expect(
      document.querySelector("[data-desktop-titlebar-page-actions]")
    ).toBeNull()
    expect(
      document.querySelector("[data-desktop-sidebar-trigger='titlebar']")
    ).toBeNull()
    expect(
      document.querySelector("[data-desktop-sidebar-trigger='header']")
    ).toBeVisible()
    expect(
      document.querySelectorAll("[data-desktop-system-center-trigger]")
    ).toHaveLength(1)
    expect(
      JSON.parse(
        window.localStorage.getItem("codemcp-desktop-presentation-v1") ?? "{}"
      )
    ).toMatchObject({ headerLayout: "header" })
  })

  it("keeps compact page actions accessible on Workspace and OpenAI routes", async () => {
    window.localStorage.setItem(
      "codemcp-desktop-presentation-v1",
      JSON.stringify({ headerLayout: "titlebar" })
    )
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")
    const titlebar = document.querySelector(
      "[data-desktop-titlebar]"
    ) as HTMLElement

    await user.click(screen.getByRole("button", { name: "Workspaces" }))
    const workspaceAction = await within(titlebar).findByRole("button", {
      name: "Register workspace",
    })
    expect(workspaceAction).toBeVisible()
    expect(workspaceAction).toHaveAttribute("data-size", "icon-sm")
    await user.hover(workspaceAction)
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Register workspace"
    )
    await user.unhover(workspaceAction)

    await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
    expect(document.querySelector("[data-desktop-page-title]")).toBeNull()
    const promptWorkspace = await within(titlebar).findByRole("button", {
      name: "Browse Prompts",
    })
    const tunnel = within(titlebar).getByRole("button", {
      name: /OpenAI Tunnel:/,
    })
    expect(tunnel.closest("[data-titlebar-left-group]")).toBeInTheDocument()
    expect(tunnel.closest("[data-titlebar-right-group]")).toBeNull()
    expect(
      promptWorkspace.closest("[data-titlebar-left-group]")
    ).toBeInTheDocument()
    expect(
      within(titlebar)
        .getByRole("button", { name: /^System Center:/ })
        .closest("[data-titlebar-right-group]")
    ).toBeInTheDocument()
    expect(promptWorkspace).toHaveAttribute("data-size", "icon-sm")
    expect(promptWorkspace).toHaveAttribute("data-variant", "ghost")
    expect(
      await within(titlebar).findByRole("button", {
        name: "Refresh OpenAI workspace",
      })
    ).toBeVisible()
    const details = await within(titlebar).findByRole("button", {
      name: "OpenAI workspace details and actions",
    })
    expect(details).toHaveAttribute("data-size", "icon-sm")
    await user.hover(details)
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "OpenAI workspace details and actions"
    )
    await user.unhover(details)
  })

  it("opens a searchable Prompt scope dialog with a ScrollArea from the titlebar", async () => {
    nativeOverlayFixture.native = true
    let routeActivated = false
    let releasePark!: () => void
    const parkPending = new Promise<void>((resolve) => {
      releasePark = resolve
    })
    const routeGate = vi
      .spyOn(desktopNative, "setDesktopSurfaceRouteActive")
      .mockImplementation(async (active) => {
        if (active) routeActivated = true
        if (!active && routeActivated) await parkPending
      })
    try {
      window.localStorage.setItem(
        "codemcp-desktop-presentation-v1",
        JSON.stringify({ headerLayout: "titlebar" })
      )
      const user = userEvent.setup()
      renderDesktop(setupClient(true))
      await screen.findByLabelText("CodeMCP Desktop navigation")
      await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
      const titlebar = document.querySelector(
        "[data-desktop-titlebar]"
      ) as HTMLElement

      await user.click(
        await within(titlebar).findByRole("button", {
          name: "Browse Prompts",
        })
      )
      await waitFor(() => expect(routeGate).toHaveBeenCalledWith(false))
      expect(screen.queryByRole("dialog", { name: "Insert Prompt" })).toBeNull()
      releasePark()
      const dialog = await screen.findByRole("dialog", {
        name: "Insert Prompt",
      })
      expect(
        within(dialog).getByRole("button", { name: "Global Prompts" })
      ).toBeInTheDocument()
      expect(
        within(dialog).getByRole("button", { name: "Global Prompts" })
      ).toHaveAttribute("aria-pressed", "true")
      expect(
        dialog.querySelector("[data-slot='scroll-area']")
      ).toBeInTheDocument()
      expect(
        dialog.querySelector("[data-slot='scroll-area-viewport']")
      ).toBeInTheDocument()
      expect(dialog).not.toHaveClass("overflow-y-auto")

      await user.type(
        within(dialog).getByRole("textbox", {
          name: "Search Prompt workspaces",
        }),
        "missing-workspace"
      )
      expect(
        within(dialog).getByText("No matching workspaces")
      ).toBeInTheDocument()
      await user.keyboard("{Escape}")
      expect(
        screen.queryByRole("dialog", { name: "Insert Prompt" })
      ).not.toBeInTheDocument()
      await waitFor(() => expect(routeGate).toHaveBeenLastCalledWith(true))
    } finally {
      releasePark()
      routeGate.mockRestore()
    }
  })

  it("keeps text-button sizes unchanged when page actions remain in Header mode", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")

    await user.click(screen.getByRole("button", { name: "Workspaces" }))
    const register = await screen.findByRole("button", { name: "Register" })
    expect(register).toHaveAttribute("data-size", "sm")
    expect(register).toHaveAttribute("data-variant", "default")

    await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
    const prompt = await screen.findByRole("button", {
      name: "Browse Prompts",
    })
    expect(prompt).toHaveAttribute("data-size", "sm")
    expect(prompt).toHaveAttribute("data-variant", "outline")
  })

  it.each([
    { name: "Toggle Sidebar", tooltip: "Toggle sidebar" },
    { name: /^System Center:/, tooltip: "System Center" },
  ])(
    "shows the $tooltip tooltip on the titlebar",
    async ({ name, tooltip }) => {
      window.localStorage.setItem(
        "codemcp-desktop-presentation-v1",
        JSON.stringify({ headerLayout: "titlebar" })
      )
      const user = userEvent.setup()
      renderDesktop(setupClient(true))
      await screen.findByLabelText("CodeMCP Desktop navigation")
      const titlebar = document.querySelector(
        "[data-desktop-titlebar]"
      ) as HTMLElement
      const control = within(titlebar).getByRole("button", { name })
      await user.hover(control)
      expect(await screen.findByRole("tooltip")).toHaveTextContent(tooltip)
      if (tooltip === "System Center") {
        await user.click(control)
        expect(
          await screen.findByText("Desktop & selected runtime")
        ).toBeVisible()
        await user.click(screen.getByRole("tab", { name: "Tools" }))
        expect(
          screen.getByRole("button", { name: "Appearance settings" })
        ).toBeVisible()
      }
    }
  )

  it("keeps the default Sidebar tooltip on OpenAI when navigation is collapsed", async () => {
    const user = userEvent.setup()
    renderDesktop(setupClient(true))
    await screen.findByLabelText("CodeMCP Desktop navigation")
    await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
    await screen.findByText("Native ChatGPT surface unavailable")
    await user.click(
      document.querySelector(
        "[data-desktop-sidebar-trigger='header']"
      ) as HTMLElement
    )
    const agents = screen.getByRole("button", { name: "Agents" })
    await user.hover(agents)
    const header = document.querySelector(
      "[data-desktop-canvas-header]"
    ) as HTMLElement
    expect(within(header).queryByRole("status")).toBeNull()
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Agents")
    expect(
      document.querySelector('[data-slot="tooltip-content"]')
    ).toHaveAttribute("data-side", "right")
    await user.unhover(agents)
  })

  it("keeps Canvas mode and background across all Desktop routes without capturing native ChatGPT", async () => {
    const client = setupClient(true)
    const user = userEvent.setup()
    const gpuProbe = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(null)
    try {
      renderDesktop(client)
      await screen.findByLabelText("CodeMCP Desktop navigation")
      await user.click(screen.getByRole("button", { name: "Settings" }))
      await user.click(await screen.findByRole("radio", { name: "Canvas" }))

      expect(
        document.querySelector("[data-desktop-canvas-shell]")
      ).toHaveAttribute("data-canvas-effect", "none")
      expect(document.body).toHaveAttribute(
        "data-desktop-presentation-mode",
        "canvas"
      )
      expect(document.querySelector("[data-desktop-titlebar]")).toHaveClass(
        "bg-background/95"
      )
      const statusBar = document.querySelector("[data-desktop-statusbar]")
      expect(statusBar).toHaveClass("bg-background/95")
      expect(statusBar).not.toHaveAttribute("data-canvas-mode")
      expect(statusBar).not.toHaveAttribute("style")
      expect(
        document.body.style.getPropertyValue("--desktop-canvas-surface-opacity")
      ).toBe("76%")
      expect(
        document.body.style.getPropertyValue("--desktop-canvas-surface-blur")
      ).toBe("16px")
      expect(
        document.querySelector("[data-desktop-canvas-shell]")
      ).toContainElement(document.querySelector("[data-desktop-titlebar]"))
      expect(
        document.querySelector("[data-desktop-canvas-background]")
      ).toHaveAttribute("src", DEFAULT_CANVAS_BACKGROUND)
      expect(
        JSON.parse(
          window.localStorage.getItem("codemcp-desktop-presentation-v1") ?? "{}"
        )
      ).toMatchObject({ mode: "canvas", effect: "grid" })

      await user.click(screen.getByRole("button", { name: "Agents" }))
      expect(
        document.querySelector("[data-desktop-canvas-shell]")
      ).toBeInTheDocument()

      await user.click(screen.getByRole("button", { name: "OpenAI Workspace" }))
      expect(
        document.querySelector("[data-desktop-canvas-shell]")
      ).toBeInTheDocument()
      expect(
        await screen.findByText("Native ChatGPT surface unavailable")
      ).toBeInTheDocument()
      expect(
        document.querySelector("[data-desktop-native-viewport]")
      ).toBeInTheDocument()
      expect(
        screen.getByRole("region", { name: "OpenAI Workspace" })
      ).toHaveClass("flex-1", "overflow-hidden")
    } finally {
      gpuProbe.mockRestore()
    }
  })

  it("keeps navigation usable in the narrow responsive shell", async () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 640,
    })
    const client = setupClient(true)
    const user = userEvent.setup()

    renderDesktop(client)
    await screen.findByRole(
      "button",
      { name: "Open active agents" },
      { timeout: 5000 }
    )

    await user.click(
      document.querySelector(
        "[data-desktop-sidebar-trigger='header']"
      ) as HTMLElement
    )
    await user.click(
      await screen.findByRole("button", { name: "OpenAI Workspace" })
    )

    expect(
      await screen.findByText("Native ChatGPT surface unavailable")
    ).toBeInTheDocument()
  })
})

function renderDesktop(client: DesktopSetupClient) {
  return render(
    <ThemeProvider storageKey="codemcp-desktop-app-test-theme">
      <RuntimeClientProvider client={runtimeClientFixture()}>
        <DesktopApp client={client} />
      </RuntimeClientProvider>
    </ThemeProvider>
  )
}

function setupClient(completed: boolean): DesktopSetupClient {
  const targetId = "target_0123456789abcdef"
  const onboarding: LauncherOnboardingState = {
    schema_version: 1,
    completed_ui_steps: completed
      ? [
          "welcome",
          "system",
          "runtime",
          "access",
          "shell",
          "chatgpt",
          "clients",
          "integrations",
          "tunnel",
          "preferences",
          "finish",
        ]
      : [],
    skipped_optional_ids: [],
    selected_target_id: targetId,
    last_step: completed ? "finish" : "welcome",
    completed,
    completion_version: completed ? 1 : 0,
  }
  const settings = configSettingsFixture()
  const inventory: SetupInventory = {
    target_id: targetId,
    target_kind: "native_windows",
    platform: "windows",
    arch: "amd64",
    config_root_id: targetId,
    steps: [
      {
        id: "core.runtime",
        title: "CodeMCP runtime",
        importance: "required",
        state: "ready",
        configured: true,
        ready: true,
        existing: true,
        prerequisites: [],
        actions: ["verify"],
        retryable: false,
        idempotent: true,
        requires_user_interaction: false,
        components: [],
        diagnostics: [],
      },
      {
        id: "integration.cf-tunnel",
        title: "Cloudflare Quick Tunnel",
        importance: "optional",
        state: "unconfigured",
        configured: false,
        ready: false,
        existing: false,
        prerequisites: ["core.runtime"],
        actions: ["execute", "verify"],
        retryable: false,
        idempotent: true,
        requires_user_interaction: false,
        components: [],
        diagnostics: [],
      },
    ],
  }

  return {
    async targets() {
      return {
        targets: [
          {
            target_id: targetId,
            kind: "native_windows",
            name: "Native CodeMCP",
            platform: "windows",
            arch: "amd64",
            protocol_version: 1,
            config_root_id: targetId,
            binary_installed: true,
            configured: true,
            running: true,
            managed: true,
            ownership_conflict: false,
            state: "ready",
            recovery: "none",
            degraded: false,
            lifecycle_operations: [],
            readiness: [],
            diagnostics: [],
            selected: true,
            active: true,
          },
        ],
        issues: [],
        selected: { kind: "native_windows", target_id: targetId },
        active_target_id: targetId,
        connection: {
          phase: "connected",
          target_id: targetId,
          run_id: "run_fixture",
          control_connected: true,
          stream_connected: true,
          reconnect_attempt: 0,
          runtime_replacements: 0,
        },
        switch_generation: 1,
      }
    },
    async inspect() {
      return structuredClone(inventory)
    },
    async execute() {
      throw new Error("not expected")
    },
    async verify() {
      return {
        target_id: targetId,
        verification: {
          step: structuredClone(inventory.steps[0]),
          verified: true,
        },
      }
    },
    async readOnboarding() {
      return structuredClone(onboarding)
    },
    async saveOnboarding(next) {
      Object.assign(onboarding, next)
      return structuredClone(onboarding)
    },
    async activateTarget() {
      throw new Error("not expected")
    },
    async settings() {
      return structuredClone(settings)
    },
    async setSetting(key, value) {
      const item = settings.find((candidate) => candidate.Spec.Key === key)
      if (!item) throw new Error("unknown setting")
      item.Value = value
      return structuredClone(item)
    },
  }
}

function configSettingsFixture(): SettingResult[] {
  return [
    setting("runtime", "transports.http.mcp.port", "MCP HTTP port"),
    setting("access", "permissions.mcp_config_read", "MCP agent config reads"),
    setting("shell", "shell.path", "Executable search paths"),
    setting(
      "integrations",
      "integrations.browser.enabled",
      "Browser integration enabled"
    ),
    setting("tunnel", "transports.openai.enabled", "Tunnel"),
  ]
}

function setting(section: string, key: string, label: string): SettingResult {
  return {
    Spec: {
      Key: key,
      Label: label,
      Section: section,
      Description: "Canonical setting fixture",
      Kind: "string",
      Editable: true,
      Sensitive: false,
      Writable: true,
      Secret: false,
      Clearable: false,
    },
    Value: "fixture",
    RuntimeReloaded: false,
  }
}

function runtimeClientFixture(): RuntimeClient {
  const workspace = {
    id: "ws_test",
    path: "/workspace/test",
    available: true,
  }

  return {
    async status() {
      return {
        runtime_running: true,
        mcp_http_enabled: true,
        tunnel_enabled: true,
        tunnel_configured: true,
        tunnel_running: true,
        tunnel_ready: true,
        telegram_enabled: true,
        telegram_configured: true,
        telegram_running: true,
        telegram_healthy: true,
        telegram_topics_enabled: false,
        telegram_topics_supported: false,
        telegram_topics_effective: false,
        telegram_topics_store_healthy: true,
        telegram_topics_repairing: false,
        logs_mini_app_enabled: false,
        logs_mini_app_available: false,
        logs_mini_app_effective: false,
        typesafe_enabled: false,
        typesafe_configured: false,
        typesafe_available: false,
        semantic_approval_enabled: false,
        semantic_approval_effective: false,
      }
    },
    async doctor() {
      return {}
    },
    async about() {
      return {}
    },
    async workspaces() {
      return [workspace]
    },
    async workspace() {
      return workspace
    },
    async tools() {
      return []
    },
    async settings() {
      return []
    },
    async setSetting() {
      throw new Error("not expected")
    },
  }
}
