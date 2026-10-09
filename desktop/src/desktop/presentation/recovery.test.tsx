import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  DesktopCanvasHero,
  DesktopCanvasPageEffect,
  DesktopCanvasShell,
  DesktopPageTitle,
} from "./canvas-hero"
import { DEFAULT_CANVAS_BACKGROUND, PRESENTATION_STORAGE_KEY } from "./model"
import { DesktopPresentationProvider, useDesktopPresentation } from "./state"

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

vi.mock("@/components/ui/canvas-ui/Peel", () => ({
  Peel: ({
    children,
    under,
  }: {
    children: React.ReactNode
    under: React.ReactNode
  }) => (
    <div data-testid="peel-page-effect">
      <div data-testid="peel-under">{under}</div>
      {children}
    </div>
  ),
}))

vi.mock("@/components/ui/canvas-ui/ParticleScroll", () => ({
  ParticleScroll: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="particle-scroll-page-effect">{children}</div>
  ),
}))

vi.mock("@/components/ui/canvas-ui/Bend", () => ({
  Bend: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="bend-page-effect">{children}</div>
  ),
}))

vi.mock("@/components/ui/canvas-ui/Laser", () => ({
  Laser: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="laser-page-effect">{children}</div>
  ),
}))

function SwitchCanvasEffect() {
  const { update } = useDesktopPresentation()
  return (
    <button onClick={() => update({ effect: "glitch" })}>
      Switch to Glitch
    </button>
  )
}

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
      drawElementImage: () => undefined,
    } as never)
    Object.defineProperty(HTMLCanvasElement.prototype, "requestPaint", {
      configurable: true,
      value: vi.fn(),
    })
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
    Reflect.deleteProperty(HTMLCanvasElement.prototype, "requestPaint")
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("hides incomplete effects and preserves native controls when HTML capture is missing", async () => {
    Reflect.deleteProperty(HTMLCanvasElement.prototype, "requestPaint")
    const onClick = vi.fn()
    render(
      <DesktopPresentationProvider>
        <DesktopCanvasShell>
          <button onClick={onClick}>Native action</button>
          <input aria-label="Native input" defaultValue="Editable" />
        </DesktopCanvasShell>
      </DesktopPresentationProvider>
    )
    await waitFor(() => {
      expect(
        document.querySelector("[data-desktop-canvas-shell]")
      ).toHaveAttribute("data-canvas-capture", "unavailable")
    })
    await waitFor(() =>
      expect(
        document.querySelector("[data-desktop-canvas-shell]")
      ).toHaveAttribute("data-canvas-effect", "none")
    )
    expect(screen.queryByTestId("standard-grid-effect")).not.toBeInTheDocument()
    expect(
      document.querySelector("[data-desktop-canvas-shell]")
    ).toHaveAttribute("data-canvas-renderer", "none")
    expect(screen.getByRole("button", { name: "Native action" })).toBeEnabled()
    fireEvent.click(screen.getByRole("button", { name: "Native action" }))
    expect(onClick).toHaveBeenCalledOnce()
    fireEvent.change(screen.getByRole("textbox", { name: "Native input" }), {
      target: { value: "Updated" },
    })
    expect(screen.getByRole("textbox", { name: "Native input" })).toHaveValue(
      "Updated"
    )
  })

  it("wraps the complete Desktop screen and keeps controls interactive", async () => {
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify({
        mode: "canvas",
        renderer: "webgl",
        effect: "grid",
        animate: true,
        cardTransparency: 75,
        cardBlur: 25,
        backgroundBlur: 75,
      })
    )
    const onClick = vi.fn()
    render(
      <DesktopPresentationProvider>
        <DesktopCanvasShell>
          <nav aria-label="Desktop navigation">Navigation</nav>
          <main>
            <button onClick={onClick}>Screen action</button>
          </main>
        </DesktopCanvasShell>
      </DesktopPresentationProvider>
    )

    const shell = document.querySelector("[data-desktop-canvas-shell]")
    await waitFor(() =>
      expect(shell).toHaveAttribute("data-canvas-effect", "grid")
    )
    expect(shell).toHaveStyle({
      "--desktop-canvas-card-opacity": "25%",
      "--desktop-canvas-card-blur": "8px",
    })
    expect(
      shell?.querySelector("[data-desktop-canvas-background]")
    ).toHaveAttribute("src", DEFAULT_CANVAS_BACKGROUND)
    expect(
      shell?.querySelector("[data-desktop-canvas-background]")
    ).toHaveStyle({ filter: "blur(18px)", transform: "scale(1.04)" })
    await waitFor(() =>
      expect(screen.getByTestId("standard-grid-effect")).toContainElement(
        screen.getByRole("navigation", { name: "Desktop navigation" })
      )
    )
    expect(screen.getByTestId("standard-grid-effect")).toContainElement(
      screen.getByRole("main")
    )
    fireEvent.click(screen.getByRole("button", { name: "Screen action" }))
    expect(onClick).toHaveBeenCalledOnce()
  })

  it.each(["ripple", "glitch", "retro-dither", "canvas", "glyph-rain"])(
    "renders %s at the screen level without synthetic artwork in the title",
    async (effect) => {
      window.localStorage.setItem(
        PRESENTATION_STORAGE_KEY,
        JSON.stringify({
          mode: "canvas",
          renderer: "webgl",
          effect,
          animate: false,
        })
      )
      render(
        <DesktopPresentationProvider>
          <DesktopCanvasShell>
            <DesktopPageTitle
              title="Agents"
              subtitle="Managed agents and follow-up actions"
            />
          </DesktopCanvasShell>
        </DesktopPresentationProvider>
      )
      const shell = document.querySelector("[data-desktop-canvas-shell]")
      const title = document.querySelector("[data-desktop-page-title]")
      await waitFor(() =>
        expect(shell).toHaveAttribute("data-canvas-effect", effect)
      )
      expect(title?.querySelector("[data-canvas-art]")).toHaveAttribute(
        "data-canvas-art",
        "grid"
      )
      expect(title?.querySelector("[data-desktop-cm-watermark]")).toBeNull()
      expect(title?.querySelector("[data-canvas-art]")).toHaveClass(
        "bg-transparent"
      )
      expect(title?.querySelector("[data-canvas-art]")).not.toHaveClass(
        "bg-[repeating-linear-gradient(0deg,var(--color-card)_0px,var(--color-card)_5px,var(--color-muted)_6px)]"
      )
    }
  )

  it.each([
    ["peel", "peel-page-effect"],
    ["particle-scroll", "particle-scroll-page-effect"],
    ["bend", "bend-page-effect"],
    ["laser", "laser-page-effect"],
  ])(
    "applies %s to the actual page content, not to the fixed sidebar",
    async (effect, testId) => {
      window.localStorage.setItem(
        PRESENTATION_STORAGE_KEY,
        JSON.stringify({
          mode: "canvas",
          renderer: "webgl",
          effect,
          animate: true,
        })
      )
      const onClick = vi.fn()
      render(
        <DesktopPresentationProvider>
          <DesktopCanvasShell>
            <nav aria-label="Desktop navigation">Navigation</nav>
            <DesktopCanvasPageEffect className="min-h-0 flex-1">
              <button onClick={onClick}>Page action</button>
            </DesktopCanvasPageEffect>
          </DesktopCanvasShell>
        </DesktopPresentationProvider>
      )
      const page = await screen.findByTestId(testId)
      expect(page).toContainElement(
        screen.getByRole("button", { name: "Page action" })
      )
      expect(page).not.toContainElement(screen.getByRole("navigation"))
      fireEvent.click(screen.getByRole("button", { name: "Page action" }))
      expect(onClick).toHaveBeenCalledOnce()
      if (effect === "peel")
        expect(screen.getByTestId("peel-under")).toBeInTheDocument()
    }
  )

  it("changes the screen effect live while keeping the title neutral", async () => {
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify({ mode: "canvas", renderer: "webgl", effect: "ripple" })
    )
    render(
      <DesktopPresentationProvider>
        <DesktopCanvasShell>
          <DesktopPageTitle title="Home" subtitle="Local operations" />
          <SwitchCanvasEffect />
        </DesktopCanvasShell>
      </DesktopPresentationProvider>
    )
    await waitFor(() =>
      expect(
        document.querySelector("[data-desktop-canvas-shell]")
      ).toHaveAttribute("data-canvas-effect", "ripple")
    )
    fireEvent.click(screen.getByRole("button", { name: "Switch to Glitch" }))
    await waitFor(() =>
      expect(
        document.querySelector("[data-desktop-canvas-shell]")
      ).toHaveAttribute("data-canvas-effect", "glitch")
    )
    expect(
      document.querySelector("[data-desktop-page-title] [data-canvas-art]")
    ).toHaveAttribute("data-canvas-art", "grid")
    expect(
      document.querySelector(
        "[data-desktop-page-title] [data-desktop-cm-watermark]"
      )
    ).toBeNull()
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
    fireEvent.click(
      screen.getByRole("button", { name: "Retry Canvas renderer" })
    )
    await waitFor(() => {
      expect(failures.renders).toBeGreaterThan(firstAttempts)
      expect(hero).toHaveAttribute("data-canvas-renderer", "webgl")
      expect(screen.getByTestId("standard-grid-effect")).toBeInTheDocument()
    })
  })
})
