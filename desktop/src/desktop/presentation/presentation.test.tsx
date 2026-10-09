import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DesktopCanvasHero } from "./canvas-hero"
import { DesktopAppearancePage } from "./appearance-page"
import { DesktopPresentationControls } from "./controls"
import { demoControls, resolveDemoProps } from "./default-presets"
import {
  canvasBackgroundPresets,
  canvasEffectGroups,
  canvasEffects,
  DEFAULT_CANVAS_BACKGROUND,
  defaultPresentation,
  parsePresentationPreferences,
  PRESENTATION_STORAGE_KEY,
  resolveCanvasBackground,
  resolveCanvasRenderer,
} from "./model"
import { DesktopPresentationProvider, useDesktopPresentation } from "./state"
import { DesktopMotionProvider } from "../motion/state"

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
    <DesktopMotionProvider>
      <DesktopPresentationProvider>
        <Fixture />
      </DesktopPresentationProvider>
    </DesktopMotionProvider>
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

function simulateFullCanvasSupport() {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((
    kind: string
  ) =>
    kind === "webgl2"
      ? { getExtension: () => null }
      : kind === "2d"
        ? { drawElementImage: () => undefined }
        : null) as typeof HTMLCanvasElement.prototype.getContext)
  Object.defineProperty(HTMLCanvasElement.prototype, "requestPaint", {
    configurable: true,
    value: vi.fn(),
  })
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
    Reflect.deleteProperty(HTMLCanvasElement.prototype, "requestPaint")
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
    const transparency = screen.getByRole("slider", {
      name: "Card transparency",
    })
    const blur = screen.getByRole("slider", {
      name: "Card blur",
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
    expect(transparency).toHaveAttribute("aria-valuenow", "24")
    expect(blur).toHaveAttribute("aria-valuenow", "50")
    fireEvent.keyDown(transparency, { key: "End" })
    expect(transparency).toHaveAttribute("aria-valuenow", "100")
    expect(blur).toHaveAttribute("aria-valuenow", "50")
    fireEvent.keyDown(blur, { key: "Home" })
    expect(blur).toHaveAttribute("aria-valuenow", "0")
    expect(transparency).toHaveAttribute("aria-valuenow", "100")
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("radio", { name: "Background 4" }))
    expect(screen.getByRole("radio", { name: "Background 4" })).toBeChecked()
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .cardTransparency
    ).toBe(100)
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .cardBlur
    ).toBe(0)
  })

  it("defaults wallpaper blur to zero and persists it without changing card blur", () => {
    expect(defaultPresentation.backgroundBlur).toBe(0)
    expect(
      parsePresentationPreferences({ backgroundBlur: -1 }).backgroundBlur
    ).toBe(0)
    expect(
      parsePresentationPreferences({ backgroundBlur: 101 }).backgroundBlur
    ).toBe(0)
    expect(
      parsePresentationPreferences({ backgroundBlur: Number.NaN })
        .backgroundBlur
    ).toBe(0)
    expect(
      parsePresentationPreferences({ backgroundBlur: 45.7 }).backgroundBlur
    ).toBe(46)
    expect(
      parsePresentationPreferences({ backgroundBlur: 100 }).backgroundBlur
    ).toBe(100)

    renderFixture({ mode: "canvas" })
    const blur = screen.getByRole("slider", {
      name: "Background image blur",
    })
    const cardBlur = screen.getByRole("slider", { name: "Card blur" })
    expect(blur).toHaveAttribute("aria-valuenow", "0")
    expect(cardBlur).toHaveAttribute("aria-valuenow", "50")
    fireEvent.keyDown(blur, { key: "End" })
    expect(blur).toHaveAttribute("aria-valuenow", "100")
    expect(cardBlur).toHaveAttribute("aria-valuenow", "50")
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .backgroundBlur
    ).toBe(100)
  })

  it("registers all 29 screen effects without the 3D object showcase entries", () => {
    expect(canvasEffects).toHaveLength(29)
    expect(canvasEffects.map((effect) => effect.id)).not.toContain(
      "glass-object"
    )
    expect(canvasEffects.every((effect) => effect.kind === "screen")).toBe(true)
    for (const effect of canvasEffects) {
      expect(demoControls[effect.id].length, effect.id).toBeGreaterThan(0)
    }
    expect(resolveDemoProps("liquid", {})).toMatchObject({
      simResolution: 128,
      dyeResolution: 512,
    })
    expect(resolveDemoProps("grid", {}).tint).toEqual([0, 85 / 255, 1])
    expect(resolveDemoProps("flame-wrap", {}).color).toBeDefined()
    expect(resolveDemoProps("hex-float", {})).toHaveProperty("gapColor", "auto")
    expect(resolveDemoProps("hex-float", {})).not.toHaveProperty("gapMode")
    expect(resolveDemoProps("hex-float", {})).not.toHaveProperty("gapHex")
    expect(
      resolveDemoProps("hex-float", {
        "hex-float": { gapMode: "custom", gapHex: "#ff8040" },
      }).gapColor
    ).toEqual([1, 128 / 255, 64 / 255])
    expect(resolveDemoProps("shatter", {})).toHaveProperty(
      "gapColor",
      [0, 0, 0]
    )
    expect(
      resolveDemoProps("shatter", { shatter: { gap: "#00ff80" } }).gapColor
    ).toEqual([0, 1, 128 / 255])
    expect(resolveDemoProps("shatter", {})).not.toHaveProperty("gap")
  })

  it("groups all installed effects exactly by the upstream Canvas UI README sections", () => {
    const expected = {
      "Fluid & motion": [
        "liquid",
        "ripple",
        "cloth",
        "droplets",
        "bubble",
        "displacement",
      ],
      "Fire & energy": ["blaze", "flame-wrap", "force-field", "laser"],
      "Glass & optics": ["glass", "frost", "magnify", "bend", "peel", "clouds"],
      "Retro & glitch": [
        "vhs",
        "glitch",
        "retro-dither",
        "asciify",
        "decrypt-reveal",
        "glyph-rain",
      ],
      "Particles & structure": [
        "particle-reveal",
        "particle-scroll",
        "shatter",
        "grid",
        "hex-float",
        "canvas",
      ],
      Additional: ["ascii-sweep"],
    } as const
    expect(canvasEffectGroups).toEqual(Object.keys(expected))
    for (const [group, ids] of Object.entries(expected)) {
      expect(
        canvasEffects
          .filter((effect) => effect.group === group)
          .map((effect) => effect.id)
          .sort()
      ).toEqual([...ids].sort())
    }
  })

  it("shows README categories in the actual Appearance effect selector", async () => {
    simulateFullCanvasSupport()
    const originalScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = vi.fn()
    window.localStorage.setItem(
      PRESENTATION_STORAGE_KEY,
      JSON.stringify({ mode: "canvas", effect: "displacement" })
    )
    render(
      <DesktopMotionProvider>
        <DesktopPresentationProvider>
          <DesktopAppearancePage />
        </DesktopPresentationProvider>
      </DesktopMotionProvider>
    )
    await waitFor(() =>
      expect(screen.getByText("29 compatible effects")).toBeInTheDocument()
    )
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Canvas effect" }), {
      key: "ArrowDown",
    })
    for (const group of canvasEffectGroups) {
      expect(screen.getByText(group)).toBeInTheDocument()
    }
    Element.prototype.scrollIntoView = originalScrollIntoView
  })

  it("matches upstream Canvas UI playground defaults and preserves user overrides", async () => {
    simulateFullCanvasSupport()
    expect(demoControls.grid.find((c) => c.key === "tileSize")?.default).toBe(
      150
    )
    expect(
      demoControls["hex-float"].find((c) => c.key === "size")?.default
    ).toBe(160)
    expect(
      demoControls["glyph-rain"].find((c) => c.key === "cell")?.default
    ).toBe(15)
    expect(resolveDemoProps("grid", {}).tileSize).toBe(150)
    expect(resolveDemoProps("grid", { grid: { tileSize: 100 } }).tileSize).toBe(
      100
    )

    renderFixture({ mode: "canvas", effect: "grid", renderer: "webgl" })
    expect(
      await screen.findByRole("slider", { name: "Tile size" })
    ).toHaveAttribute("aria-valuenow", "150")
    fireEvent.keyDown(screen.getByRole("slider", { name: "Tile size" }), {
      key: "End",
    })
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .options.grid.tileSize
    ).toBe(160)
    fireEvent.click(screen.getByRole("button", { name: "Reset" }))
    expect(screen.getByRole("slider", { name: "Tile size" })).toHaveAttribute(
      "aria-valuenow",
      "150"
    )
  })

  it("persists individual demo controls per effect and rejects malformed overrides", async () => {
    simulateFullCanvasSupport()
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
    const tileSize = await screen.findByRole("slider", {
      name: "Tile size",
    })
    fireEvent.keyDown(tileSize, { key: "End" })
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .options.grid.tileSize
    ).toBe(160)
    fireEvent.click(screen.getByRole("button", { name: "Reset" }))
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .options.grid
    ).toBeUndefined()
  })

  it("persists native color picker selections and restores upstream Canvas defaults", async () => {
    simulateFullCanvasSupport()
    renderFixture({ mode: "canvas", effect: "grid", renderer: "webgl" })
    const tint = await screen.findByLabelText("Tint")
    expect(tint).toHaveAttribute("type", "color")
    expect(tint).toHaveValue("#0055ff")
    fireEvent.change(tint, { target: { value: "#ee8822" } })
    expect(tint).toHaveValue("#ee8822")
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .options.grid.tint
    ).toBe("#ee8822")
    fireEvent.click(
      screen.getByRole("button", { name: "Reset Tint to default" })
    )
    expect(tint).toHaveValue("#0055ff")
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .options.grid.tint
    ).toBe("#0055ff")
  })

  it("uses the default background and exposes a device image picker instead of a URL field", async () => {
    expect(defaultPresentation.background).toBe(DEFAULT_CANVAS_BACKGROUND)
    expect(canvasBackgroundPresets.map((preset) => preset.src)).toEqual([
      "https://images.unsplash.com/photo-1782977389500-dd7adad33ebe?q=80&w=2032&auto=format&fit=crop&ixlib=rb-4.1.0&ixid=M3wxMjA3fDB8MHxwaG90by1wYWdlfHx8fGVufDB8fHx8fA%3D%3D",
      "https://images.unsplash.com/photo-1782094002386-7d9ae1f49f50?q=80&w=1817&auto=format&fit=crop&ixlib=rb-4.1.0&ixid=M3wxMjA3fDB8MHxwaG90by1wYWdlfHx8fGVufDB8fHx8fA%3D%3D",
      "https://images.unsplash.com/photo-1781499455083-6ccc3beb20cd?q=80&w=1809&auto=format&fit=crop&ixlib=rb-4.1.0&ixid=M3wxMjA3fDB8MHxwaG90by1wYWdlfHx8fGVufDB8fHx8fA%3D%3D",
      "https://images.unsplash.com/photo-1779684474703-5c0519bcf7e8?q=80&w=2703&auto=format&fit=crop&ixlib=rb-4.1.0&ixid=M3wxMjA3fDB8MHxwaG90by1wYWdlfHx8fGVufDB8fHx8fA%3D%3D",
    ])
    expect(
      parsePresentationPreferences({
        background: "/canvas-background-3.png",
      }).background
    ).toBe(canvasBackgroundPresets[3].src)
    expect(
      parsePresentationPreferences({
        background: "/canvas-background-1.webp",
      }).background
    ).toBe(DEFAULT_CANVAS_BACKGROUND)
    expect(
      parsePresentationPreferences({ background: "local" }).background
    ).toBe("local")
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
    expect(presets.querySelectorAll("img")[1]).toHaveAttribute(
      "src",
      DEFAULT_CANVAS_BACKGROUND
    )
    expect(
      screen.getByText("Unsplash backgrounds require an internet connection.")
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("radio", { name: "Background 4" }))
    expect(screen.getByRole("radio", { name: "Background 4" })).toBeChecked()
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .background
    ).toBe(canvasBackgroundPresets[3].src)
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
    expect(resolveCanvasRenderer("auto", "available")).toBe("webgl")
    expect(resolveCanvasRenderer("webgpu", "unavailable")).toBe("webgl")
    expect(resolveCanvasRenderer("webgpu", "available")).toBe("webgpu")
    expect(resolveCanvasRenderer("webgl", "available")).toBe("webgl")
  })

  it("switches Standard / Canvas with the Localmode picker and persists settings locally", async () => {
    simulateFullCanvasSupport()
    renderFixture()
    fireEvent.click(screen.getByRole("radio", { name: "Canvas" }))
    expect(screen.getByTestId("presentation-status")).toHaveTextContent(
      "canvas:grid:webgl:false"
    )
    const hero = screen.getByLabelText("Canvas presentation")
    await waitFor(() =>
      expect(hero).toHaveAttribute("data-canvas-effect", "grid")
    )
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

  it("hides incomplete effects when WebGPU is missing and HTML capture is unavailable", async () => {
    renderFixture({ mode: "canvas", renderer: "webgpu", effect: "ripple" })
    await waitFor(() => {
      expect(
        screen.getByText(/WebGPU is unavailable in this WebView/)
      ).toBeInTheDocument()
    })
    expect(
      await screen.findByText(/No fully supported Canvas effects are available/)
    ).toBeInTheDocument()
    const hero = screen.getByLabelText("Canvas presentation")
    expect(hero).toHaveAttribute("data-canvas-effect", "none")
    expect(hero).toHaveAttribute("data-canvas-renderer", "none")
    expect(hero.querySelector("canvas")).toBeNull()
  })

  it("hides effects when no GPU renderer is available, retaining saved preferences and wallpaper", async () => {
    renderFixture({ mode: "canvas", renderer: "webgl", effect: "glitch" })
    expect(
      await screen.findByText(
        /No fully supported Canvas effects are available in this WebView/
      )
    ).toBeInTheDocument()
    expect(screen.getByText("0 compatible effects")).toBeInTheDocument()
    expect(
      screen.queryByRole("combobox", { name: "Canvas effect" })
    ).not.toBeInTheDocument()
    expect(screen.queryByText("Effect settings")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Choose image" })).toBeEnabled()
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
    ).toMatchObject({ mode: "canvas", effect: "glitch" })
  })

  it("hides all incomplete effects when HTML capture is missing even if WebGL works", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((
      kind: string
    ) =>
      kind === "webgl2"
        ? { getExtension: () => null }
        : null) as typeof HTMLCanvasElement.prototype.getContext)
    renderFixture({ mode: "canvas", renderer: "webgl", effect: "glitch" })
    expect(await screen.findByText("0 compatible effects")).toBeInTheDocument()
    expect(
      screen.queryByRole("combobox", { name: "Canvas effect" })
    ).not.toBeInTheDocument()
    expect(
      await screen.findByText(/Unsupported effects are hidden/)
    ).toBeInTheDocument()
    expect(screen.queryByText("Effect settings")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Choose image" })).toBeEnabled()
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
    ).toMatchObject({ mode: "canvas", effect: "glitch" })
  })

  it("uses WebGPU only with an available hardware or software adapter", async () => {
    simulateFullCanvasSupport()
    Object.defineProperty(window.navigator, "gpu", {
      configurable: true,
      value: {
        requestAdapter: vi.fn(async () => ({
          requestDevice: vi.fn(async () => ({ destroy: vi.fn() })),
        })),
      },
    })
    renderFixture({ mode: "canvas", renderer: "webgpu", effect: "grid" })
    await waitFor(() => {
      expect(screen.getByLabelText("Canvas presentation")).toHaveAttribute(
        "data-canvas-renderer",
        "webgpu"
      )
    })
  })

  it("falls back to WebGL when WebGPU can enumerate an adapter but cannot create a device", async () => {
    simulateFullCanvasSupport()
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
    simulateFullCanvasSupport()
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
    await waitFor(() =>
      expect(hero).toHaveAttribute("data-canvas-effect", "glass")
    )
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
    simulateFullCanvasSupport()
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
    await waitFor(() => expect(screen.getByText("Paused")).toBeInTheDocument())
    expect(screen.getByTestId("presentation-status")).toHaveTextContent(
      "canvas:grid"
    )
  })
})
