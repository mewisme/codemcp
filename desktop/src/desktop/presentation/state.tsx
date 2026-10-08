import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"

import {
  defaultPresentation,
  parsePresentationPreferences,
  PRESENTATION_STORAGE_KEY,
  resolveCanvasRenderer,
  type DesktopPresentationPreferences,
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

type PresentationContext = {
  preferences: DesktopPresentationPreferences
  update: (next: Partial<DesktopPresentationPreferences>) => void
  webgpu: WebGPUCapability
  webgl2: "checking" | "available" | "unavailable"
  effectiveRenderer: "webgl" | "webgpu"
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
  // Cross-window storage updates must not be written back by their receivers.
  // A ref also composes multiple local updates in one event tick correctly.
  const preferencesRef = useRef(preferences)
  const [webgpu, setWebgpu] = useState<WebGPUCapability>("checking")
  const [webgl2, setWebgl2] = useState<
    "checking" | "available" | "unavailable"
  >("checking")
  const [reducedMotion, setReducedMotion] = useState(motionReduced)
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || !document.hidden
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
      const updated = parsePresentationPreferences({
        ...preferencesRef.current,
        ...next,
      })
      preferencesRef.current = updated
      setPreferences(updated)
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
  const context = useMemo<PresentationContext>(
    () => ({
      preferences,
      update,
      webgpu: preferences.renderer === "webgl" ? "unavailable" : webgpu,
      webgl2,
      effectiveRenderer: resolveCanvasRenderer(preferences.renderer, webgpu),
      reducedMotion,
      visible,
      active:
        preferences.mode === "canvas" &&
        preferences.animate &&
        !reducedMotion &&
        visible,
    }),
    [preferences, update, webgpu, webgl2, reducedMotion, visible]
  )

  return <Context.Provider value={context}>{children}</Context.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components
export function useDesktopPresentation() {
  const value = useContext(Context)
  if (!value) throw new Error("DesktopPresentationProvider is missing")
  return value
}
