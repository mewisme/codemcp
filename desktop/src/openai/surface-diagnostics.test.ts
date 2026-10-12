import { beforeEach, describe, expect, it } from "vitest"

import { diagnostics } from "../diagnostics/collector"
import {
  type NativeGeometry,
  recordSurfaceGeometry,
  resetWebViewDetector,
  type SurfaceBounds,
} from "./surface-diagnostics"

const dom: SurfaceBounds = { x: 200, y: 90, width: 780, height: 620 }
function geometry(bounds: SurfaceBounds = dom): NativeGeometry {
  return {
    bounds,
    window_scale: 1.25,
    native_visible: true,
    viewport: {
      width: bounds.width,
      height: bounds.height,
      document_width: bounds.width,
      document_height: bounds.height,
      device_pixel_ratio: 1.25,
    },
  }
}

describe("in-memory WebView2 geometry diagnostics", () => {
  beforeEach(() => {
    diagnostics.clear()
    resetWebViewDetector()
  })

  it("retains a bounded two-minute window without persisting user data", () => {
    const now = Date.now()
    for (let i = 0; i < 300; i++) {
      recordSurfaceGeometry({
        role: "primary",
        kind: "bounds-applied",
        at: now - 200_000 + i * 1000,
        dom,
      })
    }
    const { events, incidents } = diagnostics.snapshot()
    expect(events.length).toBeLessThanOrEqual(121)
    expect(events.at(-1)?.kind).toBe("bounds-applied")
    expect(incidents).toEqual([])
    const raw = JSON.stringify(diagnostics.snapshot())
    expect(raw).not.toContain("surface-primary")
    expect(raw).not.toContain("chatgpt.com")
  })

  it("captures a severe native mismatch immediately, with surrounding events", () => {
    const now = Date.now()
    recordSurfaceGeometry({
      role: "primary",
      kind: "bounds-queued",
      dom,
      at: now,
    })
    recordSurfaceGeometry({
      role: "primary",
      kind: "sample",
      dom,
      native: geometry({ x: 200, y: 90, width: 220, height: 180 }),
      at: now + 10,
    })
    recordSurfaceGeometry({
      role: "primary",
      kind: "reconcile",
      repaired: true,
      at: now + 100,
    })
    const snapshot = diagnostics.snapshot()
    expect(snapshot.incidents).toHaveLength(1)
    expect(snapshot.incidents[0].reason).toBe("native-bounds-mismatch")
    expect(snapshot.incidents[0].events.map((event) => event.kind)).toEqual([
      "bounds-queued",
      "sample",
      "reconcile",
    ])
  })

  it("requires repeated mild mismatches and ignores ordinary fractional rounding", () => {
    const now = Date.now()
    recordSurfaceGeometry({
      role: "child",
      kind: "sample",
      dom,
      native: geometry({ ...dom, width: dom.width - 2 }),
      at: now,
    })
    expect(diagnostics.snapshot().incidents).toHaveLength(0)
    recordSurfaceGeometry({
      role: "child",
      kind: "sample",
      dom,
      native: geometry({ ...dom, width: dom.width - 26 }),
      at: now + 1000,
    })
    expect(diagnostics.snapshot().incidents).toHaveLength(0)
    recordSurfaceGeometry({
      role: "child",
      kind: "sample",
      dom,
      native: geometry({ ...dom, width: dom.width - 26 }),
      at: now + 2000,
    })
    expect(diagnostics.snapshot().incidents[0].reason).toBe(
      "native-bounds-mismatch"
    )
  })

  it("distinguishes collapsed DOM from a shrunken inner viewport", () => {
    const now = Date.now()
    recordSurfaceGeometry({
      role: "primary",
      kind: "sample",
      at: now,
      dom: { ...dom, width: 110 },
      container: { width: 780, height: 620 },
    })
    const wrongViewport = geometry()
    wrongViewport.viewport!.width = 180
    recordSurfaceGeometry({
      role: "child",
      kind: "sample",
      at: now + 1000,
      dom,
      native: wrongViewport,
    })
    expect(diagnostics.snapshot().incidents.map((i) => i.reason)).toEqual([
      "dom-collapsed",
      "webview-viewport-mismatch",
    ])
  })

  it("never classifies a parked native surface as incorrectly sized", () => {
    const parked = geometry({ x: -1100, y: -850, width: 1024, height: 768 })
    parked.native_visible = false
    recordSurfaceGeometry({
      role: "child",
      kind: "sample",
      dom,
      native: parked,
    })
    expect(diagnostics.snapshot().incidents).toHaveLength(0)
  })
})
