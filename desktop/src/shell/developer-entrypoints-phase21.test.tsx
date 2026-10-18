import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { SidebarProvider } from "@/components/ui/sidebar"
import { TooltipProvider } from "@/components/ui/tooltip"

import type { RuntimeTargetView } from "../native/runtime"
import { DesktopCommandPalette } from "./command-palette"
import { isDesktopRoute, readDesktopLayoutState } from "./layout-state"
import { DesktopSidebar } from "./navigation"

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

const readyTarget = {
  target_id: "ready-target",
  name: "Ready WSL",
  state: "ready",
  kind: "wsl",
  distribution: "Ubuntu",
  platform: "linux",
} as RuntimeTargetView
const disconnectedTarget = {
  target_id: "offline-target",
  name: "Offline WSL",
  state: "stopped",
  kind: "wsl",
  distribution: "Debian",
  platform: "linux",
} as RuntimeTargetView

function renderCommandCenter(
  developerModeEnabled: boolean,
  currentPath = "/home"
) {
  const handlers = {
    onOpenChange: vi.fn(),
    onNavigate: vi.fn(),
    onRefreshRuntime: vi.fn(),
    onSelectRuntimeTarget: vi.fn(),
    onToggleSidebar: vi.fn(),
    onOpenSettings: vi.fn(),
  }
  const view = render(
    <DesktopCommandPalette
      open
      currentPath={currentPath}
      runtimePhase="connected"
      runtimeTargets={[readyTarget, disconnectedTarget]}
      selectedRuntimeTargetId="ready-target"
      sidebarOpen
      developerModeEnabled={developerModeEnabled}
      {...handlers}
    />
  )
  return { ...handlers, ...view }
}

function searchCommands(value: string) {
  fireEvent.change(screen.getByRole("combobox"), { target: { value } })
  return within(screen.getByRole("dialog"))
}

describe("Desktop independent entrypoint behavior", () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.history.replaceState({}, "", "/")
    vi.clearAllMocks()
    Element.prototype.scrollIntoView = vi.fn()
  })
  afterEach(() => {
    cleanup()
    window.history.replaceState({}, "", "/")
  })

  it.each([false, true])(
    "keeps Desktop preferences local and runtime setup Go-bound with Developer Mode %s",
    (developerModeEnabled) => {
      const settings = renderCommandCenter(developerModeEnabled)
      fireEvent.click(
        searchCommands("#desktop settings").getByRole("option", {
          name: /Desktop settings/,
        })
      )
      expect(settings.onOpenSettings).toHaveBeenCalledExactlyOnceWith("desktop")
      expect(settings.onNavigate).not.toHaveBeenCalled()
      expect(settings.onOpenChange).toHaveBeenCalledWith(false)
      settings.unmount()

      const runtime = renderCommandCenter(developerModeEnabled)
      fireEvent.click(
        searchCommands("#runtime setup").getByRole("option", {
          name: /Runtime setup settings/,
        })
      )
      expect(runtime.onNavigate).toHaveBeenCalledExactlyOnceWith("/runtime")
      expect(runtime.onOpenSettings).not.toHaveBeenCalled()
      expect(runtime.onOpenChange).toHaveBeenCalledWith(false)
    }
  )

  it.each([false, true])(
    "activates ready runtime targets but sends unavailable targets to Runtime with Developer Mode %s",
    (developerModeEnabled) => {
      const ready = renderCommandCenter(developerModeEnabled)
      fireEvent.click(
        searchCommands("@ready wsl").getByRole("option", { name: /Ready WSL/ })
      )
      expect(ready.onSelectRuntimeTarget).toHaveBeenCalledExactlyOnceWith(
        "ready-target"
      )
      expect(ready.onNavigate).not.toHaveBeenCalled()
      ready.unmount()

      const stopped = renderCommandCenter(developerModeEnabled)
      fireEvent.click(
        searchCommands("@offline wsl").getByRole("option", {
          name: /Offline WSL/,
        })
      )
      expect(stopped.onNavigate).toHaveBeenCalledExactlyOnceWith("/runtime")
      expect(stopped.onSelectRuntimeTarget).not.toHaveBeenCalled()
    }
  )

  it.each([false, true])(
    "rejects stale developer commands while retaining safe pinned Runtime and Settings navigation with Developer Mode %s",
    (developerModeEnabled) => {
      window.localStorage.setItem(
        "codemcp-desktop-command-pinned-v1",
        JSON.stringify([
          "page:/runtime/developer",
          "action:dev-restart",
          "page:/runtime",
          "page:/settings",
        ])
      )
      window.localStorage.setItem(
        "codemcp-desktop-command-recent-v1",
        JSON.stringify([
          "page:/runtime/developer",
          "page:/advanced",
          "page:/settings",
        ])
      )
      const handlers = renderCommandCenter(developerModeEnabled)
      const dialog = screen.getByRole("dialog")
      expect(
        within(dialog).queryByRole("option", { name: /developer/i })
      ).toBeNull()
      expect(within(dialog).queryByText("Development restart")).toBeNull()

      fireEvent.click(
        within(dialog).getByRole("option", {
          name: /^SettingsDesktop appearance/,
        })
      )
      expect(handlers.onNavigate).toHaveBeenCalledExactlyOnceWith("/settings")
      expect(handlers.onOpenSettings).not.toHaveBeenCalled()
      expect(handlers.onRefreshRuntime).not.toHaveBeenCalled()
    }
  )

  it.each([false, true])(
    "keeps saved Runtime and Settings routes separate and rejects developer route impostors with Developer Mode %s",
    (developerModeEnabled) => {
      for (const route of ["/settings", "/runtime"]) {
        window.localStorage.setItem(
          "codemcp-desktop-layout-v1",
          JSON.stringify({ route, sidebarOpen: false })
        )
        expect(readDesktopLayoutState()).toMatchObject({
          route,
          sidebarOpen: false,
        })
      }
      for (const route of [
        "/runtime/developer",
        "/runtime?section=developer",
        "/settings/runtime",
        "/settings?section=runtime",
      ]) {
        window.localStorage.setItem(
          "codemcp-desktop-layout-v1",
          JSON.stringify({ route, sidebarOpen: false })
        )
        expect(isDesktopRoute(route)).toBe(false)
        expect(readDesktopLayoutState()).toMatchObject({
          route: "/home",
          sidebarOpen: false,
        })
      }
      const handlers = renderCommandCenter(
        developerModeEnabled,
        "/runtime/developer"
      )
      fireEvent.click(
        searchCommands("/runtime").getByRole("option", {
          name: /^RuntimeGo runtime health/,
        })
      )
      expect(handlers.onNavigate).toHaveBeenCalledExactlyOnceWith("/runtime")
    }
  )

  it.each([false, true])(
    "keeps sidebar Runtime and Settings independently actionable with Developer Mode %s",
    (developerModeEnabled) => {
      const onNavigate = vi.fn()
      const { rerender } = render(
        <TooltipProvider>
          <SidebarProvider>
            <DesktopSidebar
              activePath="/runtime"
              phase="connected"
              activeTargetName="Ready WSL"
              canvasMode={false}
              developerModeEnabled={developerModeEnabled}
              onNavigate={onNavigate}
            />
          </SidebarProvider>
        </TooltipProvider>
      )
      const sidebar = screen.getByLabelText("CodeMCP Desktop navigation")
      const runtime = within(sidebar).getByRole("button", { name: "Runtime" })
      const settings = within(sidebar).getByRole("button", { name: "Settings" })
      expect(runtime).toHaveAttribute("aria-current", "page")
      expect(settings).not.toHaveAttribute("aria-current")
      expect(
        within(sidebar).queryByRole("button", { name: "Advanced" }) !== null
      ).toBe(developerModeEnabled)
      fireEvent.click(settings)
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/settings")
      rerender(
        <TooltipProvider>
          <SidebarProvider>
            <DesktopSidebar
              activePath="/settings"
              phase="connected"
              activeTargetName="Ready WSL"
              canvasMode={false}
              developerModeEnabled={developerModeEnabled}
              onNavigate={onNavigate}
            />
          </SidebarProvider>
        </TooltipProvider>
      )
      expect(
        within(sidebar).getByRole("button", { name: "Settings" })
      ).toHaveAttribute("aria-current", "page")
      fireEvent.click(within(sidebar).getByRole("button", { name: "Runtime" }))
      expect(onNavigate).toHaveBeenLastCalledWith("/runtime")
      expect(onNavigate).toHaveBeenCalledTimes(2)
    }
  )
})
