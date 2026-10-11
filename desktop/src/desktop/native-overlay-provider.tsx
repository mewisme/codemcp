import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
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
  type NativeOverlayRendered,
  type NativeOverlaySurface,
  type NativeOverlayTheme,
} from "./native-overlay-model"

export interface NativeOverlayContextValue {
  open: (surface: NativeOverlaySurface, onAction: NativeOverlayActionHandler) => () => void
  dismiss: (id: string) => void
  available: boolean
  presentedIds: readonly string[]
  supported: boolean | null
  failed: boolean
}

const Context = createContext<NativeOverlayContextValue | null>(null)

function currentScheme(theme: string): "light" | "dark" {
  if (theme === "light" || theme === "dark") return theme
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
}

function makeSession() {
  return `overlay-${crypto.randomUUID()}`
}

// A native IPC Promise can remain unresolved if WebView2 or the Tauri event
// loop becomes unresponsive. Never let such a Promise hold the entire overlay
// command queue (including close/fallback) indefinitely.
function invokeWithin<T>(command: string, args?: Record<string, unknown>, timeoutMs = 2500): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`Native overlay IPC timed out: ${command}`)), timeoutMs)
    void (args === undefined ? invoke<T>(command) : invoke<T>(command, args))
      .then(resolve, reject)
      .finally(() => window.clearTimeout(timer))
  })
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
  const [presentedIds, setPresentedIds] = useState<readonly string[]>([])
  const [supported, setSupported] = useState<boolean | null>(null)
  const [failed, setFailed] = useState(false)
  const [listenersReady, setListenersReady] = useState(false)
  const ready = useRef(false)
  const pendingRender = useRef<NativeOverlayRendered | null>(null)
  const renderTimeout = useRef<number | null>(null)
  const mounted = useRef(true)
  const jobs = useRef<Promise<void>>(Promise.resolve())
  const faulted = useRef(false)
  const publishQueued = useRef(false)
  const lastPublished = useRef<string | null>(null)
  useEffect(() => {
    let active = true
    void invoke<{ availability: string }>("desktop_overlay_host_status")
      .then((status) => {
        if (active) setSupported(status?.availability === "available")
      })
      .catch(() => { if (active) setSupported(false) })
    return () => { active = false }
  }, [])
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
  useLayoutEffect(() => {
    // Publish the committed theme before native events or passive effects.
    themeRef.current = themeSnapshot
  }, [themeSnapshot])

  const sequence = useCallback((task: () => Promise<void>) => {
    jobs.current = jobs.current.catch(() => {}).then(async () => {
      if (!faulted.current) await task()
    }).catch(() => {
      // A timed-out IPC may still complete later. Freeze native publication
      // for this shell session and keep the trusted shadcn fallback active.
      // Do not wait on another potentially hung native command here.
      faulted.current = true
      ready.current = false
      lastPublished.current = null
      pendingRender.current = null
      if (renderTimeout.current !== null) {
        window.clearTimeout(renderTimeout.current)
        renderTimeout.current = null
      }
      if (mounted.current) {
        setAvailable(false)
        setPresentedIds([])
        setFailed(true)
        setSupported(false)
      }
      void invokeWithin("desktop_overlay_host_dismiss", undefined, 1000).catch(() => {})
    })
  }, [])

  const publish = useCallback(() => {
    // A rapid burst of tooltip hover/resize/theme updates only needs the
    // latest registry snapshot, never one IPC per intermediate revision.
    if (faulted.current || publishQueued.current) return
    publishQueued.current = true
    sequence(async () => {
      publishQueued.current = false
      if (!ready.current || !mounted.current) return
      const snapshot = registryRef.current.snapshot(themeRef.current)
      if (snapshot.surfaces.length === 0) {
        if (lastPublished.current === null) return
        lastPublished.current = null
        pendingRender.current = null
        if (renderTimeout.current !== null) {
          window.clearTimeout(renderTimeout.current)
          renderTimeout.current = null
        }
        await invokeWithin("desktop_overlay_host_dismiss")
        if (mounted.current) {
          setPresentedIds([])
          setAvailable(false)
        }
      } else {
        const signature = JSON.stringify({
          session: snapshot.session,
          revision: snapshot.revision,
          theme: snapshot.theme,
        })
        if (lastPublished.current === signature) return
        const candidate: NativeOverlayRendered = {
          session: snapshot.session,
          revision: snapshot.revision,
          surfaceIds: snapshot.surfaces.map((surface) => surface.id),
        }
        pendingRender.current = candidate
        await invokeWithin("desktop_overlay_host_present", { frame: snapshot })
        lastPublished.current = signature
        if (renderTimeout.current !== null) {
          window.clearTimeout(renderTimeout.current)
          renderTimeout.current = null
        }
        // Missing renderer ACK must never suppress the shell approval dialog.
        // The native host can accept eval() while its window is still hidden.
        if (pendingRender.current === candidate) {
          renderTimeout.current = window.setTimeout(() => {
            if (pendingRender.current !== candidate || !mounted.current) return
            sequence(async () => {
              if (pendingRender.current !== candidate) return
              pendingRender.current = null
              // Fail closed after a missing renderer ACK instead of
              // endlessly attempting to re-present a broken native host.
              faulted.current = true
              lastPublished.current = null
              await invokeWithin("desktop_overlay_host_dismiss", undefined, 1000).catch(() => {})
              if (mounted.current) {
                setPresentedIds([])
                setAvailable(false)
                setFailed(true)
                setSupported(false)
              }
            })
          }, 2200)
        }
      }
    })
  }, [sequence])

  useEffect(() => {
    mounted.current = true
    let disposed = false
    const off: (() => void)[] = []
    const connect = async () => {
      const stopReady = await listen(NATIVE_OVERLAY_EVENTS.ready, () => {
        if (disposed || faulted.current) return
        ready.current = true
        publish()
      })
      if (disposed) { stopReady(); return }
      off.push(stopReady)
      const stopRendered = await listen<NativeOverlayRendered>(
        NATIVE_OVERLAY_EVENTS.rendered,
        ({ payload }) => {
          if (disposed) return
          const candidate = pendingRender.current
          if (!candidate ||
              payload.session !== candidate.session ||
              payload.revision !== candidate.revision ||
              payload.revision !== registryRef.current.revision ||
              payload.surfaceIds.length !== candidate.surfaceIds.length ||
              !payload.surfaceIds.every((id, index) => id === candidate.surfaceIds[index])) return
          pendingRender.current = null
          if (renderTimeout.current !== null) {
            window.clearTimeout(renderTimeout.current)
            renderTimeout.current = null
          }
          setPresentedIds(candidate.surfaceIds)
          setAvailable(true)
          setFailed(false)
        }
      )
      if (disposed) { stopRendered(); return }
      off.push(stopRendered)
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
      pendingRender.current = null
      if (renderTimeout.current !== null) {
        window.clearTimeout(renderTimeout.current)
        renderTimeout.current = null
      }
      setListenersReady(false)
      setPresentedIds([])
      off.forEach((stop) => stop())
      if (!faulted.current) {
        sequence(async () => {
          await invokeWithin("desktop_overlay_host_dismiss", undefined, 1200).catch(() => {})
          await invokeWithin("desktop_overlay_host_dispose", undefined, 1200).catch(() => {})
        })
      } else {
        // A stuck native call must not hold teardown hostage; never re-enable
        // a faulted overlay or block unmount waiting on its IPC.
        void invokeWithin("desktop_overlay_host_dismiss", undefined, 1000).catch(() => {})
      }
    }
  }, [publish, sequence])

  useEffect(() => {
    if (revision < 0) return
    if (faulted.current) return
    if (!listenersReady || supported !== true) return
    if (registry.surfaces.length > 0 && !ready.current) {
      sequence(async () => {
        await invokeWithin("desktop_overlay_host_prepare", undefined, 5000)
      })
    } else if (ready.current) {
      publish()
    }
  }, [revision, registry, listenersReady, supported, publish, sequence])

  useEffect(() => {
    if (ready.current) publish()
  }, [themeSnapshot, publish])

  const open = useCallback(
    (surface: NativeOverlaySurface, handler: NativeOverlayActionHandler) =>
      registry.open(surface, handler),
    [registry]
  )
  const dismiss = useCallback((id: string) => registry.dismiss(id), [registry])
  const value = useMemo(
    () => ({ open, dismiss, available, presentedIds, supported, failed }),
    [open, dismiss, available, presentedIds, supported, failed]
  )

  return <Context.Provider value={value}>{children}</Context.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components -- hooks must share the provider's context identity
export function useNativeOverlay() {
  const value = useContext(Context)
  if (!value) throw new Error("useNativeOverlay must be used inside DesktopNativeOverlayProvider")
  return value
}

/** Register a presentation-only surface and retain its live business handler
 * in the trusted shell. Native readiness is acknowledged per surface rather
 * than inferred from the existence of some other overlay. */
// eslint-disable-next-line react-refresh/only-export-components -- native hooks share their provider context
export function useNativeOverlaySurface(
  surface: NativeOverlaySurface | null,
  onAction: NativeOverlayActionHandler
) {
  const { open, presentedIds } = useNativeOverlay()
  const actionRef = useRef(onAction)
  const surfaceRef = useRef(surface)
  useLayoutEffect(() => {
    // Stale native acknowledgments must see the latest committed identity
    // before any native action can arrive after the React commit.
    actionRef.current = onAction
    surfaceRef.current = surface
  }, [onAction, surface])
  useEffect(() => {
    if (!surface) return
    // An action received while React is switching runtime/request identity
    // must not be delivered to the new handler through a stale native frame.
    return open(surface, (action) => {
      if (surfaceRef.current?.id === surface.id) actionRef.current(action)
    })
  }, [surface, open])
  const presented = Boolean(surface && presentedIds.includes(surface.id))
  useEffect(() => {
    if (!presented) return
    // The old shadcn/Radix fallback may restore focus to the shell when it
    // unmounts. Reassert overlay focus *after* that DOM cleanup, but only
    // when CodeMCP still owns foreground. Rust enforces the latter condition.
    const frame = window.requestAnimationFrame(() => {
      void invoke("desktop_overlay_host_focus").catch(() => {})
    })
    return () => window.cancelAnimationFrame(frame)
  }, [presented])
  return presented
}

/** While a supported native surface is starting, keep the authenticated
 * WebView visible rather than flashing the DOM fallback over it. The fallback
 * becomes available promptly on unsupported hosts, failures or a stalled
 * native presentation. */
// eslint-disable-next-line react-refresh/only-export-components -- native hooks share their provider context
export function useNativeOverlayFallback(
  surfaceId: string | null,
  presented: boolean
) {
  const { supported, failed } = useNativeOverlay()
  const [timedOutId, setTimedOutId] = useState<string | null>(null)
  useEffect(() => {
    if (!surfaceId) {
      // A later open of the same Command/confirmation ID gets its own native
      // startup grace period instead of showing the fallback immediately.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTimedOutId(null)
      return
    }
    const timer = window.setTimeout(() => setTimedOutId(surfaceId), 1000)
    return () => window.clearTimeout(timer)
  }, [surfaceId])
  return Boolean(
    surfaceId && !presented &&
    (supported === false || failed || timedOutId === surfaceId)
  )
}
