import { describe, expect, it } from "vitest"

import { desktopRoutePaths } from "./layout-state"
import {
  activeDesktopNavigationPath,
  navigation,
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
})
