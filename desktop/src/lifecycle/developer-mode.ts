import { isTauri } from "@tauri-apps/api/core"
import { useCallback, useEffect, useState } from "react"

import {
  type DesktopDevProfile,
  readDesktopDevProfile,
  updateDesktopDevProfile,
} from "../native/dev-restart"

export const DESKTOP_DEVELOPER_MODE_KEY = "codemcp-desktop-developer-mode-v1"

const unavailableProfile: DesktopDevProfile = {
  enabled: false,
  mode: "auto",
  verified: false,
  reason: "Native developer profile unavailable.",
}

let profile = unavailableProfile
let loaded = false
let pending: Promise<DesktopDevProfile> | null = null
const listeners = new Set<() => void>()

function browserEnabled() {
  try {
    return window.localStorage.getItem(DESKTOP_DEVELOPER_MODE_KEY) === "true"
  } catch {
    return false
  }
}

function publish(next: DesktopDevProfile) {
  profile = next
  loaded = true
  for (const listener of listeners) listener()
}

export function readDesktopDeveloperMode() {
  return isTauri() ? profile.enabled : browserEnabled()
}

export function readDesktopDeveloperProfile() {
  return profile
}

export function refreshDesktopDeveloperProfile() {
  if (pending) return pending
  pending = (
    isTauri()
      ? readDesktopDevProfile()
      : Promise.resolve({ ...unavailableProfile, enabled: browserEnabled() })
  )
    .then((next) => {
      publish(next)
      return next
    })
    .catch(() => {
      publish(unavailableProfile)
      return unavailableProfile
    })
    .finally(() => {
      pending = null
    })
  return pending
}

/** Never infer native permissions from localStorage or frontend UI state. */
export async function saveDesktopDeveloperProfile(
  next: Pick<
    DesktopDevProfile,
    "enabled" | "mode" | "distribution" | "source_dir"
  >
) {
  if (!isTauri()) throw new Error("Native developer options are unavailable.")
  // Serialize mutation against in-flight native read to avoid stale overwrites.
  if (pending) await pending
  const result = await updateDesktopDevProfile(next)
  publish(result)
  return result
}

export function useDesktopDeveloperMode() {
  const [state, setState] = useState(() => ({
    profile: isTauri() ? profile : { ...profile, enabled: browserEnabled() },
    loaded,
  }))
  useEffect(() => {
    const sync = () => setState({ profile, loaded })
    listeners.add(sync)
    sync()
    if (!loaded || !isTauri()) void refreshDesktopDeveloperProfile()
    return () => {
      listeners.delete(sync)
    }
  }, [])

  const refresh = useCallback(() => refreshDesktopDeveloperProfile(), [])
  const save = useCallback(
    (
      next: Pick<
        DesktopDevProfile,
        "enabled" | "mode" | "distribution" | "source_dir"
      >
    ) => saveDesktopDeveloperProfile(next),
    []
  )
  const setEnabled = useCallback((next: boolean) => {
    if (!isTauri()) {
      try {
        if (next)
          window.localStorage.setItem(DESKTOP_DEVELOPER_MODE_KEY, "true")
        else window.localStorage.removeItem(DESKTOP_DEVELOPER_MODE_KEY)
      } catch {
        // Browser previews cannot grant any native capability.
      }
      publish({ ...unavailableProfile, enabled: next })
      return Promise.resolve(readDesktopDeveloperProfile())
    }
    return saveDesktopDeveloperProfile({
      enabled: next,
      mode: profile.mode,
      distribution: profile.distribution,
      source_dir: profile.source_dir,
    })
  }, [])

  return {
    enabled: state.profile.enabled,
    profile: state.profile,
    loaded: state.loaded,
    refresh,
    save,
    setEnabled,
  }
}
