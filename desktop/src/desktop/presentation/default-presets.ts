import type { CanvasEffect } from "./model"
import { controlsA } from "./demo-controls-a"
import { controlsB } from "./demo-controls-b"
import { controlsC } from "./demo-controls-c"

export type DemoControl = {
  key: string
  label: string
  kind: "number" | "select" | "color" | "boolean"
  default: string | number | boolean
  min?: number
  max?: number
  step?: number
  options?: readonly { value: string; label: string }[]
}

/** Original playground presets, not the library component defaults. */
const playgroundControls: Record<CanvasEffect, readonly DemoControl[]> = {
  ...controlsA,
  ...controlsB,
  ...controlsC,
  "ascii-sweep": [
    ...controlsA["ascii-sweep"],
    {
      key: "variant",
      label: "Displayed scene",
      kind: "select",
      default: "normal",
      options: [
        { value: "normal", label: "Desktop" },
        { value: "alternate", label: "Demo image" },
      ],
    },
  ],
}

/**
 * Compact Desktop defaults for visual geometry. The original Canvas UI
 * playground presets are intentionally retained above: only the *defaults*
 * for selected dimensions and interaction radii are smaller in Desktop.
 * Explicit per-effect preferences always override these values.
 *
 * Avoid changing speed, animation timing, density, or simulation resolution:
 * those controls do not reliably correspond to perceived element size.
 */
export const compactGeometryDefaults: Partial<
  Record<CanvasEffect, Record<string, number>>
> = {
  "ascii-sweep": { band: 0.2, scale: 1.5 },
  asciify: { radius: 0.3, scale: 1.5 },
  blaze: { height: 0.8, sparkSize: 0.8 },
  bubble: { size: 22 },
  canvas: { dotSize: 4, radius: 0.06, threadWidth: 0.15 },
  cloth: { brushSize: 110, cornerRadius: 14 },
  clouds: { scale: 0.75, windRadius: 260 },
  "decrypt-reveal": { radius: 280, cell: 8 },
  displacement: { radius: 0.08, grainSize: 0.8 },
  droplets: { dropWidth: 0.75, dropLength: 0.8, interactionRadius: 0.22 },
  "flame-wrap": {
    height: 120,
    radius: 30,
    scale: 0.55,
    turbulenceReach: 18,
    sparkSize: 0.3,
  },
  "force-field": {
    cellScale: 12,
    gridRevealRadius: 180,
    hoverRadius: 250,
  },
  frost: { textureScale: 1.5, meltRadius: 0.18 },
  glass: { size: 88 },
  "glyph-rain": {
    cell: 12,
    lightRadius: 170,
    lightHeight: 128,
    stirRadius: 180,
  },
  grid: { tileSize: 106, liftHeight: 42 },
  "hex-float": { size: 112, radius: 840 },
  laser: { thickness: 4, radius: 14, width: 0.4 },
  liquid: { radius: 0.2 },
  magnify: { size: 100, rippleWidth: 1.5, rippleBendWidth: 70 },
  "particle-reveal": { radius: 360, size: 0.75 },
  "particle-scroll": { band: 300, size: 1, spread: 160 },
  peel: { shineDistance: 900 },
  "retro-dither": { radius: 0.36, pixelSize: 1 },
  ripple: { wavelength: 56 },
  shatter: { radius: 0.3, tileSize: 90 },
  vhs: { switchingHeight: 0.015 },
}

export const demoControls: Record<CanvasEffect, readonly DemoControl[]> = {
  ...playgroundControls,
}
for (const effect of Object.keys(compactGeometryDefaults) as CanvasEffect[]) {
  demoControls[effect] = playgroundControls[effect].map((control) => {
    const compact = compactGeometryDefaults[effect]?.[control.key]
    return compact === undefined ? control : { ...control, default: compact }
  })
}

export type DemoOptionValue = string | number | boolean
export type DemoOptions = Partial<
  Record<CanvasEffect, Record<string, DemoOptionValue>>
>

const rgbNames: Partial<Record<CanvasEffect, Record<string, string>>> = {
  asciify: { background: "background" },
  blaze: { spark: "sparkColor", smokeColor: "smokeColor" },
  bubble: { tint: "tint", colorA: "colorA", colorB: "colorB" },
  canvas: { tint: "tint" },
  cloth: { backing: "backing" },
  clouds: { color: "color" },
  droplets: { tint: "tint" },
  "flame-wrap": { flame: "color" },
  "force-field": { fieldColor: "color", edgeColor: "edgeColor" },
  frost: { tintThin: "tintThin", tintThick: "tintThick" },
  "glyph-rain": { rainColor: "color", headColor: "headColor" },
  grid: { tint: "tint" },
  liquid: { color: "color" },
  magnify: { color: "color" },
  "retro-dither": { dark: "darkColor", light: "lightColor" },
}

function rgbColor(value: string): [number, number, number] | string {
  if (!/^#[\da-fA-F]{6}$/.test(value)) return value
  const raw = parseInt(value.slice(1), 16)
  return [
    ((raw >> 16) & 255) / 255,
    ((raw >> 8) & 255) / 255,
    (raw & 255) / 255,
  ]
}

/** Convert the playground control values to the actual canvas component API. */
export function resolveDemoProps(
  effect: CanvasEffect,
  options: DemoOptions
): Record<string, unknown> {
  const props: Record<string, unknown> = Object.fromEntries(
    demoControls[effect].map((c) => [
      c.key,
      options[effect]?.[c.key] ?? c.default,
    ])
  )
  const rgb = rgbNames[effect] ?? {}
  for (const [source, target] of Object.entries(rgb)) {
    const value = props[source]
    if (source !== target) delete props[source]
    if (typeof value === "string") props[target] = rgbColor(value)
  }

  if (effect === "liquid") {
    const quality = props.quality
    delete props.quality
    const resolutions =
      quality === "high"
        ? [256, 1024]
        : quality === "low"
          ? [32, 128]
          : [128, 512]
    props.simResolution = resolutions[0]
    props.dyeResolution = resolutions[1]
  }
  if (effect === "peel") props.shineColor = "auto"
  if (effect === "ascii-sweep") {
    props.index = props.variant === "alternate" ? 1 : 0
    delete props.variant
  }
  if (effect === "glass") props.targets = "h1, h2, h3, a, button, code"
  return props
}
