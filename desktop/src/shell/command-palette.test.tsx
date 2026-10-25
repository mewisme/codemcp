import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { RuntimeTargetView } from "../native/runtime"
import { DesktopCommandPalette } from "./command-palette"

const mocks = vi.hoisted(() => ({
  updatePresentation: vi.fn(),
  setTheme: vi.fn(),
}))

vi.mock("../presentation/state", () => ({
  useDesktopPresentation: () => ({
    preferences: { mode: "standard", headerLayout: "header" },
    update: mocks.updatePresentation,
  }),
}))
vi.mock("@/components/layout/theme-provider", () => ({
  useTheme: () => ({ theme: "system", setTheme: mocks.setTheme }),
}))

const target = {
  target_id: "target_test",
  name: "Ubuntu 24.04",
  state: "ready",
  kind: "wsl",
  distribution: "Ubuntu",
  platform: "linux",
} as RuntimeTargetView

function mountCommandCenter(developerModeEnabled = false) {
  const onOpenChange = vi.fn()
  const onNavigate = vi.fn()
  const onRefreshRuntime = vi.fn()
  const onSelectRuntimeTarget = vi.fn()
  const onToggleSidebar = vi.fn()
  const onOpenSettings = vi.fn()
  render(
    <DesktopCommandPalette
      open
      currentPath="/home"
      runtimePhase="connected"
      runtimeTargets={[target]}
      selectedRuntimeTargetId="target_test"
      sidebarOpen
      developerModeEnabled={developerModeEnabled}
      onOpenChange={onOpenChange}
      onNavigate={onNavigate}
      onRefreshRuntime={onRefreshRuntime}
      onSelectRuntimeTarget={onSelectRuntimeTarget}
      onToggleSidebar={onToggleSidebar}
      onOpenSettings={onOpenSettings}
    />
  )
  return {
    onOpenChange,
    onNavigate,
    onRefreshRuntime,
    onSelectRuntimeTarget,
    onToggleSidebar,
    onOpenSettings,
  }
}

describe("Desktop Command Center", () => {
  it("hides Advanced commands without Developer Mode, then exposes them only when enabled", () => {
    const first = mountCommandCenter()
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "/advanced" },
    })
    expect(
      screen.queryByRole("option", { name: /^Advanced/ })
    ).not.toBeInTheDocument()
    expect(first.onNavigate).not.toHaveBeenCalled()
    cleanup()
    const second = mountCommandCenter(true)
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "/advanced" },
    })
    fireEvent.click(screen.getByRole("option", { name: /^Advanced/ }))
    expect(second.onNavigate).toHaveBeenCalledWith("/advanced")
  })
  beforeEach(() => {
    window.localStorage.clear()
    vi.clearAllMocks()
    // jsdom does not implement scrolling; cmdk scrolls its active option.
    Element.prototype.scrollIntoView = vi.fn()
  })
  afterEach(cleanup)

  it("searches across actions and executes the runtime refresh callback", () => {
    const { onRefreshRuntime, onOpenChange } = mountCommandCenter()
    const dialog = screen.getByRole("dialog")
    fireEvent.change(within(dialog).getByRole("combobox"), {
      target: { value: ">reconnect" },
    })
    expect(screen.getByRole("button", { name: "Actions" })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    const item = within(dialog).getByRole("option", { name: /Refresh runtime/ })
    fireEvent.click(item)
    expect(onRefreshRuntime).toHaveBeenCalledOnce()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("reopens the Setup Wizard from the command palette", () => {
    const { onNavigate, onOpenChange } = mountCommandCenter()
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: ">run setup wizard" },
    })
    fireEvent.click(screen.getByRole("option", { name: /Run Setup Wizard/ }))
    expect(onNavigate).toHaveBeenCalledWith("/runtime/setup")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("searches discovered runtimes and activates the selected target", () => {
    const { onSelectRuntimeTarget } = mountCommandCenter()
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "@ubuntu" },
    })
    expect(screen.getByRole("button", { name: "Runtimes" })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    fireEvent.click(screen.getByRole("option", { name: /Ubuntu 24.04/ }))
    expect(onSelectRuntimeTarget).toHaveBeenCalledWith("target_test")
  })

  it("runs the active command with Enter and supports keyboard pinning", () => {
    const { onRefreshRuntime } = mountCommandCenter()
    const input = screen.getByRole("combobox")
    fireEvent.change(input, { target: { value: ">reconnect" } })
    fireEvent.keyDown(input, { key: "p", altKey: true })
    expect(
      JSON.parse(
        window.localStorage.getItem("codemcp-desktop-command-pinned-v1") ?? "[]"
      )
    ).toContain("action:refresh-runtime")
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onRefreshRuntime).toHaveBeenCalledOnce()
  })

  it("pins commands persistently without executing them", () => {
    const { onRefreshRuntime } = mountCommandCenter()
    fireEvent.click(screen.getByRole("button", { name: "Pin Refresh runtime" }))
    expect(onRefreshRuntime).not.toHaveBeenCalled()
    expect(
      JSON.parse(
        window.localStorage.getItem("codemcp-desktop-command-pinned-v1") ?? "[]"
      )
    ).toContain("action:refresh-runtime")
  })

  it("centers its glass surface and does not expose legacy navigation hotkeys", () => {
    mountCommandCenter()
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveAttribute("data-desktop-surface", "glass")
    expect(dialog.className).toContain("top-1/2!")
    expect(dialog.className).toContain("-translate-y-1/2!")
    expect(dialog.querySelector('[data-slot="command"]')).toHaveClass(
      "bg-transparent!"
    )
    expect(
      dialog.querySelectorAll('[data-slot="command-shortcut"]')
    ).toHaveLength(0)
  })

  it.each([
    [">", "Actions"],
    ["/", "Pages"],
    ["@", "Runtimes"],
    ["#", "Settings"],
  ])("supports the %s prefix after the input loses focus", (prefix, scope) => {
    mountCommandCenter()
    const input = screen.getByRole("combobox")
    const pinButton = screen.getByRole("button", {
      name: "Pin Refresh runtime",
    })
    pinButton.focus()
    expect(input).not.toHaveFocus()
    fireEvent.keyDown(pinButton, { key: prefix })
    expect(screen.getByRole("button", { name: scope })).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    expect(input).toHaveFocus()
    expect(input).toHaveValue("")
  })

  it("does not trigger legacy single-letter navigation shortcuts", () => {
    const { onNavigate } = mountCommandCenter()
    const pinButton = screen.getByRole("button", {
      name: "Pin Refresh runtime",
    })
    pinButton.focus()
    fireEvent.keyDown(pinButton, { key: "h" })
    expect(onNavigate).not.toHaveBeenCalled()
  })

  it("drops removed developer commands from stale recent and pinned lists", () => {
    window.localStorage.setItem(
      "codemcp-desktop-command-recent-v1",
      JSON.stringify([
        "page:/runtime/developer",
        "action:dev-restart",
        "action:refresh-runtime",
      ])
    )
    window.localStorage.setItem(
      "codemcp-desktop-command-pinned-v1",
      JSON.stringify([
        "action:dev-restart",
        "page:/runtime/developer",
        "page:/home",
      ])
    )
    const { onNavigate, onRefreshRuntime } = mountCommandCenter()
    const dialog = screen.getByRole("dialog")
    expect(
      within(dialog).queryByText("Development restart")
    ).not.toBeInTheDocument()
    expect(
      within(dialog).queryByRole("option", { name: /developer/i })
    ).not.toBeInTheDocument()
    expect(
      within(dialog).getByRole("option", { name: /Refresh runtime/ })
    ).toBeInTheDocument()
    expect(
      within(dialog).getByRole("option", { name: /Home/ })
    ).toBeInTheDocument()
    fireEvent.change(within(dialog).getByRole("combobox"), {
      target: { value: "developer" },
    })
    expect(
      within(dialog).queryByRole("option", { name: /developer/i })
    ).not.toBeInTheDocument()
    expect(onNavigate).not.toHaveBeenCalled()
    expect(onRefreshRuntime).not.toHaveBeenCalled()
  })

  it("does not create a hidden developer command from a direct runtime deep link", () => {
    window.history.replaceState({}, "", "/runtime?section=developer")
    const { onNavigate } = mountCommandCenter()
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "/developer" },
    })
    expect(
      screen.queryByRole("option", { name: /developer/i })
    ).not.toBeInTheDocument()
    expect(onNavigate).not.toHaveBeenCalled()
    window.history.replaceState({}, "", "/")
  })

  it("does not execute saved developer commands through the Command Center run action", () => {
    window.localStorage.setItem(
      "codemcp-desktop-command-pinned-v1",
      JSON.stringify(["action:dev-restart", "page:/runtime/developer"])
    )
    window.localStorage.setItem(
      "codemcp-desktop-command-recent-v1",
      JSON.stringify(["page:/runtime/developer"])
    )
    const { onNavigate, onRefreshRuntime, onOpenChange } = mountCommandCenter()
    const dialog = screen.getByRole("dialog")
    fireEvent.change(within(dialog).getByRole("combobox"), {
      target: { value: "/developer" },
    })
    expect(
      within(dialog).queryByRole("option", { name: /developer/i })
    ).toBeNull()
    expect(
      within(dialog).queryByRole("button", { name: "Run command" })
    ).toBeNull()
    fireEvent.keyDown(within(dialog).getByRole("combobox"), { key: "Enter" })
    expect(onNavigate).not.toHaveBeenCalled()
    expect(onRefreshRuntime).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it("routes Desktop settings locally while runtime setup never invokes local settings", () => {
    const { onNavigate, onOpenSettings } = mountCommandCenter()
    const input = screen.getByRole("combobox")
    fireEvent.change(input, { target: { value: "#desktop settings" } })
    fireEvent.click(screen.getByRole("option", { name: /Desktop settings/ }))
    expect(onOpenSettings).toHaveBeenCalledWith("desktop")
    expect(onNavigate).not.toHaveBeenCalledWith("/runtime")
  })

  it("keeps search scoped to navigation rather than exposing a developer route", () => {
    const { onNavigate } = mountCommandCenter()
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "/runtime" },
    })
    expect(
      screen.getByRole("option", { name: /^RuntimeGo runtime health/ })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("option", { name: /developer/i })
    ).not.toBeInTheDocument()
    fireEvent.click(
      screen.getByRole("option", { name: /^RuntimeGo runtime health/ })
    )
    expect(onNavigate).toHaveBeenCalledWith("/runtime")
    expect(onNavigate).not.toHaveBeenCalledWith("/runtime/developer")
  })

  it("exposes the scoped Prompt Manager as an accessible page command", () => {
    const { onNavigate } = mountCommandCenter()
    const dialog = screen.getByRole("dialog")
    fireEvent.change(within(dialog).getByRole("combobox"), {
      target: { value: "/prompts" },
    })
    const command = within(dialog).getByRole("option", {
      name: /PromptsGo-managed global and workspace Prompt definitions/,
    })
    expect(command).toHaveAttribute("aria-selected")
    fireEvent.click(command)
    expect(onNavigate).toHaveBeenCalledWith("/prompts")
    expect(onNavigate).not.toHaveBeenCalledWith("/runtime/developer")
  })
})
