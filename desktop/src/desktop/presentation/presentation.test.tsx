import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DesktopCanvasHero } from "./canvas-hero"
import { DesktopPresentationControls } from "./controls"
import { demoControls, resolveDemoProps } from "./demo-presets"
import {
  canvasBackgroundPresets,
  canvasEffects,
  DEFAULT_CANVAS_BACKGROUND,
  defaultPresentation,
  parsePresentationPreferences,
  PRESENTATION_STORAGE_KEY,
  resolveCanvasBackground,
  resolveCanvasRenderer,
} from "./model"
import { DesktopPresentationProvider, useDesktopPresentation } from "./state"

function Fixture() {
  const { preferences, effectiveRenderer, active } = useDesktopPresentation()
  return (
    <>
      <DesktopPresentationControls />
      <output data-testid="presentation-status">
        {preferences.mode}:{preferences.effect}:{effectiveRenderer}:
        {String(active)}
      </output>
      <DesktopCanvasHero title="Home" subtitle="Runtime connected" />
    </>
  )
}

function renderFixture(preferences?: unknown) {
  if (preferences) {
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify(preferences)
    )
  }
  return render(
    <DesktopPresentationProvider>
      <Fixture />
    </DesktopPresentationProvider>
  )
}

function reducedMotion(enabled = true) {
  const media = {
    matches: enabled,
    media: "(prefers-reduced-motion: reduce)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => media)
  )
  return media
}

describe("Desktop presentation preferences", () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.unstubAllGlobals()
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
    Object.defineProperty(window.navigator, "gpu", {
      configurable: true,
      value: undefined,
    })
    reducedMotion()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("defaults to the existing Standard renderer and safely ignores invalid storage", () => {
    expect(parsePresentationPreferences(null)).toEqual(defaultPresentation)
    expect(
      parsePresentationPreferences({
        mode: "script",
        renderer: "gpu",
        effect: "__proto__",
      })
    ).toEqual(defaultPresentation)

    renderFixture({ mode: "script", renderer: "gpu", effect: "__proto__" })
    expect(screen.getByTestId("presentation-status")).toHaveTextContent(
      "standard:grid:webgl:false"
    )
    expect(
      screen.queryByLabelText("Canvas presentation")
    ).not.toBeInTheDocument()
  })

  it("validates and persists independent card transparency and blur settings", () => {
    expect(defaultPresentation.cardTransparency).toBe(24)
    expect(defaultPresentation.cardBlur).toBe(50)
    expect(
      parsePresentationPreferences({ cardTransparency: -1 }).cardTransparency
    ).toBe(24)
    expect(
      parsePresentationPreferences({ cardTransparency: 101 }).cardTransparency
    ).toBe(24)
    expect(
      parsePresentationPreferences({ cardTransparency: Number.NaN })
        .cardTransparency
    ).toBe(24)
    expect(
      parsePresentationPreferences({ cardTransparency: 24.8 }).cardTransparency
    ).toBe(25)
    expect(
      parsePresentationPreferences({ cardTransparency: 0 }).cardTransparency
    ).toBe(0)
    expect(
      parsePresentationPreferences({ cardTransparency: 100 }).cardTransparency
    ).toBe(100)
    expect(
      parsePresentationPreferences({ glassBlur: 99 }).cardTransparency
    ).toBe(24)
    expect(parsePresentationPreferences({ cardBlur: -1 }).cardBlur).toBe(50)
    expect(parsePresentationPreferences({ cardBlur: 101 }).cardBlur).toBe(50)
    expect(
      parsePresentationPreferences({ cardBlur: Number.NaN }).cardBlur
    ).toBe(50)
    expect(parsePresentationPreferences({ cardBlur: 24.8 }).cardBlur).toBe(25)
    expect(parsePresentationPreferences({ cardBlur: 0 }).cardBlur).toBe(0)
    expect(parsePresentationPreferences({ cardBlur: 100 }).cardBlur).toBe(100)

    renderFixture({ mode: "canvas" })
    const transparency = screen.getByRole("spinbutton", {
      name: "Card transparency percentage",
    })
    const blur = screen.getByRole("spinbutton", {
      name: "Card blur percentage",
    })
    expect(
      screen.getByText(
        /these settings affect cards only, not the wallpaper, header or sidebar/i
      )
    ).toBeInTheDocument()
    expect(
      document.querySelector("[data-desktop-appearance-preview]")
    ).not.toBeInTheDocument()
    expect(screen.queryByText("Demo configuration")).not.toBeInTheDocument()
    expect(
      document.querySelector("[data-desktop-appearance-page] .max-h-64")
    ).not.toBeInTheDocument()
    expect(transparency).toHaveValue(24)
    expect(blur).toHaveValue(50)
    fireEvent.change(transparency, { target: { value: "75" } })
    expect(transparency).toHaveValue(75)
    expect(blur).toHaveValue(50)
    fireEvent.change(blur, { target: { value: "80" } })
    expect(blur).toHaveValue(80)
    expect(transparency).toHaveValue(75)
    fireEvent.click(screen.getByRole("radio", { name: "Background 4" }))
    expect(screen.getByRole("radio", { name: "Background 4" })).toBeChecked()
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .cardTransparency
    ).toBe(75)
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .cardBlur
    ).toBe(80)
    fireEvent.change(blur, { target: { value: "-1" } })
    expect(blur).toHaveValue(80)
  })

  it("registers all 29 screen effects without the 3D object showcase entries", () => {
    expect(canvasEffects).toHaveLength(29)
    expect(canvasEffects.map((effect) => effect.id)).not.toContain(
      "glass-object"
    )
    expect(
      canvasEffects.filter((effect) => effect.kind === "spotlight")
    ).toHaveLength(1)
    for (const effect of canvasEffects) {
      expect(demoControls[effect.id].length, effect.id).toBeGreaterThan(0)
    }
    expect(resolveDemoProps("liquid", {})).toMatchObject({
      simResolution: 128,
      dyeResolution: 512,
    })
    expect(resolveDemoProps("grid", {}).tint).toEqual([0, 85 / 255, 1])
    expect(resolveDemoProps("flame-wrap", {}).color).toBeDefined()
  })

  it("persists individual demo controls per effect and rejects malformed overrides", () => {
    const parsed = parsePresentationPreferences({
      mode: "canvas",
      options: {
        grid: { tileSize: 120, gap: -50, invalid: 123 },
        ripple: { trigger: "click" },
        __proto__: { title: "ignored" },
      },
    })
    expect(parsed.options.grid).toEqual({ tileSize: 120 })
    expect(parsed.options.ripple).toEqual({ trigger: "click" })
    expect(Object.keys(parsed.options)).toEqual(["grid", "ripple"])
    renderFixture({ mode: "canvas", effect: "grid", renderer: "webgl" })
    const tileSize = screen.getByRole("spinbutton", { name: "Tile size" })
    fireEvent.change(tileSize, { target: { value: "100" } })
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .options.grid.tileSize
    ).toBe(100)
    fireEvent.click(screen.getByRole("button", { name: "Reset" }))
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .options.grid
    ).toBeUndefined()
  })

  it("uses the default background and exposes a device image picker instead of a URL field", async () => {
    expect(defaultPresentation.background).toBe(DEFAULT_CANVAS_BACKGROUND)
    expect(canvasBackgroundPresets.map((preset) => preset.src)).toEqual([
      "/canvas-background-0.webp",
      "/canvas-background-1.webp",
      "/canvas-background-2.webp",
      "/canvas-background-3.webp",
    ])
    expect(
      parsePresentationPreferences({
        background: "/canvas-background-3.png",
      }).background
    ).toBe("/canvas-background-3.webp")
    expect(resolveCanvasBackground(DEFAULT_CANVAS_BACKGROUND)).toBe(
      DEFAULT_CANVAS_BACKGROUND
    )
    expect(resolveCanvasBackground("https://example.com/photo.jpg")).toBe(
      "https://example.com/photo.jpg"
    )
    expect(resolveCanvasBackground("javascript:alert(1)")).toBeNull()
    expect(resolveCanvasBackground("data:image/svg+xml,<svg/>")).toBeNull()
    expect(resolveCanvasBackground("//example.com/photo.jpg")).toBeNull()
    expect(resolveCanvasBackground("")).toBeNull()

    renderFixture()
    fireEvent.click(screen.getByRole("radio", { name: "Canvas" }))
    const background = screen.getByLabelText("Screen background")
    expect(background).toHaveAttribute("type", "file")
    const presets = screen.getByRole("radiogroup", {
      name: "Default backgrounds",
    })
    expect(presets).toBeInTheDocument()
    expect(screen.getByRole("radio", { name: "Background 2" })).toBeChecked()
    expect(presets.querySelectorAll("img")).toHaveLength(4)
    fireEvent.click(screen.getByRole("radio", { name: "Background 4" }))
    expect(screen.getByRole("radio", { name: "Background 4" })).toBeChecked()
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .background
    ).toBe("/canvas-background-3.webp")
    expect(
      screen.getByRole("button", { name: "Choose image" })
    ).toBeInTheDocument()
    const openPicker = vi.spyOn(background as HTMLInputElement, "click")
    fireEvent.click(screen.getByRole("button", { name: "Choose image" }))
    expect(openPicker).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole("button", { name: "Use default" }))
    expect(screen.getByRole("radio", { name: "Background 2" })).toBeChecked()
    expect(screen.getByRole("button", { name: "Use default" })).toBeDisabled()
    fireEvent.change(background, {
      target: {
        files: [new File(["bad"], "test.svg", { type: "image/svg+xml" })],
      },
    })
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Choose a JPEG, PNG, WebP, AVIF or GIF image."
    )
  })

  it("selects an effective renderer only after a real WebGPU capability check", () => {
    expect(resolveCanvasRenderer("auto", "checking")).toBe("webgl")
    expect(resolveCanvasRenderer("auto", "unavailable")).toBe("webgl")
    expect(resolveCanvasRenderer("webgpu", "unavailable")).toBe("webgl")
    expect(resolveCanvasRenderer("webgpu", "available")).toBe("webgpu")
    expect(resolveCanvasRenderer("webgl", "available")).toBe("webgl")
  })

  it("switches Standard / Canvas with the Localmode picker and persists settings locally", async () => {
    renderFixture()
    fireEvent.click(screen.getByRole("radio", { name: "Canvas" }))
    expect(screen.getByTestId("presentation-status")).toHaveTextContent(
      "canvas:grid:webgl:false"
    )
    const hero = screen.getByLabelText("Canvas presentation")
    expect(hero).toHaveAttribute("data-canvas-effect", "grid")
    expect(hero).toHaveAttribute("data-canvas-active", "false")
    await waitFor(() => {
      expect(
        JSON.parse(
          window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}"
        )
      ).toMatchObject({
        mode: "canvas",
        renderer: "auto",
        effect: "grid",
      })
    })
    fireEvent.click(screen.getByRole("radio", { name: "Standard" }))
    expect(
      screen.queryByLabelText("Canvas presentation")
    ).not.toBeInTheDocument()
  })

  it("applies another window's preferences without writing them back to storage", () => {
    renderFixture()
    const write = vi.spyOn(Storage.prototype, "setItem")
    const external = {
      mode: "canvas",
      renderer: "webgl",
      effect: "vhs",
      animate: false,
    }
    act(() =>
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: PRESENTATION_STORAGE_KEY,
          newValue: JSON.stringify(external),
        })
      )
    )
    expect(screen.getByTestId("presentation-status")).toHaveTextContent(
      "canvas:vhs:webgl:false"
    )
    expect(
      screen.getByRole("switch", { name: "Animate Canvas effects" })
    ).not.toBeChecked()
    expect(write).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("radio", { name: "Standard" }))
    expect(write).toHaveBeenCalledTimes(1)
    expect(JSON.parse(write.mock.calls[0][1])).toMatchObject({
      mode: "standard",
      effect: "vhs",
      animate: false,
    })
  })

  it("retains local animation preferences when browser storage is unavailable", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Storage is unavailable")
    })
    renderFixture()
    fireEvent.click(screen.getByRole("radio", { name: "Canvas" }))
    expect(screen.getByTestId("presentation-status")).toHaveTextContent(
      "canvas:grid"
    )
    expect(screen.getByLabelText("Canvas presentation")).toBeInTheDocument()
  })

  it("falls back to the matching standard effect when WebGPU is missing", async () => {
    renderFixture({ mode: "canvas", renderer: "webgpu", effect: "ripple" })
    await waitFor(() => {
      expect(
        screen.getByText(/WebGPU is unavailable in this WebView/)
      ).toBeInTheDocument()
    })
    const hero = screen.getByLabelText("Canvas presentation")
    expect(hero).toHaveAttribute("data-canvas-effect", "ripple")
    expect(hero).toHaveAttribute("data-canvas-renderer", "webgl")
    expect(hero.querySelector("canvas")).toBeNull()
  })

  it("uses WebGPU only with an available hardware or software adapter", async () => {
    Object.defineProperty(window.navigator, "gpu", {
      configurable: true,
      value: {
        requestAdapter: vi.fn(async () => ({
          requestDevice: vi.fn(async () => ({ destroy: vi.fn() })),
        })),
      },
    })
    renderFixture({ mode: "canvas", renderer: "auto", effect: "grid" })
    await waitFor(() => {
      expect(screen.getByLabelText("Canvas presentation")).toHaveAttribute(
        "data-canvas-renderer",
        "webgpu"
      )
    })
  })

  it("falls back to WebGL when WebGPU can enumerate an adapter but cannot create a device", async () => {
    Object.defineProperty(window.navigator, "gpu", {
      configurable: true,
      value: {
        requestAdapter: vi.fn(async () => ({
          requestDevice: vi.fn(async () => {
            throw new Error("GPU device lost")
          }),
        })),
      },
    })
    renderFixture({ mode: "canvas", renderer: "webgpu", effect: "grid" })
    await waitFor(() =>
      expect(
        screen.getByText(/WebGPU is unavailable in this WebView/)
      ).toBeInTheDocument()
    )
    expect(screen.getByLabelText("Canvas presentation")).toHaveAttribute(
      "data-canvas-renderer",
      "webgl"
    )
  })

  it("can pause animation locally while retaining the Canvas art and selected renderer", async () => {
    reducedMotion(false)
    renderFixture({
      mode: "canvas",
      renderer: "webgl",
      effect: "glass",
      animate: false,
    })
    const hero = screen.getByLabelText("Canvas presentation")
    const animationToggle = screen.getByRole("switch", {
      name: "Animate Canvas effects",
    })
    expect(animationToggle).not.toBeChecked()
    expect(hero).toHaveAttribute("data-canvas-effect", "glass")
    expect(hero).toHaveAttribute("data-canvas-active", "false")
    fireEvent.click(animationToggle)
    await waitFor(() =>
      expect(
        JSON.parse(
          window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}"
        )
      ).toHaveProperty("animate", true)
    )
    expect(screen.getByTestId("presentation-status")).toHaveTextContent(
      "canvas:glass:webgl:true"
    )
  })

  it("keeps native WebView2 rectangles out of the canvas capture tree", () => {
    render(
      <DesktopPresentationProvider>
        <DesktopCanvasHero
          nativeSurface
          title="OpenAI"
          subtitle="Native ChatGPT"
        />
      </DesktopPresentationProvider>
    )
    expect(
      screen.queryByLabelText("Canvas presentation")
    ).not.toBeInTheDocument()
  })

  it("has a compact surface for utility screens instead of repeating a large dashboard hero", () => {
    render(
      <DesktopPresentationProvider>
        <DesktopCanvasHero
          title="Agents"
          subtitle="Managed executions and follow-up actions"
          target="Ubuntu-24.04"
          compact
        />
      </DesktopPresentationProvider>
    )
    // Standard never introduces an extra hero on utility screens.
    expect(
      screen.queryByLabelText("Canvas presentation")
    ).not.toBeInTheDocument()
  })

  it("pauses an offscreen Canvas hero without changing the selected appearance", async () => {
    const callbacks: IntersectionObserverCallback[] = []
    class MockIntersectionObserver {
      constructor(callback: IntersectionObserverCallback) {
        callbacks.push(callback)
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver)
    reducedMotion(false)
    renderFixture({ mode: "canvas", renderer: "webgl", effect: "grid" })
    const hero = screen.getByLabelText("Canvas presentation")
    expect(callbacks).toHaveLength(1)
    await act(async () => {
      callbacks[0](
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver
      )
    })
    expect(hero).toHaveAttribute("data-canvas-active", "false")
    expect(screen.getByText("Paused")).toBeInTheDocument()
    expect(screen.getByTestId("presentation-status")).toHaveTextContent(
      "canvas:grid"
    )
  })
})
