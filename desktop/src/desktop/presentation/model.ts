export type PresentationMode = "standard" | "canvas"
export type CanvasRenderer = "auto" | "webgl" | "webgpu"
export type CanvasEffect =
  | "grid"
  | "ripple"
  | "hex-float"
  | "clouds"
  | "glitch"
  | "retro-dither"
  | "ascii-sweep"
  | "glyph-rain"
  | "decrypt-reveal"
  | "vhs"
  | "canvas"
  | "glass"
  | "frost"
  | "liquid"
  | "particle-reveal"

export interface DesktopPresentationPreferences {
  mode: PresentationMode
  renderer: CanvasRenderer
  effect: CanvasEffect
  animate: boolean
}

export type WebGPUCapability = "checking" | "available" | "unavailable"

export const PRESENTATION_STORAGE_KEY = "codemcp-desktop-presentation-v1"

export const defaultPresentation: Readonly<DesktopPresentationPreferences> = {
  mode: "standard",
  renderer: "auto",
  effect: "grid",
  animate: true,
}

export const canvasEffects: ReadonlyArray<{
  id: CanvasEffect
  label: string
  description: string
  group: "Spatial" | "Signal" | "Material"
}> = [
  {
    id: "grid",
    label: "Grid",
    description: "Responsive 3D tile ripples",
    group: "Spatial",
  },
  {
    id: "ripple",
    label: "Ripple",
    description: "Interactive wave refraction",
    group: "Spatial",
  },
  {
    id: "hex-float",
    label: "Hex Float",
    description: "Floating hexagonal depth field",
    group: "Spatial",
  },
  {
    id: "clouds",
    label: "Clouds",
    description: "Slow atmospheric displacement",
    group: "Spatial",
  },
  {
    id: "glitch",
    label: "Glitch",
    description: "Digital signal disruption",
    group: "Signal",
  },
  {
    id: "retro-dither",
    label: "Retro Dither",
    description: "Pixel-halftone signal texture",
    group: "Signal",
  },
  {
    id: "ascii-sweep",
    label: "ASCII Sweep",
    description: "Character-based scan transitions",
    group: "Signal",
  },
  {
    id: "glyph-rain",
    label: "Glyph Rain",
    description: "Streaming terminal glyphs",
    group: "Signal",
  },
  {
    id: "decrypt-reveal",
    label: "Decrypt Reveal",
    description: "Progressive decode visual",
    group: "Signal",
  },
  {
    id: "vhs",
    label: "VHS",
    description: "Analog scanline distortion",
    group: "Signal",
  },
  {
    id: "canvas",
    label: "Canvas",
    description: "Soft woven-paint material",
    group: "Material",
  },
  {
    id: "glass",
    label: "Glass",
    description: "Refractive glass layers",
    group: "Material",
  },
  {
    id: "frost",
    label: "Frost",
    description: "Frosted surface depth",
    group: "Material",
  },
  {
    id: "liquid",
    label: "Liquid",
    description: "Fluid refractive surface",
    group: "Material",
  },
  {
    id: "particle-reveal",
    label: "Particle Reveal",
    description: "Particle-based content reveal",
    group: "Material",
  },
]

const modes: readonly PresentationMode[] = ["standard", "canvas"]
const renderers: readonly CanvasRenderer[] = ["auto", "webgl", "webgpu"]
const effects: readonly CanvasEffect[] = canvasEffects.map(
  (effect) => effect.id
)

export function parsePresentationPreferences(
  value: unknown
): DesktopPresentationPreferences {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { ...defaultPresentation }
  const record = value as Record<string, unknown>
  return {
    mode: modes.includes(record.mode as PresentationMode)
      ? (record.mode as PresentationMode)
      : defaultPresentation.mode,
    renderer: renderers.includes(record.renderer as CanvasRenderer)
      ? (record.renderer as CanvasRenderer)
      : defaultPresentation.renderer,
    effect: effects.includes(record.effect as CanvasEffect)
      ? (record.effect as CanvasEffect)
      : defaultPresentation.effect,
    animate:
      typeof record.animate === "boolean"
        ? record.animate
        : defaultPresentation.animate,
  }
}

export function resolveCanvasRenderer(
  preference: CanvasRenderer,
  webgpu: WebGPUCapability
): "webgl" | "webgpu" {
  return preference !== "webgl" && webgpu === "available" ? "webgpu" : "webgl"
}
