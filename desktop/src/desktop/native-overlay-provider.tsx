import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"

import { useTheme } from "@/components/layout/theme-provider"
import { useDesktopPresentation } from "./presentation/state"
import {
  NATIVE_OVERLAY_EVENTS,
  NativeOverlayRegistry,
  type NativeOverlayAction,
  type NativeOverlayActionHandler,
  type NativeOverlaySurface,
  type NativeOverlayTheme,
} from "./native-overlay-model"

export interface NativeOverlayContextValue {
  open: (surface: NativeOverlaySurface, onAction: NativeOverlayActionHandler) => () => void
  dismiss: (id: string) => void
  available: boolean
}

const Context = createContext<NativeOverlayContextValue | null>(null)

function currentScheme(theme: string): "light" | "dark" {
  if (theme === "light" || theme === "dark") return theme
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
}

function makeSession() {
  return `overlay-${crypto.randomUUID()}`
}

/** The Desktop shell alone owns callbacks and mutations. Overlay WebView
 * receives a presentation snapshot, never functions or API credentials. */
export function DesktopNativeOverlayProvider({ children }: { children: ReactNode }) {
  const [registry] = useState(() => new NativeOverlayRegistry(makeSession()))
  const revision = useSyncExternalStore(
    useCallback((listener: () => void) => registry.subscribe(listener), [registry]),
    useCallback(() => registry.revision, [registry]),
  )
  const { theme } = useTheme()
  const { preferences, reducedMotion } = useDesktopPresentation()
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia("(prefers-color-scheme: dark)").matches
  )
  const [available, setAvailable] = useState(false)
  const [listenersReady, setListenersReady] = useState(false)
  const ready = useRef(false)
  const mounted = useRef(true)
  const jobs = useRef<Promise<void>>(Promise.resolve())
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)")
    const update = () => setSystemDark(query.matches)
    query.addEventListener("change", update)
    return () => query.removeEventListener("change", update)
  }, [])
  const themeSnapshot = useMemo<NativeOverlayTheme>(
    () => ({
      scheme: theme === "system" ? (systemDark ? "dark" : "light") : currentScheme(theme),
      mode: preferences.mode,
      surfaceTransparency: preferences.surfaceTransparency,
      surfaceBlur: preferences.surfaceBlur,
      reducedMotion,
    }),
    [theme, systemDark, preferences.mode, preferences.surfaceTransparency, preferences.surfaceBlur, reducedMotion]
  )
  const registryRef = useRef(registry)
  const themeRef = useRef(themeSnapshot)
  themeRef.current = themeSnapshot

  const sequence = useCallback((task: () => Promise<void>) => {
    jobs.current = jobs.current.catch(() => {}).then(task).catch(() => {
      if (mounted.current) {
        setAvailable(false)
      }
    })
  }, [])

  const publish = useCallback(() => {
    sequence(async () => {
      if (!ready.current || !mounted.current) return
      const snapshot = registryRef.current.snapshot(themeRef.current)
      if (snapshot.surfaces.length === 0) {
        await invoke("desktop_overlay_host_dismiss")
      } else {
        await invoke("desktop_overlay_host_present", { frame: snapshot })
        if (mounted.current) setAvailable(true)
      }
    })
  }, [sequence])

  useEffect(() => {
    mounted.current = true
    let disposed = false
    const off: (() => void)[] = []
    const connect = async () => {
      const stopReady = await listen(NATIVE_OVERLAY_EVENTS.ready, () => {
        if (disposed) return
        ready.current = true
        publish()
      })
      if (disposed) { stopReady(); return }
      off.push(stopReady)
      const stopAction = await listen<NativeOverlayAction>(
        NATIVE_OVERLAY_EVENTS.action,
        (event) => {
          if (disposed) return
          registryRef.current.dispatch(event.payload)
        }
      )
      if (disposed) { stopAction(); return }
      off.push(stopAction)
      setListenersReady(true)
    }
    void connect().catch(() => {
      if (!disposed) setAvailable(false)
    })
    return () => {
      disposed = true
      mounted.current = false
      ready.current = false
      setListenersReady(false)
      off.forEach((stop) => stop())
      sequence(async () => {
        await invoke("desktop_overlay_host_dismiss").catch(() => {})
        await invoke("desktop_overlay_host_dispose").catch(() => {})
      })
    }
  }, [publish, sequence])

  useEffect(() => {
    if (revision < 0) return
    if (!listenersReady) return
    if (registry.surfaces.length > 0 && !ready.current) {
      sequence(async () => {
        await invoke("desktop_overlay_host_prepare")
      })
    } else if (ready.current) {
      publish()
    }
  }, [revision, registry, listenersReady, publish, sequence])

  useEffect(() => {
    if (ready.current) publish()
  }, [themeSnapshot, publish])

  const open = useCallback(
    (surface: NativeOverlaySurface, handler: NativeOverlayActionHandler) =>
      registry.open(surface, handler),
    [registry]
  )
  const dismiss = useCallback((id: string) => registry.dismiss(id), [registry])
  const value = useMemo(() => ({ open, dismiss, available }), [open, dismiss, available])

  return <Context.Provider value={value}>{children}</Context.Provider>
}

export function useNativeOverlay() {
  const value = useContext(Context)
  if (!value) throw new Error("useNativeOverlay must be used inside DesktopNativeOverlayProvider")
  return value
}
