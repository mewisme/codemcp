import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"

import { clearCanvasBackground } from "./background-storage"
import {
  type CanvasEngine,
  compatibleCanvasEffects,
  compatibleCanvasVariant,
} from "./capabilities"
import type { CanvasEffect } from "./model"
import {
  defaultPresentation,
  type DesktopPresentationPreferences,
  isLocalCanvasBackground,
  parsePresentationPreferences,
  PRESENTATION_STORAGE_KEY,
  recentCanvasBackgrounds,
  resolveCanvasRenderer,
  type WebGPUCapability,
} from "./model"

function loadPreferences() {
  if (typeof window === "undefined") return { ...defaultPresentation }
  try {
    return parsePresentationPreferences(
      JSON.parse(
        window.localStorage.getItem(PRESENTATION_STORAGE_KEY) ?? "null"
      )
    )
  } catch {
    return { ...defaultPresentation }
  }
}

function motionReduced() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
}

function webgl2Available() {
  if (typeof document === "undefined") return false
  try {
    const canvas = document.createElement("canvas")
    const context = canvas.getContext("webgl2", {
      powerPreference: "low-power",
    })
    if (!context) return false
    context.getExtension("WEBGL_lose_context")?.loseContext()
    return true
  } catch {
    return false
  }
}

function htmlInCanvasAvailable() {
  if (typeof document === "undefined") return false
  try {
    const canvas = document.createElement("canvas") as HTMLCanvasElement & {
      requestPaint?: () => void
    }
    const context = canvas.getContext("2d") as
      | (CanvasRenderingContext2D & {
          drawElementImage?: (element: Element, x: number, y: number) => void
        })
      | null
    return (
      typeof context?.drawElementImage === "function" &&
      typeof canvas.requestPaint === "function"
    )
  } catch {
    return false
  }
}

type PresentationContext = {
  preferences: DesktopPresentationPreferences
  update: (next: Partial<DesktopPresentationPreferences>) => void
  webgpu: WebGPUCapability
  webgl2: "checking" | "available" | "unavailable"
  htmlInCanvas: "checking" | "available" | "unavailable"
  effectiveRenderer: "webgl" | "webgpu"
  availableEffects: ReturnType<typeof compatibleCanvasEffects>
  effectiveEffect: CanvasEffect | null
  effectRenderer: (effect: CanvasEffect) => CanvasEngine | null
  reportEffectFailure: (effect: CanvasEffect, renderer: CanvasEngine) => void
  reducedMotion: boolean
  visible: boolean
  active: boolean
}

const Context = createContext<PresentationContext | null>(null)

export function DesktopPresentationProvider({
  children,
}: {
  children: ReactNode
}) {
  const [preferences, setPreferences] = useState(loadPreferences)
  // Portals such as Sonner mount under body, outside DesktopCanvasShell.
  // Publish the same surface material there before paint so every floating
  // surface follows the one canonical Standard/Canvas configuration.
  useLayoutEffect(() => {
    const body = document.body
    body.dataset.desktopPresentationMode = preferences.mode
    body.style.setProperty(
      "--desktop-canvas-surface-opacity",
      `${100 - preferences.surfaceTransparency}%`
    )
    body.style.setProperty(
      "--desktop-canvas-surface-blur",
      `${(preferences.surfaceBlur / 100) * 32}px`
    )
    return () => {
      delete body.dataset.desktopPresentationMode
      body.style.removeProperty("--desktop-canvas-surface-opacity")
      body.style.removeProperty("--desktop-canvas-surface-blur")
    }
  }, [
    preferences.mode,
    preferences.surfaceTransparency,
    preferences.surfaceBlur,
  ])
  // Cross-window storage updates must not be written back by their receivers.
  // A ref also composes multiple local updates in one event tick correctly.
  const preferencesRef = useRef(preferences)
  const [webgpu, setWebgpu] = useState<WebGPUCapability>("checking")
  const [webgl2, setWebgl2] = useState<
    "checking" | "available" | "unavailable"
  >("checking")
  const [htmlInCanvas, setHtmlInCanvas] = useState<
    "checking" | "available" | "unavailable"
  >("checking")
  const [reducedMotion, setReducedMotion] = useState(motionReduced)
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || !document.hidden
  )
  const [failedVariants, setFailedVariants] = useState<ReadonlySet<string>>(
    () => new Set()
  )

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== PRESENTATION_STORAGE_KEY) return
      try {
        const incoming = parsePresentationPreferences(
          JSON.parse(event.newValue ?? "null")
        )
        preferencesRef.current = incoming
        setPreferences(incoming)
      } catch {
        preferencesRef.current = { ...defaultPresentation }
        setPreferences(preferencesRef.current)
      }
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [])

  useEffect(() => {
    const query = window.matchMedia?.("(prefers-reduced-motion: reduce)")
    if (!query) return
    const onChange = () => setReducedMotion(query.matches)
    query.addEventListener?.("change", onChange)
    return () => query.removeEventListener?.("change", onChange)
  }, [])

  useEffect(() => {
    const onVisibility = () => setVisible(!document.hidden)
    document.addEventListener("visibilitychange", onVisibility)
    return () => document.removeEventListener("visibilitychange", onVisibility)
  }, [])

  useEffect(() => {
    if (preferences.mode !== "canvas" || webgl2 !== "checking") return
    // Probe after mount so normal Desktop startup never creates a GPU context.
    const handle = window.requestAnimationFrame(() => {
      setWebgl2(webgl2Available() ? "available" : "unavailable")
    })
    return () => window.cancelAnimationFrame(handle)
  }, [preferences.mode, webgl2])

  useEffect(() => {
    if (preferences.mode !== "canvas" || htmlInCanvas !== "checking") return
    const handle = window.requestAnimationFrame(() => {
      setHtmlInCanvas(htmlInCanvasAvailable() ? "available" : "unavailable")
    })
    return () => window.cancelAnimationFrame(handle)
  }, [preferences.mode, htmlInCanvas])

  useEffect(() => {
    if (preferences.mode !== "canvas" || preferences.renderer === "webgl")
      return
    let cancelled = false
    const probe = async () => {
      try {
        if (!("gpu" in navigator) || !navigator.gpu) {
          if (!cancelled) setWebgpu("unavailable")
          return
        }
        const adapter = await navigator.gpu.requestAdapter({
          powerPreference: "low-power",
        })
        if (!adapter) {
          if (!cancelled) setWebgpu("unavailable")
          return
        }
        // Adapter presence alone does not mean WebGPU can create a render device.
        const device = await adapter.requestDevice()
        device.destroy()
        if (!cancelled) setWebgpu("available")
      } catch {
        if (!cancelled) setWebgpu("unavailable")
      }
    }
    void probe()
    return () => {
      cancelled = true
    }
  }, [preferences.mode, preferences.renderer])

  const update = useCallback(
    (next: Partial<DesktopPresentationPreferences>) => {
      const previous = preferencesRef.current
      const recentBackgrounds =
        next.background && next.background !== previous.background
          ? recentCanvasBackgrounds(
              next.background,
              previous.background,
              ...previous.recentBackgrounds
            )
          : previous.recentBackgrounds
      const updated = parsePresentationPreferences({
        ...previous,
        ...next,
        recentBackgrounds,
      })
      preferencesRef.current = updated
      setPreferences(updated)
      for (const background of previous.recentBackgrounds) {
        if (
          isLocalCanvasBackground(background) &&
          !updated.recentBackgrounds.includes(background) &&
          background !== updated.background
        ) {
          void clearCanvasBackground(background).catch(() => {})
        }
      }
      try {
        window.localStorage.setItem(
          PRESENTATION_STORAGE_KEY,
          JSON.stringify(updated)
        )
      } catch {
        // Appearance remains usable with storage blocked or unavailable.
      }
    },
    []
  )
  const reportEffectFailure = useCallback(
    (effect: CanvasEffect, renderer: CanvasEngine) => {
      setFailedVariants((previous) => {
        const key = `${effect}:${renderer}`
        if (previous.has(key)) return previous
        return new Set([...previous, key])
      })
    },
    []
  )
  const availableEffects = useMemo(
    () =>
      compatibleCanvasEffects(
        preferences.renderer,
        { webgl2, webgpu, htmlInCanvas },
        failedVariants
      ),
    [preferences.renderer, webgl2, webgpu, htmlInCanvas, failedVariants]
  )
  const effectiveEffect =
    preferences.effect === "none"
      ? null
      : (availableEffects.find((effect) => effect.id === preferences.effect)
          ?.id ??
        availableEffects[0]?.id ??
        null)
  const effectRenderer = useCallback(
    (effect: CanvasEffect) =>
      compatibleCanvasVariant(
        effect,
        preferences.renderer,
        { webgl2, webgpu, htmlInCanvas },
        failedVariants
      ),
    [preferences.renderer, webgl2, webgpu, htmlInCanvas, failedVariants]
  )
  const context = useMemo<PresentationContext>(
    () => ({
      preferences,
      update,
      webgpu: preferences.renderer === "webgl" ? "unavailable" : webgpu,
      webgl2,
      htmlInCanvas,
      effectiveRenderer: resolveCanvasRenderer(preferences.renderer, webgpu),
      availableEffects,
      effectiveEffect,
      effectRenderer,
      reportEffectFailure,
      reducedMotion,
      visible,
      active:
        preferences.mode === "canvas" &&
        preferences.animate &&
        !reducedMotion &&
        visible,
    }),
    [
      preferences,
      update,
      webgpu,
      webgl2,
      htmlInCanvas,
      reducedMotion,
      visible,
      availableEffects,
      effectiveEffect,
      effectRenderer,
      reportEffectFailure,
    ]
  )

  return <Context.Provider value={context}>{children}</Context.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components
export function useDesktopPresentation() {
  const value = useContext(Context)
  if (!value) throw new Error("DesktopPresentationProvider is missing")
  return value
}
