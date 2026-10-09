import {
  Suspense,
  lazy,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import {
  Activity,
  ArrowUpRight,
  Blocks,
  Cpu,
  RotateCcw,
  Sparkles,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"

import { CanvasEffectBoundary } from "./effect-boundary"
import { useCanvasBackgroundUrl } from "./background-storage"
import type { CanvasEffect } from "./model"
import { resolveDemoProps } from "./default-presets"
import { useDesktopPresentation } from "./state"

type EffectProps = {
  children?: ReactNode
  className?: string
  style?: React.CSSProperties
  [prop: string]: unknown
}
type EffectComponent = ComponentType<EffectProps>

const components: Record<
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
  "hex-float": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/HexFloat").then((m) => ({
        default: m.HexFloat as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/HexFloatWebGPU").then((m) => ({
        default: m.HexFloat as unknown as EffectComponent,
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
  laser: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Laser").then((m) => ({
        default: m.Laser as unknown as EffectComponent,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/LaserWebGPU").then((m) => ({
        default: m.Laser as unknown as EffectComponent,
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

/** Apply the selected effect to the complete Desktop DOM, not a decorative hero. */
export function DesktopCanvasShell({ children }: { children: ReactNode }) {
  const { preferences, effectiveRenderer, webgpu, webgl2, active } =
    useDesktopPresentation()
  const [failedVariants, setFailedVariants] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const background = useCanvasBackgroundUrl(preferences.background)

  if (preferences.mode !== "canvas") return <>{children}</>

  const effect = preferences.effect
  const pageBound = effect === "peel" || effect === "particle-scroll"
  const renderer =
    effectiveRenderer === "webgpu" && failedVariants.has(`${effect}:webgpu`)
      ? "webgl"
      : effectiveRenderer
  const variantKey = `${effect}:${renderer}`
  const running =
    active &&
    !failedVariants.has(variantKey) &&
    (renderer === "webgpu"
      ? webgpu === "available"
      : webgl2 === "available" &&
        (preferences.renderer === "webgl" || webgpu !== "checking"))
  const Effect = components[effect][renderer]
  const kind = effect === "flame-wrap" ? "spotlight" : "screen"
  const demoProps = resolveDemoProps(effect, preferences.options)
  const alternate = (
    <div className="relative flex size-full items-center justify-center overflow-hidden bg-background">
      {background ? (
        <img
          src={background}
          alt=""
          className="absolute inset-0 size-full object-cover"
        />
      ) : null}
      <div className="relative rounded-xl border bg-background/80 px-8 py-5 text-center shadow-lg backdrop-blur-lg">
        <p className="text-sm font-semibold">CodeMCP / Canvas UI</p>
        <p className="mt-1 text-xs text-muted-foreground">
          Alternate canvas scene
        </p>
      </div>
    </div>
  )
  const content = (
    <div className="relative isolate h-svh min-h-0 w-full overflow-hidden">
      {background ? (
        <img
          data-desktop-canvas-background
          src={background}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="pointer-events-none absolute inset-0 -z-10 size-full object-cover object-center select-none"
          style={{
            filter: `blur(${(preferences.backgroundBlur / 100) * 24}px)`,
            transform:
              preferences.backgroundBlur > 0 ? "scale(1.04)" : undefined,
          }}
        />
      ) : null}
      <div className="relative h-full min-h-0 w-full">{children}</div>
    </div>
  )

  return (
    <div
      data-desktop-canvas-shell
      data-canvas-effect={effect}
      data-canvas-renderer={renderer}
      data-canvas-active={running}
      className="h-svh min-h-0 w-full overflow-hidden"
      style={
        {
          "--desktop-canvas-card-opacity": `${100 - preferences.cardTransparency}%`,
          "--desktop-canvas-card-blur": `${(preferences.cardBlur / 100) * 32}px`,
        } as React.CSSProperties
      }
    >
      {pageBound ? (
        content
      ) : kind === "spotlight" ? (
        <div className="relative size-full">
          {content}
          {running ? (
            <CanvasEffectBoundary
              key={variantKey}
              fallback={null}
              onFailure={() =>
                setFailedVariants(
                  (previous) => new Set([...previous, variantKey])
                )
              }
            >
              <Suspense fallback={null}>
                <div
                  data-desktop-canvas-spotlight
                  className="pointer-events-none absolute right-8 bottom-8 z-20 h-52 w-72"
                >
                  <Effect {...demoProps} className="size-full">
                    <div className="flex size-full flex-col justify-between rounded-3xl border bg-card/85 p-6 text-card-foreground shadow-xl backdrop-blur-lg">
                      <span className="text-xs font-medium text-muted-foreground">
                        CANVAS UI / FLAME WRAP
                      </span>
                      <span className="text-3xl font-semibold">CodeMCP</span>
                      <span className="text-xs text-muted-foreground">
                        Interactive material showcase
                      </span>
                    </div>
                  </Effect>
                </div>
              </Suspense>
            </CanvasEffectBoundary>
          ) : null}
        </div>
      ) : running ? (
        <CanvasEffectBoundary
          key={variantKey}
          fallback={content}
          onFailure={() =>
            setFailedVariants((previous) => new Set([...previous, variantKey]))
          }
        >
          <Suspense fallback={content}>
            <Effect
              {...demoProps}
              {...(effect === "ascii-sweep" ? { alternate } : {})}
              {...(effect === "particle-reveal" || effect === "decrypt-reveal"
                ? {
                    background: document.documentElement.classList.contains(
                      "dark"
                    )
                      ? "#0a0a0a"
                      : "#ffffff",
                  }
                : {})}
              className="h-svh min-h-0 w-full overflow-hidden"
            >
              {content}
            </Effect>
          </Suspense>
        </CanvasEffectBoundary>
      ) : (
        content
      )}
    </div>
  )
}

/**
 * Peel must wrap the actual page, and ParticleScroll must own the scrolling
 * viewport. Wrapping the entire fixed Desktop shell leaves its scrollTop at
 * zero, so the latter would never animate when a nested ScrollArea scrolls.
 */
export function DesktopCanvasPageEffect({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  const { preferences, effectiveRenderer, webgpu, webgl2, active } =
    useDesktopPresentation()
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())
  const background = useCanvasBackgroundUrl(
    preferences.mode === "canvas" ? preferences.background : ""
  )
  const effect = preferences.effect
  const pageBound =
    preferences.mode === "canvas" &&
    (effect === "peel" || effect === "particle-scroll")
  const renderer =
    effectiveRenderer === "webgpu" && failed.has(`${effect}:webgpu`)
      ? "webgl"
      : effectiveRenderer
  const variant = `${effect}:${renderer}`
  const running =
    pageBound &&
    active &&
    !failed.has(variant) &&
    (renderer === "webgpu"
      ? webgpu === "available"
      : webgl2 === "available" &&
        (preferences.renderer === "webgl" || webgpu !== "checking"))
  const Effect = components[effect][renderer]
  const fallback = <ScrollArea className={className}>{children}</ScrollArea>
  if (!running) return fallback

  const under = (
    <div className="relative flex size-full items-center justify-center overflow-hidden bg-background">
      {background ? (
        <img
          src={background}
          alt=""
          className="absolute inset-0 size-full object-cover"
        />
      ) : null}
      <p className="relative rounded-xl border bg-card/75 px-6 py-4 text-card-foreground shadow-lg backdrop-blur-xl">
        CodeMCP
      </p>
    </div>
  )
  return (
    <CanvasEffectBoundary
      key={variant}
      fallback={fallback}
      onFailure={() => setFailed((previous) => new Set([...previous, variant]))}
    >
      <Suspense fallback={fallback}>
        <Effect
          {...resolveDemoProps(effect, preferences.options)}
          {...(effect === "peel" ? { under } : {})}
          className={cn("relative min-h-0 flex-1", className)}
        >
          {effect === "peel" ? (
            <div className="size-full overflow-y-auto overscroll-contain">
              {children}
            </div>
          ) : (
            children
          )}
        </Effect>
      </Suspense>
    </CanvasEffectBoundary>
  )
}

function ArtContent({
  title,
  subtitle,
  effect,
  compact,
  target,
  sectionLabel,
  transparent = false,
}: {
  title: string
  subtitle: string
  effect: CanvasEffect
  compact: boolean
  target?: string
  sectionLabel?: string
  transparent?: boolean
}) {
  return (
    <div
      data-canvas-art={effect}
      className={cn(
        "relative flex h-full w-full min-w-0 flex-col justify-between overflow-hidden rounded-xl bg-card",
        compact ? "p-4 sm:px-6 sm:py-5" : "p-5 sm:px-7 sm:py-6",
        transparent && "bg-transparent",
        effect === "ripple" &&
          "bg-[radial-gradient(ellipse_at_85%_55%,var(--color-accent),var(--color-card)_58%)]",
        effect === "glitch" &&
          "bg-[repeating-linear-gradient(0deg,var(--color-card)_0px,var(--color-card)_5px,var(--color-muted)_6px)]",
        effect === "retro-dither" &&
          "bg-[radial-gradient(var(--color-border)_1px,transparent_1px)] [background-size:9px_9px]",
        effect === "canvas" &&
          "bg-[repeating-linear-gradient(105deg,var(--color-card)_0px,var(--color-card)_8px,var(--color-muted)_9px)]"
      )}
    >
      <div
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-0",
          effect === "grid" &&
            "[background-image:linear-gradient(to_right,var(--color-border)_1px,transparent_1px),linear-gradient(to_bottom,var(--color-border)_1px,transparent_1px)] [background-size:36px_36px] opacity-40",
          effect === "glitch" &&
            "[background-image:repeating-linear-gradient(to_right,var(--color-foreground)_0px,transparent_1px,transparent_13px)] opacity-25",
          effect === "retro-dither" &&
            "[background-image:repeating-linear-gradient(0deg,transparent_0px,transparent_5px,var(--color-border)_6px)] opacity-40",
          effect === "canvas" &&
            "[background-image:repeating-linear-gradient(90deg,transparent_0px,transparent_3px,var(--color-border)_4px)] opacity-20"
        )}
      />
      {effect === "ripple" ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-32 -right-16 size-[28rem] rounded-full border border-foreground/10"
        >
          <div className="absolute inset-10 rounded-full border border-foreground/15">
            <div className="absolute inset-12 rounded-full border border-foreground/20">
              <div className="absolute inset-12 rounded-full border border-foreground/25" />
            </div>
          </div>
        </div>
      ) : null}
      {effect === "glitch" ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-14 right-10 flex flex-col gap-3 opacity-35"
        >
          <div className="h-2 w-36 translate-x-10 bg-foreground/15" />
          <div className="h-1 w-56 -translate-x-6 bg-foreground/25" />
          <div className="h-3 w-44 translate-x-4 bg-foreground/10" />
          <div className="h-1 w-28 -translate-x-8 bg-foreground/30" />
        </div>
      ) : null}
      <div
        aria-hidden="true"
        data-desktop-cm-watermark
        className={cn(
          "pointer-events-none absolute leading-none font-black tracking-tighter text-foreground/5 select-none",
          sectionLabel === "DESKTOP"
            ? "right-4 bottom-0 translate-y-9 text-[6.5rem] sm:right-6 sm:translate-y-12 sm:text-[8rem]"
            : cn(
                "-right-6 -bottom-12",
                compact
                  ? "text-[9rem] sm:text-[11rem]"
                  : "text-[11rem] sm:text-[15rem]"
              ),
          effect === "retro-dither" &&
            "font-mono tracking-[-0.18em] text-foreground/10",
          effect === "glitch" && "-translate-x-1 text-foreground/10"
        )}
      >
        CM
      </div>
      <div className="relative flex items-center justify-between gap-3">
        <span className="flex items-center gap-2 font-mono text-[10px] font-semibold tracking-[0.2em] text-muted-foreground uppercase">
          <Blocks className="size-3.5" />
          CODEMCP <span className="text-foreground/60">/</span>{" "}
          {sectionLabel ?? effect.toUpperCase().replace("-", " ")}
        </span>
        {sectionLabel === "DESKTOP" ? (
          <div
            data-desktop-page-header-actions
            className="flex shrink-0 items-center justify-end gap-2"
          />
        ) : (
          <ArrowUpRight className="size-4 text-muted-foreground" />
        )}
      </div>
      <div className="relative flex min-w-0 flex-col gap-1">
        <strong
          className={cn(
            "truncate leading-none font-semibold tracking-[-0.04em]",
            compact ? "text-2xl sm:text-3xl" : "text-2xl sm:text-4xl"
          )}
        >
          {title}
        </strong>
        <span className="truncate text-xs text-muted-foreground sm:text-sm">
          {subtitle}
        </span>
      </div>
      <div className="relative flex items-center gap-3 text-[10px] font-medium tracking-wider text-muted-foreground uppercase">
        <Activity className="size-3" />
        {target ? `TARGET: ${target}` : "NATIVE OPERATIONS"}
        <span className="size-1 rounded-full bg-foreground/50" />
        LOCAL CONTROL
      </div>
    </div>
  )
}

/**
 * Shared editorial title card. The selected Canvas effect is rendered once by
 * DesktopCanvasShell (or DesktopCanvasPageEffect for scroll-bound effects).
 * Never couple this artwork to the selected effect: doing so previously made
 * Ripple, Glitch, Retro Dither and Canvas appear to affect only the title card.
 */
export function DesktopPageTitle({
  title,
  subtitle,
  target,
}: {
  title: string
  subtitle: string
  target?: string
}) {
  const { preferences } = useDesktopPresentation()
  return (
    <Card
      size="sm"
      data-desktop-page-title
      aria-label={`${title} page title`}
      className="mb-5 h-44 gap-0 py-0"
    >
      <ArtContent
        title={title}
        subtitle={subtitle}
        target={target}
        sectionLabel="DESKTOP"
        effect="grid"
        compact
        transparent={preferences.mode === "canvas"}
      />
    </Card>
  )
}

export function DesktopCanvasHero({
  title,
  subtitle,
  target,
  compact = false,
  nativeSurface = false,
  className,
}: {
  title: string
  subtitle: string
  target?: string
  compact?: boolean
  nativeSurface?: boolean
  className?: string
}) {
  const {
    preferences,
    effectiveRenderer,
    webgpu,
    webgl2,
    active,
    reducedMotion,
  } = useDesktopPresentation()
  const sectionRef = useRef<HTMLElement | null>(null)
  const [inViewport, setInViewport] = useState(true)
  const [failedVariants, setFailedVariants] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const [retryRevision, setRetryRevision] = useState(0)
  useEffect(() => {
    if (
      preferences.mode !== "canvas" ||
      typeof IntersectionObserver === "undefined"
    )
      return
    const node = sectionRef.current
    if (!node) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        setInViewport(entry?.isIntersecting ?? false)
      },
      { rootMargin: "100px 0px" }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [preferences.mode])
  // Child WebView2 bounds and focus belong to Tauri. Never capture / alter
  // those rectangles with a canvas-in-HTML effect.
  if (preferences.mode !== "canvas" || nativeSurface) return null

  const effect = preferences.effect
  const hadWebGpuFailure = failedVariants.has(`${effect}:webgpu`)
  const renderer =
    effectiveRenderer === "webgpu" && hadWebGpuFailure
      ? "webgl"
      : effectiveRenderer
  const variantKey = `${effect}:${renderer}`
  const failed = failedVariants.has(variantKey)
  const canRetry = failed || hadWebGpuFailure
  const visual = (
    <ArtContent
      title={title}
      subtitle={subtitle}
      target={target}
      effect={effect}
      compact={compact}
    />
  )
  const Effect = components[effect][renderer]
  const running =
    active &&
    inViewport &&
    !failed &&
    (renderer === "webgpu"
      ? webgpu === "available"
      : webgl2 === "available" &&
        (preferences.renderer === "webgl" || webgpu !== "checking"))
  const resetKey = `${variantKey}:${retryRevision}`

  return (
    <section
      ref={sectionRef}
      data-desktop-canvas-hero
      data-canvas-effect={effect}
      data-canvas-renderer={renderer}
      data-canvas-density={compact ? "compact" : "hero"}
      data-canvas-active={running}
      aria-label="Canvas presentation"
      className={cn(
        "relative mb-5 overflow-hidden rounded-xl border bg-card",
        className
      )}
    >
      <div
        aria-hidden="true"
        className={compact ? "h-36 w-full sm:h-40" : "h-52 w-full sm:h-56"}
      >
        {running ? (
          <CanvasEffectBoundary
            key={resetKey}
            fallback={visual}
            onFailure={() => {
              setFailedVariants(
                (previous) => new Set([...previous, variantKey])
              )
            }}
          >
            <Suspense fallback={visual}>
              <Effect key={resetKey} className="size-full">
                {visual}
              </Effect>
            </Suspense>
          </CanvasEffectBoundary>
        ) : (
          visual
        )}
      </div>
      <div className="absolute right-3 bottom-3 flex items-center gap-1.5">
        {canRetry ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            aria-label="Retry Canvas renderer"
            className="h-6 border border-border bg-background/90 px-2 text-[10px]"
            onClick={() => {
              setFailedVariants((previous) => {
                const next = new Set(previous)
                next.delete(`${effect}:webgpu`)
                next.delete(`${effect}:webgl`)
                return next
              })
              setRetryRevision((revision) => revision + 1)
            }}
          >
            <RotateCcw data-icon="inline-start" />
            Retry renderer
          </Button>
        ) : null}
        <div className="pointer-events-none flex items-center gap-1.5">
          <Badge
            variant="secondary"
            className="border border-border bg-background/90 text-[10px]"
          >
            <Sparkles data-icon="inline-start" />
            {effect.replace("-", " ")}
          </Badge>
          <Badge
            variant="outline"
            className="border border-border bg-background/90 text-[10px]"
          >
            <Cpu data-icon="inline-start" />
            {!active || !inViewport
              ? reducedMotion
                ? "Reduced motion"
                : "Paused"
              : failed
                ? "Static fallback"
                : hadWebGpuFailure
                  ? "WebGL fallback"
                  : !running &&
                      preferences.renderer !== "webgl" &&
                      webgpu === "checking"
                    ? "Checking GPU"
                    : !running && webgl2 === "checking" && renderer === "webgl"
                      ? "Checking GPU"
                      : !running &&
                          renderer === "webgl" &&
                          webgl2 === "unavailable"
                        ? "Static fallback"
                        : renderer === "webgpu"
                          ? "WebGPU"
                          : "WebGL"}
          </Badge>
        </div>
      </div>
    </section>
  )
}
