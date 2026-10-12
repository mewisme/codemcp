import { render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/components/ui/canvas-ui/GlyphRain", () => ({
  GlyphRain: ({ children }: { children: ReactNode }) => (
    <div data-testid="glyph-rain-webgl">{children}</div>
  ),
}))

vi.mock("vgpu", async (importOriginal) => {
  const real = await importOriginal<typeof import("vgpu")>()
  return {
    ...real,
    init: vi.fn().mockRejectedValue(new Error("WebGPU device unavailable")),
  }
})

import { GlyphRain as GlyphRainWebGPU } from "@/components/ui/canvas-ui/GlyphRainWebGPU"

describe("GlyphRain WebGPU recovery", () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      clearRect: vi.fn(),
      fillText: vi.fn(),
    } as never)
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      }
    )
    vi.spyOn(console, "warn").mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("renders the WebGL effect when WebGPU is unavailable", async () => {
    render(
      <GlyphRainWebGPU>
        <button>Desktop stays interactive</button>
      </GlyphRainWebGPU>
    )
    expect(await screen.findByTestId("glyph-rain-webgl")).toContainElement(
      screen.getByRole("button", { name: "Desktop stays interactive" })
    )
  })

  it("recovers when WebGPU device initialization fails asynchronously", async () => {
    Object.defineProperty(window.navigator, "gpu", {
      configurable: true,
      value: {},
    })
    render(
      <GlyphRainWebGPU>
        <button>Desktop stays interactive</button>
      </GlyphRainWebGPU>
    )
    await waitFor(() =>
      expect(screen.getByTestId("glyph-rain-webgl")).toContainElement(
        screen.getByRole("button", { name: "Desktop stays interactive" })
      )
    )
    expect(console.warn).toHaveBeenCalledWith(
      "GlyphRain: WebGPU unavailable, using WebGL.",
      expect.any(Error)
    )
  })

  it("recovers when WebGPU preparation throws synchronously", async () => {
    Object.defineProperty(window.navigator, "gpu", {
      configurable: true,
      value: {},
    })
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null)
    render(
      <GlyphRainWebGPU>
        <button>Desktop stays interactive</button>
      </GlyphRainWebGPU>
    )
    expect(await screen.findByTestId("glyph-rain-webgl")).toContainElement(
      screen.getByRole("button", { name: "Desktop stays interactive" })
    )
    expect(console.warn).toHaveBeenCalledWith(
      "GlyphRain: WebGPU setup failed, using WebGL.",
      expect.any(Error)
    )
  })
})
