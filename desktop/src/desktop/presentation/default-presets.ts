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

/** Canvas UI playground presets. Keep these aligned with the upstream demos. */
export const demoControls: Record<CanvasEffect, readonly DemoControl[]> = {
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
  if (effect === "hex-float") {
    // The demo exposes separate auto/custom seam controls; the actual
    // renderer accepts only a single gapColor prop.
    props.gapColor =
      props.gapMode === "custom" && typeof props.gapHex === "string"
        ? rgbColor(props.gapHex)
        : "auto"
    delete props.gapMode
    delete props.gapHex
  }
  if (effect === "shatter") {
    // The demo's optional hex input is named gap, but the shader reads a
    // normalized RGB gapColor. An empty input means the default black void.
    props.gapColor =
      typeof props.gap === "string" && /^#[\da-fA-F]{6}$/.test(props.gap)
        ? rgbColor(props.gap)
        : [0, 0, 0]
    delete props.gap
  }
  if (effect === "peel") props.shineColor = "auto"
  if (effect === "ascii-sweep") {
    props.index = props.variant === "alternate" ? 1 : 0
    delete props.variant
  }
  if (effect === "glass") props.targets = "h1, h2, h3, a, button, code"
  return props
}
