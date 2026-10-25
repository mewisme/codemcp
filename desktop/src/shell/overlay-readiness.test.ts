import { describe, expect, it } from "vitest"

import { desktopOverlayReady } from "./overlay-readiness"

describe("Desktop native dialog readiness", () => {
  it("allows web-only dialogs without a native browser", () => {
    expect(desktopOverlayReady(false, "/openai", true, null)).toBe(true)
  })

  it("waits for the WebView2 parking receipt on every native route", () => {
    expect(desktopOverlayReady(true, "/openai", true, null)).toBe(false)
    expect(desktopOverlayReady(true, "/openai", false, null)).toBe(false)
    expect(desktopOverlayReady(true, "/approvals", false, null)).toBe(false)
    expect(
      desktopOverlayReady(true, "/approvals", false, {
        path: "/openai",
        ready: true,
      })
    ).toBe(false)
    expect(
      desktopOverlayReady(true, "/approvals", false, {
        path: "/approvals",
        ready: false,
      })
    ).toBe(false)
    expect(
      desktopOverlayReady(true, "/approvals", false, {
        path: "/approvals",
        ready: true,
      })
    ).toBe(true)
    expect(
      desktopOverlayReady(true, "/openai", true, {
        path: "/openai",
        ready: true,
      })
    ).toBe(false)
  })
})
