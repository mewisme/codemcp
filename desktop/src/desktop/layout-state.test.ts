import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"

import { readDesktopLayoutState, useDesktopLayoutState } from "./layout-state"

describe("Desktop layout state", () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it("falls back to safe presentation defaults for absent or corrupt storage", () => {
    expect(readDesktopLayoutState()).toEqual({
      route: "/home",
      sidebarOpen: true,
      homePanels: { primary: 68, context: 32 },
      openaiPanels: { primary: 65, fanout: 35 },
      openaiCollapsed: false,
    })

    window.localStorage.setItem("codemcp-desktop-layout-v1", "{broken")
    expect(readDesktopLayoutState()).toEqual({
      route: "/home",
      sidebarOpen: true,
      homePanels: { primary: 68, context: 32 },
      openaiPanels: { primary: 65, fanout: 35 },
      openaiCollapsed: false,
    })
  })

  it("persists only local presentation state", () => {
    const { result } = renderHook(() => useDesktopLayoutState())

    act(() => {
      result.current.update({
        route: "/activity",
        sidebarOpen: false,
        homePanels: { primary: 60, context: 40 },
      })
    })

    const raw = window.localStorage.getItem("codemcp-desktop-layout-v1")
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw ?? "{}")).toEqual({
      route: "/activity",
      sidebarOpen: false,
      homePanels: { primary: 60, context: 40 },
      openaiPanels: { primary: 65, fanout: 35 },
      openaiCollapsed: false,
    })
    for (const forbidden of [
      "target_id",
      "runtime_id",
      "run_id",
      "session_id",
      "credential",
      "token",
      "endpoint",
    ]) {
      expect(raw).not.toContain(forbidden)
    }
  })

  it("accepts a collapsed secondary Home panel layout", () => {
    window.localStorage.setItem(
      "codemcp-desktop-layout-v1",
      JSON.stringify({
        route: "/home",
        sidebarOpen: true,
        homePanels: { primary: 100, context: 0 },
      })
    )

    expect(readDesktopLayoutState().homePanels).toEqual({
      primary: 100,
      context: 0,
    })
  })
})
