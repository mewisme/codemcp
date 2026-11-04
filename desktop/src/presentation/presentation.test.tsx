import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DesktopMotionProvider } from "../motion/state"
import { DesktopAppearancePage } from "./appearance-page"
import { DesktopCanvasHero } from "./canvas-hero"
import { DesktopPresentationControls } from "./controls"
import { demoControls, resolveDemoProps } from "./default-presets"
import {
  canvasBackgroundPresets,
  canvasEffectGroups,
  canvasEffects,
  DEFAULT_CANVAS_BACKGROUND,
  defaultPresentation,
  MAX_RECENT_CANVAS_BACKGROUNDS,
  parsePresentationPreferences,
  PRESENTATION_STORAGE_KEY,
  recentCanvasBackgrounds,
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
    <DesktopMotionProvider>
      <DesktopPresentationProvider>
        <Fixture />
      </DesktopPresentationProvider>
    </DesktopMotionProvider>
  )
}

function openAppearanceTab(
  name: "General" | "Wallpaper & surfaces" | "Effects & rendering"
) {
  const tab = screen.getByRole("tab", { name })
  fireEvent.mouseDown(tab, { button: 0, ctrlKey: false })
  fireEvent.click(tab)
  expect(tab).toHaveAttribute("aria-selected", "true")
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

  it("parses Desktop header layout with a backward-compatible default", () => {
    expect(defaultPresentation.headerLayout).toBe("header")
    expect(parsePresentationPreferences({}).headerLayout).toBe("header")
    expect(
      parsePresentationPreferences({ headerLayout: "titlebar" }).headerLayout
    ).toBe("titlebar")
    expect(
      parsePresentationPreferences({ headerLayout: "header" }).headerLayout
    ).toBe("header")
    for (const invalid of ["floating", "TITLEBAR", false, null, 1]) {
      expect(
        parsePresentationPreferences({ headerLayout: invalid }).headerLayout
      ).toBe("header")
    }
  })

  it("loads and persists Desktop header layout through appearance preferences", () => {
    const { unmount } = renderFixture({
      mode: "standard",
      headerLayout: "titlebar",
    })
    const layout = screen.getByRole("radiogroup", {
      name: "Desktop header layout",
    })
    expect(
      document.querySelector("[data-desktop-header-layout]")
    ).toContainElement(layout)
    expect(screen.getByRole("radio", { name: "Titlebar" })).toBeChecked()
    fireEvent.click(screen.getByRole("radio", { name: "Header" }))
    expect(screen.getByRole("radio", { name: "Header" })).toBeChecked()
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
    ).toMatchObject({
      headerLayout: "header",
      mode: "standard",
    })
    fireEvent.click(screen.getByRole("radio", { name: "Titlebar" }))
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
    ).toMatchObject({ headerLayout: "titlebar" })

    unmount()
    renderFixture()
    expect(screen.getByRole("radio", { name: "Titlebar" })).toBeChecked()
  })

  it("keeps the entire ChatGPT Canvas sync disabled by default and migrates the old effect setting", () => {
    expect(defaultPresentation.syncCanvasToWebView).toBe(false)
    expect(
      parsePresentationPreferences({ syncCanvasToWebView: "true" })
        .syncCanvasToWebView
    ).toBe(false)
    expect(
      parsePresentationPreferences({ syncCanvasToWebView: true })
        .syncCanvasToWebView
    ).toBe(true)
    expect(
      parsePresentationPreferences({ syncCanvasEffectToWebView: true })
        .syncCanvasToWebView
    ).toBe(true)
    expect(
      parsePresentationPreferences({
        syncCanvasToWebView: false,
        syncCanvasEffectToWebView: true,
      }).syncCanvasToWebView
    ).toBe(false)
    expect(
      parsePresentationPreferences({ syncCanvasEffectToWebView: true })
    ).not.toHaveProperty("syncCanvasEffectToWebView")
    renderFixture({ mode: "canvas" })
    const toggle = screen.getByRole("switch", {
      name: "Sync Canvas to ChatGPT WebView",
    })
    expect(toggle).not.toBeChecked()
    expect(
      screen.getByText(/Theme always follows CodeMCP on primary and subagent/i)
    ).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(toggle).toBeChecked()
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .syncCanvasToWebView
    ).toBe(true)
  })

  it("groups Appearance in responsive child tabs without changing the saved presentation", () => {
    renderFixture()
    expect(
      screen.getByRole("tablist", { name: "Appearance categories" })
    ).toBeInTheDocument()
    expect(screen.getByRole("tab", { name: "General" })).toHaveAttribute(
      "aria-selected",
      "true"
    )
    expect(
      screen.queryByRole("tab", { name: "Wallpaper & surfaces" })
    ).not.toBeInTheDocument()
    expect(screen.getByText("Motion & interactions")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("radio", { name: "Canvas" }))
    openAppearanceTab("Wallpaper & surfaces")
    expect(screen.getByText("Surface material")).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Choose image" })
    ).toBeInTheDocument()
    expect(screen.queryByText("Motion & interactions")).not.toBeInTheDocument()

    openAppearanceTab("Effects & rendering")
    expect(screen.getByText("Canvas effects")).toBeInTheDocument()
    expect(screen.getByText("Rendering")).toBeInTheDocument()
    expect(screen.queryByText("Surface material")).not.toBeInTheDocument()

    openAppearanceTab("General")
    fireEvent.click(screen.getByRole("radio", { name: "Standard" }))
    expect(
      screen.queryByRole("tab", { name: "Effects & rendering" })
    ).not.toBeInTheDocument()
    expect(
      screen.getByText(/Standard uses the native shadcn interface/)
    ).toBeInTheDocument()
  })

  it("validates and persists independent surface transparency and blur settings", () => {
    expect(defaultPresentation.surfaceTransparency).toBe(24)
    expect(defaultPresentation.surfaceBlur).toBe(50)
    expect(
      parsePresentationPreferences({ surfaceTransparency: -1 })
        .surfaceTransparency
    ).toBe(24)
    expect(
      parsePresentationPreferences({ surfaceTransparency: 101 })
        .surfaceTransparency
    ).toBe(24)
    expect(
      parsePresentationPreferences({ surfaceTransparency: Number.NaN })
        .surfaceTransparency
    ).toBe(24)
    expect(
      parsePresentationPreferences({ surfaceTransparency: 24.8 })
        .surfaceTransparency
    ).toBe(25)
    expect(
      parsePresentationPreferences({ surfaceTransparency: 0 })
        .surfaceTransparency
    ).toBe(0)
    expect(
      parsePresentationPreferences({ surfaceTransparency: 100 })
        .surfaceTransparency
    ).toBe(100)
    expect(
      parsePresentationPreferences({ glassBlur: 99 }).surfaceTransparency
    ).toBe(24)
    expect(parsePresentationPreferences({ surfaceBlur: -1 }).surfaceBlur).toBe(
      50
    )
    expect(parsePresentationPreferences({ surfaceBlur: 101 }).surfaceBlur).toBe(
      50
    )
    expect(
      parsePresentationPreferences({ surfaceBlur: Number.NaN }).surfaceBlur
    ).toBe(50)
    expect(
      parsePresentationPreferences({ surfaceBlur: 24.8 }).surfaceBlur
    ).toBe(25)
    expect(parsePresentationPreferences({ surfaceBlur: 0 }).surfaceBlur).toBe(0)
    expect(parsePresentationPreferences({ surfaceBlur: 100 }).surfaceBlur).toBe(
      100
    )

    renderFixture({ mode: "canvas" })
    openAppearanceTab("Wallpaper & surfaces")
    const transparency = screen.getByRole("slider", {
      name: "Surface transparency",
    })
    const blur = screen.getByRole("slider", {
      name: "Surface blur",
    })
    expect(
      screen.getByText(
        /these settings affect cards, dialogs and floating menus, not the wallpaper, header or sidebar/i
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
    fireEvent.click(screen.getByRole("button", { name: "Default backgrounds" }))
    fireEvent.click(screen.getByRole("radio", { name: "Background 4" }))
    expect(screen.getByRole("radio", { name: "Background 4" })).toBeChecked()
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .surfaceTransparency
    ).toBe(100)
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .surfaceBlur
    ).toBe(0)
  })

  it("migrates legacy card settings without overriding newer surface settings", () => {
    expect(
      parsePresentationPreferences({ cardTransparency: 72, cardBlur: 38 })
    ).toMatchObject({
      surfaceTransparency: 72,
      surfaceBlur: 38,
    })
    expect(
      parsePresentationPreferences({
        cardTransparency: 72,
        cardBlur: 38,
        surfaceTransparency: 15,
        surfaceBlur: 65,
      })
    ).toMatchObject({ surfaceTransparency: 15, surfaceBlur: 65 })
    const migrated = parsePresentationPreferences({
      cardTransparency: 72,
      cardBlur: 38,
    })
    expect(migrated).not.toHaveProperty("cardTransparency")
    expect(migrated).not.toHaveProperty("cardBlur")
  })

  it("supports Canvas mode without a GPU effect while keeping material and wallpaper preferences", () => {
    expect(
      parsePresentationPreferences({ mode: "canvas", effect: "none" })
    ).toMatchObject({
      mode: "canvas",
      effect: "none",
    })
    renderFixture({
      mode: "canvas",
      effect: "none",
      surfaceTransparency: 80,
      surfaceBlur: 65,
    })
    openAppearanceTab("Wallpaper & surfaces")
    expect(screen.getByTestId("presentation-status")).toHaveTextContent(
      "canvas:none"
    )
    expect(
      screen.getByRole("slider", { name: "Surface transparency" })
    ).toHaveAttribute("aria-valuenow", "80")
    expect(
      screen.getByRole("slider", { name: "Surface blur" })
    ).toHaveAttribute("aria-valuenow", "65")
    openAppearanceTab("Effects & rendering")
    expect(
      screen.getByRole("combobox", { name: "Canvas effect" })
    ).toHaveTextContent("None")
    expect(screen.getByText(/No animation or shader/)).toBeInTheDocument()
    expect(screen.queryByText("Effect settings")).not.toBeInTheDocument()
    Element.prototype.scrollIntoView = vi.fn()
    fireEvent.click(screen.getByRole("combobox", { name: "Canvas effect" }))
    fireEvent.click(screen.getByRole("option", { name: "None" }))
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
    ).toMatchObject({
      mode: "canvas",
      effect: "none",
      surfaceTransparency: 80,
      surfaceBlur: 65,
    })
  })

  it("defaults wallpaper blur to zero and persists it without changing surface blur", () => {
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
    openAppearanceTab("Wallpaper & surfaces")
    const blur = screen.getByRole("slider", {
      name: "Background image blur",
    })
    const surfaceBlur = screen.getByRole("slider", { name: "Surface blur" })
    expect(blur).toHaveAttribute("aria-valuenow", "0")
    expect(surfaceBlur).toHaveAttribute("aria-valuenow", "50")
    fireEvent.keyDown(blur, { key: "End" })
    expect(blur).toHaveAttribute("aria-valuenow", "100")
    expect(surfaceBlur).toHaveAttribute("aria-valuenow", "50")
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .backgroundBlur
    ).toBe(100)
  })

  it("registers all 29 screen effects without the 3D object showcase entries", () => {
    expect(canvasEffects).toHaveLength(27)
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
      "Fire & energy": ["blaze", "flame-wrap", "force-field"],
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
    openAppearanceTab("Effects & rendering")
    await waitFor(() =>
      expect(screen.getByText("27 compatible effects")).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole("combobox", { name: "Canvas effect" }))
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
      demoControls["glyph-rain"].find((c) => c.key === "cell")?.default
    ).toBe(15)
    expect(resolveDemoProps("grid", {}).tileSize).toBe(150)
    expect(resolveDemoProps("grid", { grid: { tileSize: 100 } }).tileSize).toBe(
      100
    )

    renderFixture({ mode: "canvas", effect: "grid", renderer: "webgl" })
    openAppearanceTab("Effects & rendering")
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
    openAppearanceTab("Effects & rendering")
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

  it("persists Canvas UI color wheel selections and restores upstream Canvas defaults", async () => {
    simulateFullCanvasSupport()
    renderFixture({ mode: "canvas", effect: "grid", renderer: "webgl" })
    openAppearanceTab("Effects & rendering")
    const tint = await screen.findByRole("button", { name: "Tint color" })
    expect(tint).toHaveTextContent("#0055ff")
    expect(tint).toHaveAttribute("aria-haspopup", "dialog")
    fireEvent.click(tint)
    expect(
      screen.getByRole("dialog", { name: "Color picker" })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("slider", { name: "Hue and saturation" })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("slider", { name: "Brightness" })
    ).toBeInTheDocument()
    const hex = screen.getByRole("textbox", { name: "Hex color" })
    fireEvent.change(hex, { target: { value: "#ee8822" } })
    fireEvent.blur(hex)
    expect(tint).toHaveTextContent("#ee8822")
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .options.grid.tint
    ).toBe("#ee8822")
    fireEvent.click(
      screen.getByRole("button", { name: "Reset Tint to default" })
    )
    expect(tint).toHaveTextContent("#0055ff")
    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .options.grid.tint
    ).toBe("#0055ff")
  })

  it("uses the default background and exposes a device image picker instead of a URL field", async () => {
    expect(defaultPresentation.background).toBe(DEFAULT_CANVAS_BACKGROUND)
    expect(canvasBackgroundPresets.map((preset) => preset.src)).toEqual([
      "/backgrounds/background-1.webp",
      "/backgrounds/background-2.webp",
      "/backgrounds/background-3.webp",
      "/backgrounds/background-4.webp",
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
    openAppearanceTab("Wallpaper & surfaces")
    const background = screen.getByLabelText("Screen background")
    expect(background).toHaveAttribute("type", "file")
    expect(
      screen.queryByRole("radiogroup", { name: "Default backgrounds" })
    ).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Default backgrounds" }))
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

  it("remembers recent wallpaper selections across mounts and moves reselected items to the front", () => {
    const view = renderFixture({ mode: "canvas" })
    openAppearanceTab("Wallpaper & surfaces")
    expect(
      screen.queryByRole("group", { name: "Recent backgrounds" })
    ).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Default backgrounds" }))
    fireEvent.click(screen.getByRole("radio", { name: "Background 4" }))
    expect(
      screen.queryByRole("group", { name: "Recent backgrounds" })
    ).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Recents" }))
    expect(
      screen.getByRole("group", { name: "Recent backgrounds" })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Use recent Background 4" })
    ).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(screen.getByRole("radio", { name: "Background 1" }))
    fireEvent.click(
      screen.getByRole("button", { name: "Use recent Background 4" })
    )

    expect(
      JSON.parse(window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "{}")
        .recentBackgrounds
    ).toEqual([
      canvasBackgroundPresets[3].src,
      canvasBackgroundPresets[0].src,
      DEFAULT_CANVAS_BACKGROUND,
    ])
    view.unmount()
    renderFixture()
    expect(screen.getByRole("radio", { name: "Canvas" })).toBeChecked()
    openAppearanceTab("Wallpaper & surfaces")
    fireEvent.click(screen.getByRole("button", { name: "Recents" }))
    expect(
      screen.getByRole("button", { name: "Use recent Background 4" })
    ).toHaveAttribute("aria-pressed", "true")
  })

  it("limits recents to eight unique supported backgrounds and rejects invalid saved IDs", () => {
    const localIDs = Array.from(
      { length: 12 },
      (_, index) => `local:${String(index).padStart(36, "0")}`
    )
    expect(recentCanvasBackgrounds(...localIDs, localIDs[0])).toEqual(
      localIDs.slice(0, MAX_RECENT_CANVAS_BACKGROUNDS)
    )
    expect(
      parsePresentationPreferences({
        recentBackgrounds: [
          "local:../escape",
          "javascript:alert(1)",
          localIDs[0],
          localIDs[0],
          DEFAULT_CANVAS_BACKGROUND,
        ],
      }).recentBackgrounds
    ).toEqual([localIDs[0], DEFAULT_CANVAS_BACKGROUND])
  })

  it("selects an effective renderer only after a real WebGPU capability check", () => {
    expect(resolveCanvasRenderer("auto", "checking")).toBe("webgl")
    expect(resolveCanvasRenderer("auto", "unavailable")).toBe("webgl")
    expect(resolveCanvasRenderer("auto", "available")).toBe("webgl")
    expect(resolveCanvasRenderer("webgpu", "unavailable")).toBe("webgl")
    expect(resolveCanvasRenderer("webgpu", "available")).toBe("webgpu")
    expect(resolveCanvasRenderer("webgl", "available")).toBe("webgl")
  })

  it("keeps Display mode inline with settings controls and persists Standard / Canvas", async () => {
    simulateFullCanvasSupport()
    renderFixture()
    const displayTrack = document.querySelector("[data-desktop-display-mode]")
    expect(displayTrack).toHaveAttribute("data-slot", "desktop-control-track")
    expect(displayTrack).toHaveClass("flex", "items-center", "h-9")
    expect(displayTrack).toHaveTextContent("Desktop display mode")
    expect(displayTrack).toContainElement(
      screen.getByRole("radiogroup", { name: "Desktop display mode" })
    )
    expect(
      displayTrack?.querySelector("[data-slot='field-label']")
    ).toBeInTheDocument()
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

  it("applies another window's preferences without writing them back to storage", async () => {
    renderFixture()
    const write = vi.spyOn(window.localStorage, "setItem")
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
    openAppearanceTab("Effects & rendering")
    expect(
      screen.getByRole("switch", { name: "Animate Canvas effects" })
    ).not.toBeChecked()
    expect(write).not.toHaveBeenCalled()
    openAppearanceTab("General")
    await userEvent.setup().click(screen.getByRole("radio", { name: "Standard" }))
    expect(screen.getByTestId("presentation-status")).toHaveTextContent("standard:vhs:webgl:false")
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    expect(JSON.parse(write.mock.calls[0][1])).toMatchObject({
      mode: "standard",
      effect: "vhs",
      animate: false,
    })
  })

  it("retains local animation preferences when browser storage is unavailable", () => {
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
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
    openAppearanceTab("Effects & rendering")
    await waitFor(() => {
      expect(
        screen.getByText(/WebGPU is unavailable in this WebView/)
      ).toBeInTheDocument()
    })
    expect(screen.getByText("Canvas effects")).toBeInTheDocument()
    const hero = screen.getByLabelText("Canvas presentation")
    expect(hero).toHaveAttribute("data-canvas-effect", "none")
    expect(hero).toHaveAttribute("data-canvas-renderer", "none")
    expect(hero.querySelector("canvas")).toBeNull()
  })

  it("hides effects when no GPU renderer is available, retaining saved preferences and wallpaper", async () => {
    renderFixture({ mode: "canvas", renderer: "webgl", effect: "glitch" })
    openAppearanceTab("Effects & rendering")
    expect(screen.getByText("Canvas effects")).toBeInTheDocument()
    expect(screen.getByText("Canvas effects")).toBeInTheDocument()
    expect(
      screen.getByRole("combobox", { name: "Canvas effect" })
    ).toBeEnabled()
    expect(screen.queryByText("Effect settings")).not.toBeInTheDocument()
    openAppearanceTab("Wallpaper & surfaces")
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
    openAppearanceTab("Effects & rendering")
    await screen.findByText(/Unsupported effects are hidden/)
    expect(screen.getByText("Canvas effects")).toBeInTheDocument()
    expect(
      screen.getByRole("combobox", { name: "Canvas effect" })
    ).toBeEnabled()
    expect(
      await screen.findByText(/Unsupported effects are hidden/)
    ).toBeInTheDocument()
    expect(screen.queryByText("Effect settings")).not.toBeInTheDocument()
    openAppearanceTab("Wallpaper & surfaces")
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
    openAppearanceTab("Effects & rendering")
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
    openAppearanceTab("Effects & rendering")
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
