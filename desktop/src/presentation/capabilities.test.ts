import { describe, expect, it } from "vitest"

import {
  type CanvasCapabilities,
  canvasCompatibilityChecking,
  compatibleCanvasEffects,
  compatibleCanvasVariant,
} from "./capabilities"
import { canvasEffects } from "./model"

const supported: CanvasCapabilities = {
  webgl2: "available",
  webgpu: "available",
  htmlInCanvas: "available",
}

describe("Canvas effect full-support filtering", () => {
  it.each(["checking", "unavailable"] as const)(
    "hides all screen effects while HTML capture is %s",
    (status) => {
      const capabilities = { ...supported, htmlInCanvas: status }
      expect(compatibleCanvasEffects("auto", capabilities)).toEqual([])
      expect(compatibleCanvasEffects("webgl", capabilities)).toEqual([])
      expect(compatibleCanvasEffects("webgpu", capabilities)).toEqual([])
      expect(compatibleCanvasVariant("grid", "auto", capabilities)).toBeNull()
      expect(
        compatibleCanvasVariant("glyph-rain", "webgpu", capabilities)
      ).toBeNull()
      expect(canvasCompatibilityChecking(capabilities)).toBe(
        status === "checking"
      )
    }
  )

  it("lists effects only when capture and a renderer are both available", () => {
    expect(compatibleCanvasEffects("auto", supported)).toEqual(canvasEffects)
    expect(compatibleCanvasVariant("grid", "auto", supported)).toBe("webgl")
    expect(compatibleCanvasVariant("grid", "webgpu", supported)).toBe("webgpu")
    expect(
      compatibleCanvasEffects("auto", {
        ...supported,
        webgl2: "unavailable",
        webgpu: "unavailable",
      })
    ).toEqual([])
  })

  it("uses a fully working alternative renderer when a variant fails", () => {
    expect(
      compatibleCanvasVariant(
        "grid",
        "webgpu",
        supported,
        new Set(["grid:webgpu"])
      )
    ).toBe("webgl")
    expect(
      compatibleCanvasVariant("grid", "auto", {
        ...supported,
        webgl2: "unavailable",
      })
    ).toBe("webgpu")
  })

  it("hides only the failed effect when both supported backends fail", () => {
    const failed = new Set(["grid:webgl", "grid:webgpu"])
    const compatible = compatibleCanvasEffects("auto", supported, failed)
    expect(compatible.map((effect) => effect.id)).not.toContain("grid")
    expect(compatible).toHaveLength(canvasEffects.length - 1)
    expect(compatible.map((effect) => effect.id)).toContain("ripple")
  })

  it("does not re-expose partial effects when a renderer is available", () => {
    const capabilities: CanvasCapabilities = {
      webgl2: "available",
      webgpu: "unavailable",
      htmlInCanvas: "unavailable",
    }
    expect(compatibleCanvasEffects("auto", capabilities)).toEqual([])
    expect(compatibleCanvasVariant("grid", "auto", capabilities)).toBeNull()
    expect(compatibleCanvasVariant("ripple", "webgl", capabilities)).toBeNull()
  })

  it("waits for capture support before exposing options", () => {
    expect(
      canvasCompatibilityChecking({
        ...supported,
        htmlInCanvas: "checking",
      })
    ).toBe(true)
    expect(
      compatibleCanvasEffects("auto", {
        ...supported,
        htmlInCanvas: "checking",
      })
    ).toEqual([])
    expect(
      canvasCompatibilityChecking({
        ...supported,
        webgl2: "checking",
        webgpu: "checking",
      })
    ).toBe(true)
    expect(
      canvasCompatibilityChecking({
        ...supported,
        webgl2: "unavailable",
        webgpu: "checking",
      })
    ).toBe(true)
    expect(
      canvasCompatibilityChecking({
        ...supported,
        webgl2: "unavailable",
        webgpu: "unavailable",
      })
    ).toBe(false)
  })
})
