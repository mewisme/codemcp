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
import { cn } from "@/lib/utils"

import { CanvasEffectBoundary } from "./effect-boundary"
import type { CanvasEffect } from "./model"
import { useDesktopPresentation } from "./state"

type EffectProps = {
  children: ReactNode
  className?: string
  style?: React.CSSProperties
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
        default: m.Grid,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/GridWebGPU").then((m) => ({
        default: m.Grid,
      }))
    ),
  },
  ripple: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Ripple").then((m) => ({
        default: m.Ripple,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/RippleWebGPU").then((m) => ({
        default: m.Ripple,
      }))
    ),
  },
  glitch: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Glitch").then((m) => ({
        default: m.Glitch,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/GlitchWebGPU").then((m) => ({
        default: m.Glitch,
      }))
    ),
  },
  "retro-dither": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/RetroDither").then((m) => ({
        default: m.RetroDither,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/RetroDitherWebGPU").then((m) => ({
        default: m.RetroDither,
      }))
    ),
  },
  canvas: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Canvas").then((m) => ({
        default: m.Canvas,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/CanvasWebGPU").then((m) => ({
        default: m.Canvas,
      }))
    ),
  },
  "hex-float": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/HexFloat").then((m) => ({
        default: m.HexFloat,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/HexFloatWebGPU").then((m) => ({
        default: m.HexFloat,
      }))
    ),
  },
  clouds: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Clouds").then((m) => ({
        default: m.Clouds,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/CloudsWebGPU").then((m) => ({
        default: m.Clouds,
      }))
    ),
  },
  "ascii-sweep": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/AsciiSweep").then((m) => ({
        default: m.AsciiSweep,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/AsciiSweepWebGPU").then((m) => ({
        default: m.AsciiSweep,
      }))
    ),
  },
  "glyph-rain": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/GlyphRain").then((m) => ({
        default: m.GlyphRain,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/GlyphRainWebGPU").then((m) => ({
        default: m.GlyphRain,
      }))
    ),
  },
  "decrypt-reveal": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/DecryptReveal").then((m) => ({
        default: m.DecryptReveal,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/DecryptRevealWebGPU").then((m) => ({
        default: m.DecryptReveal,
      }))
    ),
  },
  vhs: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/VHS").then((m) => ({ default: m.VHS }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/VHSWebGPU").then((m) => ({
        default: m.VHS,
      }))
    ),
  },
  glass: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Glass").then((m) => ({
        default: m.Glass,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/GlassWebGPU").then((m) => ({
        default: m.Glass,
      }))
    ),
  },
  frost: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Frost").then((m) => ({
        default: m.Frost,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/FrostWebGPU").then((m) => ({
        default: m.Frost,
      }))
    ),
  },
  liquid: {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/Liquid").then((m) => ({
        default: m.Liquid,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/LiquidWebGPU").then((m) => ({
        default: m.Liquid,
      }))
    ),
  },
  "particle-reveal": {
    webgl: lazy(() =>
      import("@/components/ui/canvas-ui/ParticleReveal").then((m) => ({
        default: m.ParticleReveal,
      }))
    ),
    webgpu: lazy(() =>
      import("@/components/ui/canvas-ui/ParticleRevealWebGPU").then((m) => ({
        default: m.ParticleReveal,
      }))
    ),
  },
}

function ArtContent({
  title,
  subtitle,
  effect,
  compact,
  target,
}: {
  title: string
  subtitle: string
  effect: CanvasEffect
  compact: boolean
  target?: string
}) {
  return (
    <div
      data-canvas-art={effect}
      className={cn(
        "relative flex h-full w-full min-w-0 flex-col justify-between overflow-hidden rounded-xl bg-card",
        compact ? "p-4 sm:px-6 sm:py-5" : "p-5 sm:px-7 sm:py-6",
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
        className={cn(
          "pointer-events-none absolute -right-6 -bottom-12 leading-none font-black tracking-tighter text-foreground/5 select-none",
          compact
            ? "text-[9rem] sm:text-[11rem]"
            : "text-[11rem] sm:text-[15rem]",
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
          {effect.toUpperCase().replace("-", " ")}
        </span>
        <ArrowUpRight className="size-4 text-muted-foreground" />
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
