import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"

import { DEFAULT_OPENAI_PANELS } from "../openai/openai-panel-layout"
import { readDesktopLayoutState, useDesktopLayoutState } from "./layout-state"

describe("Desktop layout state", () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it("falls back to safe presentation defaults for absent or corrupt storage", () => {
    expect(readDesktopLayoutState()).toEqual({
      route: "/home",
      sidebarOpen: true,
      openaiPanels: DEFAULT_OPENAI_PANELS,
      openaiCollapsed: false,
    })

    window.localStorage.setItem("codemcp-desktop-layout-v1", "{broken")
    expect(readDesktopLayoutState()).toEqual({
      route: "/home",
      sidebarOpen: true,
      openaiPanels: DEFAULT_OPENAI_PANELS,
      openaiCollapsed: false,
    })
  })

  it("persists only local presentation state", () => {
    const { result } = renderHook(() => useDesktopLayoutState())

    act(() => {
      result.current.update({
        route: "/activity",
        sidebarOpen: false,
      })
    })

    const raw = window.localStorage.getItem("codemcp-desktop-layout-v1")
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw ?? "{}")).toEqual({
      route: "/activity",
      sidebarOpen: false,
      openaiPanels: DEFAULT_OPENAI_PANELS,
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

  it("constrains legacy layouts above half width while preserving smaller widths", () => {
    for (const [before, after] of [
      [
        { primary: 65, fanout: 35 },
        { primary: 65, fanout: 35 },
      ],
      [
        { primary: 50, fanout: 50 },
        { primary: 50, fanout: 50 },
      ],
      [
        { primary: 40, fanout: 60 },
        { primary: 50, fanout: 50 },
      ],
      [
        { primary: 75, fanout: 25 },
        { primary: 75, fanout: 25 },
      ],
    ]) {
      window.localStorage.setItem(
        "codemcp-desktop-layout-v1",
        JSON.stringify({ route: "/openai", openaiPanels: before })
      )
      expect(readDesktopLayoutState().openaiPanels).toEqual(after)
    }
  })

  it("never writes a subagent pane wider than half the panel group", () => {
    const { result } = renderHook(() => useDesktopLayoutState())
    act(() => {
      result.current.update({ openaiPanels: { primary: 40, fanout: 60 } })
    })
    expect(result.current.state.openaiPanels).toEqual({
      primary: 50,
      fanout: 50,
    })
    expect(
      JSON.parse(localStorage.getItem("codemcp-desktop-layout-v1") ?? "{}")
        .openaiPanels
    ).toEqual({ primary: 50, fanout: 50 })
  })

  it("ignores obsolete Home resizable layout preferences", () => {
    window.localStorage.setItem(
      "codemcp-desktop-layout-v1",
      JSON.stringify({
        route: "/home",
        sidebarOpen: true,
        homePanels: { primary: 100, context: 0 },
      })
    )

    expect(readDesktopLayoutState()).not.toHaveProperty("homePanels")
  })
})
