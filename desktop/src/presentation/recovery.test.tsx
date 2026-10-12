import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"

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

  it("renders Canvas wallpaper and surfaces with no effect and no GPU capture", async () => {
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify({
        mode: "canvas",
        effect: "none",
        surfaceTransparency: 70,
        surfaceBlur: 40,
      })
    )
    render(
      <DesktopPresentationProvider>
        <DesktopCanvasShell>
          <div data-slot="card">Unmodified content</div>
        </DesktopCanvasShell>
      </DesktopPresentationProvider>
    )
    const shell = document.querySelector("[data-desktop-canvas-shell]")
    expect(shell).toHaveAttribute("data-canvas-effect", "none")
    expect(shell).toHaveAttribute("data-canvas-renderer", "none")
    expect(shell).toHaveStyle({
      "--desktop-canvas-surface-opacity": "30%",
      "--desktop-canvas-surface-blur": "12.8px",
    })
    expect(
      shell?.querySelector("[data-desktop-canvas-background]")
    ).toHaveAttribute("src", DEFAULT_CANVAS_BACKGROUND)
    expect(screen.getByText("Unmodified content")).toBeInTheDocument()
    expect(screen.queryByTestId("standard-grid-effect")).not.toBeInTheDocument()
  })

  it("wraps the complete Desktop screen and keeps controls interactive", async () => {
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify({
        mode: "canvas",
        renderer: "webgl",
        effect: "grid",
        animate: true,
        surfaceTransparency: 75,
        surfaceBlur: 25,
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
      "--desktop-canvas-surface-opacity": "25%",
      "--desktop-canvas-surface-blur": "8px",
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

  it("places dialog content inside the Canvas shell so it inherits glass settings", async () => {
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify({
        mode: "canvas",
        renderer: "webgl",
        effect: "grid",
        surfaceTransparency: 75,
        surfaceBlur: 25,
      })
    )
    render(
      <DesktopPresentationProvider>
        <DesktopCanvasShell>
          <Dialog open>
            <DialogContent>
              <DialogTitle>Canvas dialog</DialogTitle>
            </DialogContent>
          </Dialog>
        </DesktopCanvasShell>
      </DesktopPresentationProvider>
    )
    const shell = document.querySelector("[data-desktop-canvas-shell]")
    expect(shell).toHaveStyle({
      "--desktop-canvas-surface-opacity": "25%",
      "--desktop-canvas-surface-blur": "8px",
    })
    await waitFor(() =>
      expect(
        shell?.querySelector("[data-desktop-canvas-portal-host]")
      ).toContainElement(screen.getByRole("dialog"))
    )
  })

  it("places floating popovers inside the Canvas capture subtree", async () => {
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify({ mode: "canvas", renderer: "webgl", effect: "grid" })
    )
    render(
      <DesktopPresentationProvider>
        <DesktopCanvasShell>
          <Popover open>
            <PopoverTrigger>Open menu</PopoverTrigger>
            <PopoverContent>Captured popover content</PopoverContent>
          </Popover>
        </DesktopCanvasShell>
      </DesktopPresentationProvider>
    )
    const shell = document.querySelector("[data-desktop-canvas-shell]")
    await waitFor(() =>
      expect(
        shell?.querySelector("[data-desktop-canvas-portal-host]")
      ).toContainElement(screen.getByText("Captured popover content"))
    )
  })

  it("captures popovers in the page-specific effect for scroll-dependent Canvas effects", async () => {
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify({
        mode: "canvas",
        renderer: "webgl",
        effect: "particle-scroll",
      })
    )
    render(
      <DesktopPresentationProvider>
        <DesktopCanvasShell>
          <DesktopCanvasPageEffect>
            <Popover open>
              <PopoverTrigger>Open page menu</PopoverTrigger>
              <PopoverContent>Page portal menu</PopoverContent>
            </Popover>
          </DesktopCanvasPageEffect>
        </DesktopCanvasShell>
      </DesktopPresentationProvider>
    )
    const page = await screen.findByTestId("particle-scroll-page-effect")
    await waitFor(() =>
      expect(
        page.querySelector("[data-desktop-canvas-portal-host]")
      ).toContainElement(screen.getByText("Page portal menu"))
    )
  })

  it("pins native WebView2 routes to the non-scrolling viewport instead of a Canvas scroll effect", () => {
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify({
        mode: "canvas",
        renderer: "webgl",
        effect: "particle-scroll",
      })
    )
    render(
      <DesktopPresentationProvider>
        <DesktopCanvasShell>
          <DesktopCanvasPageEffect nativeSurface className="flex-1">
            <DesktopPageTitle
              title="OpenAI Workspace"
              subtitle="Native session"
            />
            <div data-testid="native-surface-anchor">Native placeholder</div>
          </DesktopCanvasPageEffect>
        </DesktopCanvasShell>
      </DesktopPresentationProvider>
    )
    const viewport = document.querySelector("[data-desktop-native-viewport]")
    expect(viewport).toHaveClass("overflow-hidden", "flex", "flex-col")
    expect(viewport).toContainElement(
      screen.getByTestId("native-surface-anchor")
    )
    expect(viewport?.querySelector('[data-slot="scroll-area"]')).toBeNull()
    expect(
      screen.queryByTestId("particle-scroll-page-effect")
    ).not.toBeInTheDocument()
    expect(
      viewport?.querySelector("[data-desktop-page-title]")
    ).toBeInTheDocument()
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

  it("keeps page title and subtitle visible with compact headers enabled", () => {
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify({ mode: "standard", compactPageHeader: true })
    )
    render(
      <DesktopPresentationProvider>
        <DesktopPageTitle title="Agents" subtitle="Managed agents" />
      </DesktopPresentationProvider>
    )
    const title = screen.getByLabelText("Agents page title")
    expect(title).toHaveClass("h-24")
    expect(screen.getByText("Agents")).toBeVisible()
    expect(screen.getByText("Managed agents")).toBeVisible()
    expect(title.querySelector("[data-canvas-art]")).toContainElement(
      screen.getByText("Managed agents")
    )
  })

  it.each([
    ["peel", "peel-page-effect"],
    ["particle-scroll", "particle-scroll-page-effect"],
    ["bend", "bend-page-effect"],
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
