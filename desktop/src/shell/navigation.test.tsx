import { describe, expect, it } from "vitest"

import {
  desktopRoutePaths,
  isDesktopRoute,
  readDesktopLayoutState,
} from "./layout-state"
import {
  activeDesktopNavigationPath,
  navigation,
  pageContentWidthClass,
  pageDescriptions,
} from "./navigation-model"

describe("Desktop shell navigation", () => {
  it("keeps every persisted route in the shared sidebar/command registry", () => {
    expect(navigation.map((item) => item.path).sort()).toEqual(
      [...desktopRoutePaths].sort()
    )
    expect(navigation.every((item) => !("shortcut" in item))).toBe(true)
    expect(
      navigation.every((item) => Boolean(pageDescriptions[item.path]))
    ).toBe(true)
  })

  it("highlights nested workspace and activity routes without changing the URL", () => {
    expect(activeDesktopNavigationPath("/workspaces/alpha")).toBe("/workspaces")
    expect(activeDesktopNavigationPath("/agents/running")).toBe("/agents")
    expect(activeDesktopNavigationPath("/activity/events/9")).toBe("/activity")
    expect(activeDesktopNavigationPath("/prompts/global")).toBe("/prompts")
    expect(activeDesktopNavigationPath("/runtime/diagnostics")).toBe("/runtime")
    expect(activeDesktopNavigationPath("/diagnostics/advanced")).toBe(
      "/advanced"
    )
    expect(activeDesktopNavigationPath("/settings/appearance")).toBe(
      "/settings"
    )
    expect(activeDesktopNavigationPath("/openai")).toBe("/openai")
    expect(activeDesktopNavigationPath("/settings")).toBe("/settings")
    expect(activeDesktopNavigationPath("/upstream")).toBe("/upstream")
    expect(activeDesktopNavigationPath("/integrations")).toBe("/integrations")
    expect(activeDesktopNavigationPath("/openai-admin")).toBe("/openai-admin")
    expect(activeDesktopNavigationPath("/unknown")).toBe("/unknown")
  })

  it("rejects developer deep links and invalid persisted routes without promoting them to sidebar routes", () => {
    for (const path of [
      "/runtime/developer",
      "/runtime?section=developer",
      "/settings/runtime",
      "/settings/../runtime",
    ]) {
      expect(isDesktopRoute(path)).toBe(false)
    }
    expect(navigation.some((item) => item.path.includes("developer"))).toBe(
      false
    )
    window.localStorage.setItem(
      "codemcp-desktop-layout-v1",
      JSON.stringify({ route: "/runtime/developer", sidebarOpen: false })
    )
    expect(readDesktopLayoutState()).toMatchObject({
      route: "/home",
      sidebarOpen: false,
    })
    window.localStorage.removeItem("codemcp-desktop-layout-v1")
  })

  it("keeps Desktop-local settings separate from runtime setup and rejects route lookalikes", () => {
    expect(isDesktopRoute("/settings")).toBe(true)
    expect(isDesktopRoute("/runtime")).toBe(true)
    expect(activeDesktopNavigationPath("/settings/appearance")).toBe(
      "/settings"
    )
    expect(activeDesktopNavigationPath("/runtime/configuration")).toBe(
      "/runtime"
    )
    for (const path of [
      "/settings-runtime",
      "/runtime-settings",
      "/settings-old",
    ]) {
      expect(activeDesktopNavigationPath(path)).toBe(path)
    }
    expect(pageDescriptions["/settings"]).toMatch(/Desktop appearance/)
    expect(pageDescriptions["/runtime"]).toMatch(/Go runtime/)
  })
})

describe("Desktop page content width", () => {
  it("caps form and list pages but lets data-dense pages fill the width", () => {
    expect(pageContentWidthClass("/home")).toBe("max-w-[96rem]")
    expect(pageContentWidthClass("/settings")).toBe("max-w-[96rem]")
    for (const path of [
      "/runtime",
      "/advanced",
      "/activity",
      "/workspaces",
      "/agents",
      "/approvals",
      "/openai",
    ])
      expect(pageContentWidthClass(path)).toBe("")
    expect(pageContentWidthClass("/home", true)).toBe("")
  })
})
