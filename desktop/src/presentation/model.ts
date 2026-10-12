import { demoControls, type DemoOptions } from "./default-presets"

export type PresentationMode = "standard" | "canvas"
export type HeaderLayout = "header" | "titlebar"
export type CanvasRenderer = "auto" | "webgl" | "webgpu"
export type CanvasEffect = (typeof canvasEffects)[number]["id"]

export interface DesktopPresentationPreferences {
  mode: PresentationMode
  headerLayout: HeaderLayout
  renderer: CanvasRenderer
  effect: CanvasEffect | "none"
  animate: boolean
  syncCanvasToWebView: boolean
  compactPageHeader: boolean
  surfaceTransparency: number
  surfaceBlur: number
  backgroundBlur: number
  background: string
  recentBackgrounds: string[]
  options: DemoOptions
}

export type WebGPUCapability = "checking" | "available" | "unavailable"

export const PRESENTATION_STORAGE_KEY = "codemcp-desktop-presentation-v1"

/** Bundled WebP wallpapers, available offline. */
export const canvasBackgroundPresets = [
  {
    src: "/backgrounds/background-1.webp",
    label: "Background 1",
  },
  {
    src: "/backgrounds/background-2.webp",
    label: "Background 2",
  },
  {
    src: "/backgrounds/background-3.webp",
    label: "Background 3",
  },
  {
    src: "/backgrounds/background-4.webp",
    label: "Background 4",
  },
] as const

export const DEFAULT_CANVAS_BACKGROUND = canvasBackgroundPresets[1].src
export const MAX_RECENT_CANVAS_BACKGROUNDS = 8

export function isLocalCanvasBackground(value: string): boolean {
  return value === "local" || /^local:[0-9a-f-]{36}$/.test(value)
}

function validRecentBackground(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (isLocalCanvasBackground(value) ||
      canvasBackgroundPresets.some((preset) => preset.src === value))
  )
}

export function recentCanvasBackgrounds(...values: string[]): string[] {
  return [...new Set(values.filter(validRecentBackground))].slice(
    0,
    MAX_RECENT_CANVAS_BACKGROUNDS
  )
}

export const defaultPresentation: Readonly<DesktopPresentationPreferences> = {
  mode: "standard",
  headerLayout: "header",
  renderer: "auto",
  effect: "grid",
  animate: true,
  syncCanvasToWebView: false,
  compactPageHeader: false,
  surfaceTransparency: 24,
  surfaceBlur: 50,
  backgroundBlur: 0,
  background: DEFAULT_CANVAS_BACKGROUND,
  recentBackgrounds: [],
  options: {},
}

/** Categories mirror the public Canvas UI README, with installed extras separate. */
export const canvasEffectGroups = [
  "Fluid & motion",
  "Fire & energy",
  "Glass & optics",
  "Retro & glitch",
  "Particles & structure",
  "Additional",
] as const

export type CanvasEffectGroup = (typeof canvasEffectGroups)[number]

export const canvasEffects = [
  {
    id: "grid",
    label: "Grid",
    description: "3D tiles rippling around the cursor",
    group: "Particles & structure",
    kind: "screen",
  },
  {
    id: "ripple",
    label: "Ripple",
    description: "Click and hover water ripples",
    group: "Fluid & motion",
    kind: "screen",
  },
  {
    id: "clouds",
    label: "Clouds",
    description: "Cursor-driven atmospheric mist",
    group: "Glass & optics",
    kind: "screen",
  },
  {
    id: "displacement",
    label: "Displacement",
    description: "Reactive grid shear distortion",
    group: "Fluid & motion",
    kind: "screen",
  },
  {
    id: "bend",
    label: "Bend",
    description: "Page bends during scrolling",
    group: "Glass & optics",
    kind: "screen",
  },
  {
    id: "cloth",
    label: "Cloth",
    description: "Interactive fabric simulation",
    group: "Fluid & motion",
    kind: "screen",
  },
  {
    id: "droplets",
    label: "Droplets",
    description: "Rain refraction over the page",
    group: "Fluid & motion",
    kind: "screen",
  },
  {
    id: "bubble",
    label: "Bubble",
    description: "Cursor-following liquid metaball",
    group: "Fluid & motion",
    kind: "screen",
  },
  {
    id: "particle-scroll",
    label: "Particle Scroll",
    description: "Scroll-driven particle dissolution",
    group: "Particles & structure",
    kind: "screen",
  },
  {
    id: "peel",
    label: "Peel",
    description: "3D page peeling interaction",
    group: "Glass & optics",
    kind: "screen",
  },
  {
    id: "shatter",
    label: "Shatter",
    description: "Glass shard interactions",
    group: "Particles & structure",
    kind: "screen",
  },
  {
    id: "force-field",
    label: "Force Field",
    description: "Interactive electric shielding",
    group: "Fire & energy",
    kind: "screen",
  },
  {
    id: "magnify",
    label: "Magnify",
    description: "Scanner lens and click ripples",
    group: "Glass & optics",
    kind: "screen",
  },
  {
    id: "glitch",
    label: "Glitch",
    description: "Digital signal distortion",
    group: "Retro & glitch",
    kind: "screen",
  },
  {
    id: "retro-dither",
    label: "Retro Dither",
    description: "Retro halftone processing",
    group: "Retro & glitch",
    kind: "screen",
  },
  {
    id: "ascii-sweep",
    label: "ASCII Sweep",
    description: "ASCII scan across content",
    group: "Additional",
    kind: "screen",
  },
  {
    id: "glyph-rain",
    label: "Glyph Rain",
    description: "Reactive matrix-style glyphs",
    group: "Retro & glitch",
    kind: "screen",
  },
  {
    id: "decrypt-reveal",
    label: "Decrypt Reveal",
    description: "Cursor-controlled ASCII decrypt",
    group: "Retro & glitch",
    kind: "screen",
  },
  {
    id: "vhs",
    label: "VHS",
    description: "Analog videotape glitches",
    group: "Retro & glitch",
    kind: "screen",
  },
  {
    id: "asciify",
    label: "Asciify",
    description: "ASCII lens over content",
    group: "Retro & glitch",
    kind: "screen",
  },
  {
    id: "blaze",
    label: "Blaze",
    description: "Particles, fire and rising smoke",
    group: "Fire & energy",
    kind: "screen",
  },
  {
    id: "flame-wrap",
    label: "Flame Wrap",
    description: "Flaming border around the screen",
    group: "Fire & energy",
    kind: "screen",
  },
  {
    id: "canvas",
    label: "Canvas",
    description: "Brush-driven painting texture",
    group: "Particles & structure",
    kind: "screen",
  },
  {
    id: "glass",
    label: "Glass",
    description: "Refractive glass lens",
    group: "Glass & optics",
    kind: "screen",
  },
  {
    id: "frost",
    label: "Frost",
    description: "Melting frozen pane",
    group: "Glass & optics",
    kind: "screen",
  },
  {
    id: "liquid",
    label: "Liquid",
    description: "Cursor-driven fluid simulation",
    group: "Fluid & motion",
    kind: "screen",
  },
  {
    id: "particle-reveal",
    label: "Particle Reveal",
    description: "Reveal content from particles",
    group: "Particles & structure",
    kind: "screen",
  },
] as const

const modes: readonly PresentationMode[] = ["standard", "canvas"]
const headerLayouts: readonly HeaderLayout[] = ["header", "titlebar"]
const renderers: readonly CanvasRenderer[] = ["auto", "webgl", "webgpu"]
const effects: readonly (CanvasEffect | "none")[] = [
  "none",
  ...canvasEffects.map((effect) => effect.id),
]

export function parsePresentationPreferences(
  value: unknown
): DesktopPresentationPreferences {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { ...defaultPresentation }
  const record = value as Record<string, unknown>
  // Prefer current keys; read legacy Card settings from existing saved preferences.
  const surfaceTransparency =
    record.surfaceTransparency ?? record.cardTransparency
  const surfaceBlur = record.surfaceBlur ?? record.cardBlur
  return {
    mode: modes.includes(record.mode as PresentationMode)
      ? (record.mode as PresentationMode)
      : defaultPresentation.mode,
    headerLayout: headerLayouts.includes(record.headerLayout as HeaderLayout)
      ? (record.headerLayout as HeaderLayout)
      : defaultPresentation.headerLayout,
    renderer: renderers.includes(record.renderer as CanvasRenderer)
      ? (record.renderer as CanvasRenderer)
      : defaultPresentation.renderer,
    effect: effects.includes(record.effect as CanvasEffect | "none")
      ? (record.effect as CanvasEffect | "none")
      : defaultPresentation.effect,
    animate:
      typeof record.animate === "boolean"
        ? record.animate
        : defaultPresentation.animate,
    // Preserve opt-in made under the previous effect-only setting; the new
    // setting governs wallpaper, translucent surfaces, and effects together.
    syncCanvasToWebView:
      typeof record.syncCanvasToWebView === "boolean"
        ? record.syncCanvasToWebView
        : typeof record.syncCanvasEffectToWebView === "boolean"
          ? record.syncCanvasEffectToWebView
          : defaultPresentation.syncCanvasToWebView,
    compactPageHeader:
      typeof record.compactPageHeader === "boolean"
        ? record.compactPageHeader
        : defaultPresentation.compactPageHeader,
    surfaceTransparency:
      typeof surfaceTransparency === "number" &&
      Number.isFinite(surfaceTransparency) &&
      surfaceTransparency >= 0 &&
      surfaceTransparency <= 100
        ? Math.round(surfaceTransparency)
        : defaultPresentation.surfaceTransparency,
    surfaceBlur:
      typeof surfaceBlur === "number" &&
      Number.isFinite(surfaceBlur) &&
      surfaceBlur >= 0 &&
      surfaceBlur <= 100
        ? Math.round(surfaceBlur)
        : defaultPresentation.surfaceBlur,
    backgroundBlur:
      typeof record.backgroundBlur === "number" &&
      Number.isFinite(record.backgroundBlur) &&
      record.backgroundBlur >= 0 &&
      record.backgroundBlur <= 100
        ? Math.round(record.backgroundBlur)
        : defaultPresentation.backgroundBlur,
    background:
      typeof record.background === "string" && record.background.length <= 2048
        ? migrateCanvasBackground(record.background)
        : defaultPresentation.background,
    recentBackgrounds: Array.isArray(record.recentBackgrounds)
      ? recentCanvasBackgrounds(...record.recentBackgrounds.slice(0, 64))
      : [],
    options: parseDemoOptions(record.options),
  }
}

function migrateCanvasBackground(background: string): string {
  const oldBundled =
    /^\/backgrounds\/(?:photo-)?(1782977389500-dd7adad33ebe|1782094002386-7d9ae1f49f50|1781499455083-6ccc3beb20cd|1779684474703-5c0519bcf7e8)\.webp$/.exec(
      background
    )
  if (oldBundled) {
    const index = [
      "1782977389500-dd7adad33ebe",
      "1782094002386-7d9ae1f49f50",
      "1781499455083-6ccc3beb20cd",
      "1779684474703-5c0519bcf7e8",
    ].indexOf(oldBundled[1])
    return canvasBackgroundPresets[index].src
  }
  const remote =
    /photo-(1782977389500-dd7adad33ebe|1782094002386-7d9ae1f49f50|1781499455083-6ccc3beb20cd|1779684474703-5c0519bcf7e8)/.exec(
      background
    )
  if (remote) {
    const index = [
      "1782977389500-dd7adad33ebe",
      "1782094002386-7d9ae1f49f50",
      "1781499455083-6ccc3beb20cd",
      "1779684474703-5c0519bcf7e8",
    ].indexOf(remote[1])
    return canvasBackgroundPresets[index].src
  }
  const legacyPreset = /^\/canvas-background-([0-3])\.(?:png|webp)$/.exec(
    background
  )
  return legacyPreset
    ? canvasBackgroundPresets[Number(legacyPreset[1])].src
    : background
}

function parseDemoOptions(value: unknown): DemoOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const result: DemoOptions = {}
  for (const effect of canvasEffects) {
    const entry = (value as Record<string, unknown>)[effect.id]
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const fields: Record<string, string | number | boolean> = {}
    for (const control of demoControls[effect.id]) {
      const candidate = (entry as Record<string, unknown>)[control.key]
      if (
        control.kind === "number" &&
        typeof candidate === "number" &&
        Number.isFinite(candidate) &&
        (control.min === undefined || candidate >= control.min) &&
        (control.max === undefined || candidate <= control.max)
      ) {
        fields[control.key] = candidate
      } else if (control.kind === "boolean" && typeof candidate === "boolean") {
        fields[control.key] = candidate
      } else if (
        control.kind === "color" &&
        typeof candidate === "string" &&
        (/^#[0-9a-fA-F]{6}$/.test(candidate) || candidate === "auto")
      ) {
        fields[control.key] = candidate
      } else if (
        control.kind === "select" &&
        typeof candidate === "string" &&
        control.options?.some((option) => option.value === candidate)
      ) {
        fields[control.key] = candidate
      }
    }
    if (Object.keys(fields).length) result[effect.id] = fields
  }
  return result
}

export function resolveCanvasBackground(value: string): string | null {
  if (value.startsWith("/") && !value.startsWith("//")) return value
  try {
    const url = new URL(value)
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : null
  } catch {
    return null
  }
}

export function resolveCanvasRenderer(
  preference: CanvasRenderer,
  webgpu: WebGPUCapability
): "webgl" | "webgpu" {
  // Canvas UI's reference playground defaults to WebGL. Its WebGL fallback
  // renders GPU overlays even when HTML-in-canvas is not available, whereas
  // some WebGPU effects fall back to unprocessed 2D output after device loss.
  return preference === "webgpu" && webgpu === "available" ? "webgpu" : "webgl"
}
