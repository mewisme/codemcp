import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DesktopCanvasHero } from "./canvas-hero"
import { PRESENTATION_STORAGE_KEY } from "./model"
import { DesktopPresentationProvider } from "./state"

const failures = vi.hoisted(() => ({ renders: 0 }))

vi.mock("@/components/ui/canvas-ui/GridWebGPU", () => ({
  Grid: () => {
    failures.renders++
    throw new Error("WebGPU shader initialization failed")
  },
}))

vi.mock("@/components/ui/canvas-ui/Grid", () => ({
  Grid: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="standard-grid-effect">{children}</div>
  ),
}))

describe("Canvas renderer recovery", () => {
  beforeEach(() => {
    failures.renders = 0
    window.localStorage.clear()
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify({
        mode: "canvas",
        renderer: "webgpu",
        effect: "grid",
        animate: true,
      })
    )
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      getExtension: () => null,
    } as never)
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }))
    )
    Object.defineProperty(window.navigator, "gpu", {
      configurable: true,
      value: {
        requestAdapter: async () => ({
          requestDevice: async () => ({ destroy: () => {} }),
        }),
      },
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("falls back to matching WebGL effect after a WebGPU render exception and permits a manual retry", async () => {
    render(
      <DesktopPresentationProvider>
        <DesktopCanvasHero title="Home" subtitle="Local operations" />
      </DesktopPresentationProvider>
    )
    const hero = screen.getByLabelText("Canvas presentation")

    await waitFor(() => {
      expect(hero).toHaveAttribute("data-canvas-renderer", "webgl")
      expect(screen.getByTestId("standard-grid-effect")).toBeInTheDocument()
      expect(screen.getByText("WebGL fallback")).toBeInTheDocument()
    })
    expect(failures.renders).toBeGreaterThan(0)

    const firstAttempts = failures.renders
    fireEvent.click(screen.getByRole("button", { name: "Retry Canvas renderer" }))
    await waitFor(() => {
      expect(failures.renders).toBeGreaterThan(firstAttempts)
      expect(hero).toHaveAttribute("data-canvas-renderer", "webgl")
      expect(screen.getByTestId("standard-grid-effect")).toBeInTheDocument()
    })
  })
})
