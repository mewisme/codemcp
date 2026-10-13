import type { Dispatch, SetStateAction } from "react"
import { useEffect, useState } from "react"

import { authenticateTelegramSession } from "./api"
import type { MiniAppFeed } from "./stream"
import {
  initializeTelegramMiniApp,
  loadMiniAppPreferences,
  type MiniAppPreferences,
  saveMiniAppPreferences,
  telegramWebApp,
} from "./telegram"
import type { SelectedItem } from "./types"

const defaultPreferences: MiniAppPreferences = {
  density: "comfortable",
  autoFollow: true,
  defaultFeed: "runtime",
}

export function useMiniAppSession(
  launchTarget: SelectedItem | null,
  setActiveFeed: Dispatch<SetStateAction<MiniAppFeed>>
) {
  const [initData] = useState(() => telegramWebApp()?.initData?.trim() || "")
  const [authenticated, setAuthenticated] = useState(false)
  const [authError, setAuthError] = useState(() =>
    initData ? "" : "Telegram Mini App context is unavailable"
  )
  const [telegramActive, setTelegramActive] = useState(
    () => telegramWebApp()?.isActive !== false
  )
  const [preferences, setPreferences] =
    useState<MiniAppPreferences>(defaultPreferences)
  const [preferencesLoaded, setPreferencesLoaded] = useState(false)

  useEffect(() => initializeTelegramMiniApp(), [])

  useEffect(() => {
    let cancelled = false
    void loadMiniAppPreferences().then((loaded) => {
      if (cancelled) return
      setPreferences(loaded)
      setActiveFeed(launchTarget?.feed ?? loaded.defaultFeed)
      setPreferencesLoaded(true)
    })
    return () => {
      cancelled = true
    }
  }, [launchTarget, setActiveFeed])

  useEffect(() => {
    if (!preferencesLoaded) return
    void saveMiniAppPreferences(preferences)
  }, [preferences, preferencesLoaded])

  useEffect(() => {
    if (!initData) return
    let cancelled = false
    void authenticateTelegramSession(initData)
      .then(() => {
        if (!cancelled) setAuthenticated(true)
      })
      .catch((error) => {
        if (!cancelled) {
          setAuthError(
            error instanceof Error
              ? error.message
              : "Telegram Mini App authentication failed"
          )
        }
      })
    return () => {
      cancelled = true
    }
  }, [initData])

  return {
    initData,
    authenticated,
    authError,
    telegramActive,
    setTelegramActive,
    preferences,
    setPreferences,
  }
}
