import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"

import { readDesktopLayoutState, useDesktopLayoutState } from "./layout-state"
import { DEFAULT_OPENAI_PANELS } from "../openai/openai-panel-layout"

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

  it("constrains legacy wide fanout layouts on load while preserving smaller widths", () => {
    for (const [before, after] of [
      [{ primary: 65, fanout: 35 }, DEFAULT_OPENAI_PANELS],
      [{ primary: 40, fanout: 60 }, DEFAULT_OPENAI_PANELS],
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

  it("never writes a subagent pane wider than one third", () => {
    const { result } = renderHook(() => useDesktopLayoutState())
    act(() => {
      result.current.update({ openaiPanels: { primary: 50, fanout: 50 } })
    })
    expect(result.current.state.openaiPanels).toEqual(DEFAULT_OPENAI_PANELS)
    expect(
      JSON.parse(localStorage.getItem("codemcp-desktop-layout-v1") ?? "{}")
        .openaiPanels
    ).toEqual(DEFAULT_OPENAI_PANELS)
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
