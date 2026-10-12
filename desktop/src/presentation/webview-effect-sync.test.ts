import { describe, expect, it } from "vitest"

import { defaultPresentation } from "./model"
import {
  resolveWebViewCanvasEffect,
  shouldSyncCanvasToWebView,
  supportsWebViewCanvasEffect,
  webviewCanvasEffects,
} from "./webview-effect-sync"

describe("ChatGPT primary Canvas effect selection", () => {
  it("opts out by default and never enables effects in Standard mode", () => {
    expect(resolveWebViewCanvasEffect(defaultPresentation, "grid")).toBe("none")
    expect(shouldSyncCanvasToWebView(defaultPresentation)).toBe(false)
    expect(
      resolveWebViewCanvasEffect(
        { ...defaultPresentation, syncCanvasToWebView: true },
        "grid"
      )
    ).toBe("none")
    expect(
      shouldSyncCanvasToWebView({
        ...defaultPresentation,
        syncCanvasToWebView: true,
      })
    ).toBe(false)
  })

  it("only mirrors explicitly supported identifiers", () => {
    const preferences = {
      ...defaultPresentation,
      mode: "canvas" as const,
      syncCanvasToWebView: true,
    }
    expect(shouldSyncCanvasToWebView(preferences)).toBe(true)
    expect(webviewCanvasEffects).toContain("grid")
    expect(resolveWebViewCanvasEffect(preferences, "grid")).toBe("grid")
    expect(resolveWebViewCanvasEffect(preferences, "vhs")).toBe("vhs")
    expect(resolveWebViewCanvasEffect(preferences, "shatter")).toBe("none")
    expect(resolveWebViewCanvasEffect(preferences, null)).toBe("none")
    expect(supportsWebViewCanvasEffect("glitch")).toBe(true)
    expect(supportsWebViewCanvasEffect("glyph-rain")).toBe(false)
  })
})
