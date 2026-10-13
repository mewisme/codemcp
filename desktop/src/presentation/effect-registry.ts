import { type ComponentType, lazy, type ReactNode } from "react"

import type { CanvasEffect } from "./effect-catalog"

export type EffectProps = {
  children?: ReactNode
  className?: string
  style?: React.CSSProperties
  [prop: string]: unknown
}
export type EffectComponent = ComponentType<EffectProps>

export const components: Record<
  CanvasEffect,
  {
    webgl: React.LazyExoticComponent<EffectComponent>
    webgpu: React.LazyExoticComponent<EffectComponent>
  }
> = {
  grid: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Grid").then((m) => ({
        default: m.Grid as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/GridWebGPU").then((m) => ({
        default: m.Grid as unknown as EffectComponent,
      }))
    ),
  },
  ripple: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Ripple").then((m) => ({
        default: m.Ripple as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/RippleWebGPU").then((m) => ({
        default: m.Ripple as unknown as EffectComponent,
      }))
    ),
  },
  clouds: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Clouds").then((m) => ({
        default: m.Clouds as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/CloudsWebGPU").then((m) => ({
        default: m.Clouds as unknown as EffectComponent,
      }))
    ),
  },
  displacement: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Displacement").then((m) => ({
        default: m.Displacement as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/DisplacementWebGPU").then((m) => ({
        default: m.Displacement as unknown as EffectComponent,
      }))
    ),
  },
  bend: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Bend").then((m) => ({
        default: m.Bend as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/BendWebGPU").then((m) => ({
        default: m.Bend as unknown as EffectComponent,
      }))
    ),
  },
  cloth: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Cloth").then((m) => ({
        default: m.Cloth as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/ClothWebGPU").then((m) => ({
        default: m.Cloth as unknown as EffectComponent,
      }))
    ),
  },
  droplets: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Droplets").then((m) => ({
        default: m.Droplets as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/DropletsWebGPU").then((m) => ({
        default: m.Droplets as unknown as EffectComponent,
      }))
    ),
  },
  bubble: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Bubble").then((m) => ({
        default: m.Bubble as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/BubbleWebGPU").then((m) => ({
        default: m.Bubble as unknown as EffectComponent,
      }))
    ),
  },
  "particle-scroll": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/ParticleScroll").then((m) => ({
        default: m.ParticleScroll as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/ParticleScrollWebGPU").then((m) => ({
        default: m.ParticleScroll as unknown as EffectComponent,
      }))
    ),
  },
  peel: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Peel").then((m) => ({
        default: m.Peel as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/PeelWebGPU").then((m) => ({
        default: m.Peel as unknown as EffectComponent,
      }))
    ),
  },
  shatter: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Shatter").then((m) => ({
        default: m.Shatter as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/ShatterWebGPU").then((m) => ({
        default: m.Shatter as unknown as EffectComponent,
      }))
    ),
  },
  "force-field": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/ForceField").then((m) => ({
        default: m.ForceField as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/ForceFieldWebGPU").then((m) => ({
        default: m.ForceField as unknown as EffectComponent,
      }))
    ),
  },
  magnify: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Magnify").then((m) => ({
        default: m.Magnify as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/MagnifyWebGPU").then((m) => ({
        default: m.Magnify as unknown as EffectComponent,
      }))
    ),
  },
  glitch: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Glitch").then((m) => ({
        default: m.Glitch as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/GlitchWebGPU").then((m) => ({
        default: m.Glitch as unknown as EffectComponent,
      }))
    ),
  },
  "retro-dither": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/RetroDither").then((m) => ({
        default: m.RetroDither as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/RetroDitherWebGPU").then((m) => ({
        default: m.RetroDither as unknown as EffectComponent,
      }))
    ),
  },
  "ascii-sweep": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/AsciiSweep").then((m) => ({
        default: m.AsciiSweep as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/AsciiSweepWebGPU").then((m) => ({
        default: m.AsciiSweep as unknown as EffectComponent,
      }))
    ),
  },
  "glyph-rain": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/GlyphRain").then((m) => ({
        default: m.GlyphRain as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/GlyphRainWebGPU").then((m) => ({
        default: m.GlyphRain as unknown as EffectComponent,
      }))
    ),
  },
  "decrypt-reveal": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/DecryptReveal").then((m) => ({
        default: m.DecryptReveal as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/DecryptRevealWebGPU").then((m) => ({
        default: m.DecryptReveal as unknown as EffectComponent,
      }))
    ),
  },
  vhs: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/VHS").then((m) => ({
        default: m.VHS as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/VHSWebGPU").then((m) => ({
        default: m.VHS as unknown as EffectComponent,
      }))
    ),
  },
  asciify: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Asciify").then((m) => ({
        default: m.Asciify as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/AsciifyWebGPU").then((m) => ({
        default: m.Asciify as unknown as EffectComponent,
      }))
    ),
  },
  blaze: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Blaze").then((m) => ({
        default: m.Blaze as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/BlazeWebGPU").then((m) => ({
        default: m.Blaze as unknown as EffectComponent,
      }))
    ),
  },
  "flame-wrap": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/FlameWrap").then((m) => ({
        default: m.FlameWrap as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/FlameWrapWebGPU").then((m) => ({
        default: m.FlameWrap as unknown as EffectComponent,
      }))
    ),
  },
  canvas: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Canvas").then((m) => ({
        default: m.Canvas as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/CanvasWebGPU").then((m) => ({
        default: m.Canvas as unknown as EffectComponent,
      }))
    ),
  },
  glass: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Glass").then((m) => ({
        default: m.Glass as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/GlassWebGPU").then((m) => ({
        default: m.Glass as unknown as EffectComponent,
      }))
    ),
  },
  frost: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Frost").then((m) => ({
        default: m.Frost as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/FrostWebGPU").then((m) => ({
        default: m.Frost as unknown as EffectComponent,
      }))
    ),
  },
  liquid: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Liquid").then((m) => ({
        default: m.Liquid as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/LiquidWebGPU").then((m) => ({
        default: m.Liquid as unknown as EffectComponent,
      }))
    ),
  },
  "particle-reveal": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/ParticleReveal").then((m) => ({
        default: m.ParticleReveal as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/ParticleRevealWebGPU").then((m) => ({
        default: m.ParticleReveal as unknown as EffectComponent,
      }))
    ),
  },
}
