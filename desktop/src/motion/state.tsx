import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"

import { Cuts } from "@/components/keyframery/cuts"
import { IconMoves } from "@/components/keyframery/icon-moves"

import {
  defaultDesktopMotion,
  DESKTOP_MOTION_STORAGE_KEY,
  type DesktopMotionPreferences,
  parseDesktopMotionPreferences,
} from "./model"

function loadPreferences() {
  if (typeof window === "undefined") return { ...defaultDesktopMotion }
  try {
    return parseDesktopMotionPreferences(
      JSON.parse(
        window.localStorage.getItem(DESKTOP_MOTION_STORAGE_KEY) ?? "null"
      )
    )
  } catch {
    return { ...defaultDesktopMotion }
  }
}

function systemReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
}

interface MotionContext {
  preferences: DesktopMotionPreferences
  update: (next: Partial<DesktopMotionPreferences>) => void
  reducedMotion: boolean
  active: boolean
}

const Context = createContext<MotionContext | null>(null)

export function DesktopMotionProvider({ children }: { children: ReactNode }) {
  const [preferences, setPreferences] = useState(loadPreferences)
  const current = useRef(preferences)
  const [reducedMotion, setReducedMotion] = useState(systemReducedMotion)

  useEffect(() => {
    const query = window.matchMedia?.("(prefers-reduced-motion: reduce)")
    if (!query) return
    const onChange = () => setReducedMotion(query.matches)
    query.addEventListener?.("change", onChange)
    return () => query.removeEventListener?.("change", onChange)
  }, [])

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== DESKTOP_MOTION_STORAGE_KEY) return
      try {
        const incoming = parseDesktopMotionPreferences(
          JSON.parse(event.newValue ?? "null")
        )
        current.current = incoming
        setPreferences(incoming)
      } catch {
        current.current = { ...defaultDesktopMotion }
        setPreferences(current.current)
      }
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [])

  const update = useCallback((next: Partial<DesktopMotionPreferences>) => {
    const result = parseDesktopMotionPreferences({
      ...current.current,
      ...next,
    })
    current.current = result
    setPreferences(result)
    try {
      window.localStorage.setItem(
        DESKTOP_MOTION_STORAGE_KEY,
        JSON.stringify(result)
      )
    } catch {
      // Motion stays interactive if the host blocks storage.
    }
  }, [])

  // WebView2 supports WAAPI; avoid invoking it in unsupported environments.
  const active =
    preferences.enabled &&
    !reducedMotion &&
    typeof Element !== "undefined" &&
    typeof Element.prototype.animate === "function"

  const value = useMemo(
    () => ({
      preferences,
      update,
      reducedMotion,
      active,
    }),
    [preferences, update, reducedMotion, active]
  )

  return (
    <Context.Provider value={value}>
      <Cuts
        enabled={active}
        pace={preferences.pace}
        dialog={preferences.dialog}
        sheet={preferences.sheet}
        drawer={preferences.drawer}
        tabs={preferences.tabs}
        toast={preferences.toast}
        responses={preferences.responses}
      />
      {active && preferences.icons && preferences.responses === "on" ? (
        <IconMoves on="press" />
      ) : null}
      {children}
    </Context.Provider>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export function useDesktopMotion() {
  const context = useContext(Context)
  if (!context) throw new Error("DesktopMotionProvider is missing")
  return context
}
