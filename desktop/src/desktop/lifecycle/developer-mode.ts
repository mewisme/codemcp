import { useCallback, useEffect, useState } from "react"

export const DESKTOP_DEVELOPER_MODE_KEY = "codemcp-desktop-developer-mode-v1"

export function readDesktopDeveloperMode() {
  try {
    return window.localStorage.getItem(DESKTOP_DEVELOPER_MODE_KEY) === "true"
  } catch {
    return false
  }
}

/** Desktop-shell preference only; not a security or Go runtime permission. */
export function useDesktopDeveloperMode() {
  const [enabled, setEnabled] = useState(readDesktopDeveloperMode)

  const update = useCallback((next: boolean) => {
    setEnabled(next)
    try {
      if (next) window.localStorage.setItem(DESKTOP_DEVELOPER_MODE_KEY, "true")
      else window.localStorage.removeItem(DESKTOP_DEVELOPER_MODE_KEY)
    } catch {
      // An unavailable storage backend must not prevent local use.
    }
  }, [])

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === DESKTOP_DEVELOPER_MODE_KEY || event.key === null)
        setEnabled(readDesktopDeveloperMode())
    }
    window.addEventListener("storage", sync)
    return () => window.removeEventListener("storage", sync)
  }, [])

  return { enabled, setEnabled: update }
}
