import {
  Activity,
  ArrowUpRight,
  Blocks,
  Cpu,
  RotateCcw,
  Sparkles,
} from "lucide-react"
import {
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react"

import {
  StatusBadge,
  type StatusBadgeTone,
} from "@/components/display/status-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  CanvasPortalHost,
  CanvasPortalProvider,
} from "@/components/ui/canvas-portal"
import { Card } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"

import { useCanvasBackgroundUrl } from "./background-storage"
import { resolveDemoProps } from "./default-presets"
import { CanvasEffectBoundary } from "./effect-boundary"
import type { CanvasEffect } from "./model"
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

/** Apply the selected effect to the complete Desktop DOM, not a decorative hero. */
export function DesktopCanvasShell({ children }: { children: ReactNode }) {
  const {
    preferences,
    effectiveEffect,
    effectRenderer,
    reportEffectFailure,
    active,
    htmlInCanvas,
  } = useDesktopPresentation()
  const background = useCanvasBackgroundUrl(preferences.background)

  if (preferences.mode !== "canvas") return <>{children}</>

  const effect = effectiveEffect
  // These effects read their own content.scrollTop. Wrapping the fixed Desktop
  // shell instead of the page makes scrolling permanently zero.
  const pageBound =
    effect === "peel" || effect === "particle-scroll" || effect === "bend"
  const renderer = effect ? effectRenderer(effect) : null
  const variantKey = `${effect ?? "none"}:${renderer ?? "none"}`
  const running = active && renderer !== null && effect !== null
  const Effect = effect && renderer ? components[effect][renderer] : null
  const demoProps = effect ? resolveDemoProps(effect, preferences.options) : {}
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
    <div className="relative isolate h-full min-h-0 w-full overflow-hidden">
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
      <CanvasPortalHost />
    </div>
  )

  return (
    <CanvasPortalProvider>
      <div
        data-desktop-canvas-shell
        data-canvas-effect={effect ?? "none"}
        data-canvas-renderer={renderer ?? "none"}
        data-canvas-active={running}
        data-canvas-capture={htmlInCanvas}
        className="h-full min-h-0 w-full overflow-hidden"
        style={
          {
            "--desktop-canvas-surface-opacity": `${100 - preferences.surfaceTransparency}%`,
            "--desktop-canvas-surface-blur": `${(preferences.surfaceBlur / 100) * 32}px`,
          } as React.CSSProperties
        }
      >
        {pageBound ? (
          content
        ) : running && Effect && effect && renderer ? (
          <CanvasEffectBoundary
            key={variantKey}
            fallback={content}
            onFailure={() => reportEffectFailure(effect, renderer)}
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
                className="h-full min-h-0 w-full overflow-hidden"
              >
                {content}
              </Effect>
            </Suspense>
          </CanvasEffectBoundary>
        ) : (
          content
        )}
      </div>
    </CanvasPortalProvider>
  )
}

/**
 * Scroll-dependent effects must own the page viewport. Wrapping the fixed
 * Desktop shell hides scrolling in nested ScrollAreas and freezes the effect.
 */
export function DesktopCanvasPageEffect({
  children,
  className,
  nativeSurface = false,
}: {
  children: ReactNode
  className?: string
  nativeSurface?: boolean
}) {
  const {
    preferences,
    effectiveEffect,
    effectRenderer,
    reportEffectFailure,
    active,
  } = useDesktopPresentation()
  const background = useCanvasBackgroundUrl(
    preferences.mode === "canvas" ? preferences.background : ""
  )
  const effect = effectiveEffect
  const pageBound =
    preferences.mode === "canvas" &&
    (effect === "peel" || effect === "particle-scroll" || effect === "bend")
  const renderer = effect ? effectRenderer(effect) : null
  const variant = `${effect ?? "none"}:${renderer ?? "none"}`
  const running = pageBound && active && renderer !== null && effect !== null
  const Effect = effect && renderer ? components[effect][renderer] : null
  const fallback = <ScrollArea className={className}>{children}</ScrollArea>
  // Child WebView2 windows are placed in window coordinates, outside the DOM.
  // A scrolling page (or a scroll-bound Canvas effect) moves DOM placeholders
  // ahead of the native child IPC, exposing a stale underlay. Native routes
  // must own a fixed, non-scrolling viewport instead.
  if (nativeSurface) {
    return (
      <div
        data-desktop-native-viewport
        className={cn(
          "relative flex min-h-0 flex-col overflow-hidden [&_[data-desktop-page-title]]:shrink-0",
          className
        )}
      >
        {children}
      </div>
    )
  }
  if (!running || !Effect || !effect || !renderer) return fallback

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
      onFailure={() => reportEffectFailure(effect, renderer)}
    >
      <Suspense fallback={fallback}>
        <CanvasPortalProvider>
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
            <CanvasPortalHost />
          </Effect>
        </CanvasPortalProvider>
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
  condensed = false,
}: {
  title: string
  subtitle: string
  effect: CanvasEffect
  compact: boolean
  target?: string
  sectionLabel?: string
  transparent?: boolean
  condensed?: boolean
}) {
  return (
    <div
      data-canvas-art={effect}
      className={cn(
        "relative flex h-full w-full min-w-0 flex-col justify-between overflow-hidden rounded-xl bg-card",
        condensed && "sm:flex-row sm:items-center sm:gap-4",
        condensed
          ? "p-3 sm:px-5"
          : compact
            ? "p-4 sm:px-6 sm:py-5"
            : "p-5 sm:px-7 sm:py-6",
        transparent && "bg-transparent",
        !transparent &&
          effect === "ripple" &&
          "bg-[radial-gradient(ellipse_at_85%_55%,var(--color-accent),var(--color-card)_58%)]",
        !transparent &&
          effect === "glitch" &&
          "bg-[repeating-linear-gradient(0deg,var(--color-card)_0px,var(--color-card)_5px,var(--color-muted)_6px)]",
        !transparent &&
          effect === "retro-dither" &&
          "bg-[radial-gradient(var(--color-border)_1px,transparent_1px)] [background-size:9px_9px]",
        !transparent &&
          effect === "canvas" &&
          "bg-[repeating-linear-gradient(105deg,var(--color-card)_0px,var(--color-card)_8px,var(--color-muted)_9px)]"
      )}
    >
      <div
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-0",
          !transparent &&
            effect === "grid" &&
            "[background-image:linear-gradient(to_right,var(--color-border)_1px,transparent_1px),linear-gradient(to_bottom,var(--color-border)_1px,transparent_1px)] [background-size:36px_36px] opacity-40",
          !transparent &&
            effect === "glitch" &&
            "[background-image:repeating-linear-gradient(to_right,var(--color-foreground)_0px,transparent_1px,transparent_13px)] opacity-25",
          !transparent &&
            effect === "retro-dither" &&
            "[background-image:repeating-linear-gradient(0deg,transparent_0px,transparent_5px,var(--color-border)_6px)] opacity-40",
          !transparent &&
            effect === "canvas" &&
            "[background-image:repeating-linear-gradient(90deg,transparent_0px,transparent_3px,var(--color-border)_4px)] opacity-20"
        )}
      />
      {!transparent && effect === "ripple" ? (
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
      {!transparent && effect === "glitch" ? (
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
      {!transparent ? (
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
      ) : null}
      <div
        className={cn(
          "relative flex items-center justify-between gap-3",
          condensed && "shrink-0 justify-end sm:order-2 sm:max-w-[65%]"
        )}
      >
        <span
          className={cn(
            "flex items-center gap-2 font-mono text-[10px] font-semibold tracking-[0.2em] text-muted-foreground uppercase",
            condensed && "hidden"
          )}
        >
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
      <div
        className={cn(
          "relative flex min-w-0 flex-col gap-1",
          condensed && "min-h-0 flex-1 justify-center sm:order-1"
        )}
      >
        <strong
          className={cn(
            "truncate leading-none font-semibold tracking-[-0.04em]",
            condensed
              ? "text-lg sm:text-xl"
              : compact
                ? "text-2xl sm:text-3xl"
                : "text-2xl sm:text-4xl"
          )}
        >
          {title}
        </strong>
        <span
          className={cn(
            "truncate text-xs text-muted-foreground sm:text-sm",
            condensed && "text-xs"
          )}
        >
          {subtitle}
        </span>
      </div>
      <div
        className={cn(
          "relative flex items-center gap-3 text-[10px] font-medium tracking-wider text-muted-foreground uppercase",
          condensed && "hidden"
        )}
      >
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
  const condensed = preferences.compactPageHeader
  return (
    <Card
      size="sm"
      data-desktop-page-title
      aria-label={`${title} page title`}
      className={cn(
        "mb-5 gap-0 py-0 transition-[height] duration-200",
        condensed ? "h-24" : "h-44"
      )}
    >
      <ArtContent
        title={title}
        subtitle={subtitle}
        target={target}
        sectionLabel="DESKTOP"
        effect="grid"
        compact
        condensed={condensed}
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
    effectiveEffect,
    effectRenderer,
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

  const effect = effectiveEffect
  const hadWebGpuFailure = Boolean(
    effect && failedVariants.has(`${effect}:webgpu`)
  )
  const preferredRenderer = effect ? effectRenderer(effect) : null
  const renderer =
    preferredRenderer === "webgpu" && hadWebGpuFailure
      ? "webgl"
      : preferredRenderer
  const variantKey = `${effect ?? "none"}:${renderer ?? "none"}`
  const failed = failedVariants.has(variantKey)
  const canRetry = failed || hadWebGpuFailure
  const visual = (
    <ArtContent
      title={title}
      subtitle={subtitle}
      target={target}
      effect={effect ?? "canvas"}
      compact={compact}
    />
  )
  const Effect = effect && renderer ? components[effect][renderer] : null
  const running =
    effect !== null &&
    renderer !== null &&
    active &&
    inViewport &&
    !failed &&
    (renderer === "webgpu" ? webgpu === "available" : webgl2 === "available")
  const rendererLabel =
    !effect || !renderer
      ? "Unavailable"
      : !active || !inViewport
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
                : !running && renderer === "webgl" && webgl2 === "unavailable"
                  ? "Static fallback"
                  : renderer === "webgpu"
                    ? "WebGPU"
                    : "WebGL"
  const rendererTone: StatusBadgeTone =
    rendererLabel === "Unavailable"
      ? "error"
      : rendererLabel === "Static fallback" ||
          rendererLabel === "WebGL fallback"
        ? "warn"
        : rendererLabel === "Checking GPU"
          ? "info"
          : rendererLabel === "Paused" || rendererLabel === "Reduced motion"
            ? "neutral"
            : "success"
  const resetKey = `${variantKey}:${retryRevision}`

  return (
    <section
      ref={sectionRef}
      data-desktop-canvas-hero
      data-canvas-effect={effect ?? "none"}
      data-canvas-renderer={renderer ?? "none"}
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
        {running && Effect ? (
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
            {effect ? effect.replace("-", " ") : "No supported effect"}
          </Badge>
          <StatusBadge tone={rendererTone} className="text-[10px]">
            <Cpu data-icon="inline-start" />
            {rendererLabel}
          </StatusBadge>
        </div>
      </div>
    </section>
  )
}
