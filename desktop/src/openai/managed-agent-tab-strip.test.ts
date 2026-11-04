import { describe, expect, it } from "vitest"

import { managedAgentTabLayout } from "./managed-agent-tab-layout"

describe("Chromium-like managed agent tab compression", () => {
  it("keeps tabs together and gives the selected tab its full preferred width", () => {
    const layout = managedAgentTabLayout(4, 2, 640)
    expect(layout.indices).toEqual([0, 1, 2, 3])
    expect(layout.activeWidth).toBe(192)
    expect(layout.inactiveWidth).toBeCloseTo((640 - 192) / 3)
    expect(layout.overflow).toBe(false)
  })

  it("compresses title widths equally to the icon-only minimum", () => {
    const layout = managedAgentTabLayout(9, 4, 252)
    expect(layout.indices).toHaveLength(9)
    expect(layout.activeWidth).toBe(28)
    expect(layout.inactiveWidth).toBe(28)
    expect(layout.overflow).toBe(false)
  })

  it("uses the overflow control only after all visible tabs reach their minimum", () => {
    const layout = managedAgentTabLayout(20, 18, 320)
    expect(layout.overflow).toBe(true)
    expect(layout.indices).toHaveLength(10)
    expect(layout.indices).toContain(18)
    expect(layout.activeWidth).toBeGreaterThanOrEqual(28)
    expect(layout.inactiveWidth).toBeGreaterThanOrEqual(28)
  })

  it("reserves space for the active tab even at either end", () => {
    expect(managedAgentTabLayout(30, 0, 180).indices).toContain(0)
    expect(managedAgentTabLayout(30, 29, 180).indices).toContain(29)
    expect(managedAgentTabLayout(0, -1, 0).indices).toEqual([])
    expect(managedAgentTabLayout(3, 1, null).indices).toEqual([0, 1, 2])
  })
})
