import { useCallback, useEffect, useRef, useState } from "react"

import type { SettingResult } from "@/lib/api-types"

import type { DesktopSetupClient } from "../client"
import {
  isConfigReviewStep,
  setupStep,
  unsupportedConfigSections,
} from "../model"
import type { LauncherOnboardingState, SetupInventory } from "../types"
import { errorText } from "./errors"

export type PendingSetting = {
  item: SettingResult
  value: string
  action: "set" | "unset" | "rotate" | "verify"
}

export function useSetupSettings({
  client,
  deferred,
  inventory,
  onboarding,
  busy,
  sessionTargetId,
  sessionRunId,
  sessionGeneration,
  sessionIdentity,
  invalidateInventory,
}: {
  client: DesktopSetupClient
  deferred: boolean
  inventory: SetupInventory | null
  onboarding: LauncherOnboardingState
  busy: string
  sessionTargetId?: string
  sessionRunId?: string
  sessionGeneration?: number
  sessionIdentity: string
  invalidateInventory: () => void
}) {
  const settingsEpoch = useRef(0)
  const catalogAttempts = useRef(new Set<string>())
  const [settings, setSettings] = useState<SettingResult[]>([])
  const [settingsTargetId, setSettingsTargetId] = useState("")
  const [settingsLoading, setSettingsLoading] = useState(false)
  const [settingsError, setSettingsError] = useState("")
  const [settingBusy, setSettingBusy] = useState("")
  const [pendingSettings, setPendingSettings] = useState<
    Record<string, PendingSetting>
  >({})
  useEffect(
    () => () => {
      settingsEpoch.current += 1
    },
    []
  )

  useEffect(() => {
    if (deferred) return
    settingsEpoch.current += 1
    invalidateInventory()
    catalogAttempts.current.clear()
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      setSettings([])
      setSettingsTargetId("")
      setSettingsError("")
      setSettingsLoading(false)
      setSettingBusy("")
      setPendingSettings({})
    })
    return () => {
      cancelled = true
    }
  }, [deferred, sessionIdentity, invalidateInventory])

  const loadSettings = useCallback(
    async (targetId = onboarding.selected_target_id ?? "", retry = false) => {
      const epoch = ++settingsEpoch.current
      const key = sessionTargetId ? sessionIdentity : `setup:${targetId}`
      if (!retry && catalogAttempts.current.has(key)) return false
      catalogAttempts.current.add(key)
      const isCurrent = () => settingsEpoch.current === epoch
      if (!targetId) {
        if (isCurrent()) {
          setSettings([])
          setSettingsTargetId("")
        }
        return false
      }
      if (deferred && inventory?.target_id === targetId && inventory.settings) {
        const unsupported = unsupportedConfigSections(inventory.settings)
        if (!isCurrent()) return false
        setSettings(inventory.settings)
        setSettingsTargetId(targetId)
        const catalogError = unsupported.length
          ? "Desktop setup does not yet define a wizard scope for: " +
            unsupported.join(", ")
          : inventory.settings.length === 0
            ? "The selected runtime returned an empty canonical configuration catalog."
            : ""
        setSettingsError(catalogError)
        return catalogError === ""
      }
      const core = setupStep(inventory, "core.runtime")
      if (deferred || !core?.ready) {
        if (!isCurrent()) return false
        setSettings([])
        setSettingsTargetId("")
        if (deferred)
          setSettingsError(
            "Selected runtime does not expose its canonical configuration catalog. Update CodeMCP runtime and refresh targets."
          )
        return false
      }
      if (
        sessionTargetId !== undefined &&
        (sessionTargetId !== targetId ||
          !sessionRunId ||
          sessionGeneration === undefined)
      ) {
        if (isCurrent()) {
          setSettings([])
          setSettingsTargetId("")
          setSettingsError(
            "Select the active runtime before loading its configuration."
          )
        }
        return false
      }
      setSettingsLoading(true)
      setSettingsError("")
      try {
        const next = await client.settings()
        if (!isCurrent()) return false
        setSettings(next)
        setSettingsTargetId(targetId)
        if (next.length === 0) {
          setSettingsError(
            "The selected runtime returned an empty canonical configuration catalog."
          )
          return false
        }
        const unsupported = unsupportedConfigSections(next)
        if (unsupported.length) {
          setSettingsError(
            "Desktop setup does not yet define a wizard scope for: " +
              unsupported.join(", ")
          )
          return false
        }
        return true
      } catch (value) {
        if (!isCurrent()) return false
        setSettings([])
        setSettingsTargetId(targetId)
        setSettingsError(errorText(value))
        return false
      } finally {
        if (isCurrent()) setSettingsLoading(false)
      }
    },
    [
      client,
      deferred,
      inventory,
      onboarding.selected_target_id,
      sessionTargetId,
      sessionRunId,
      sessionGeneration,
      sessionIdentity,
    ]
  )

  useEffect(() => {
    const targetId = onboarding.selected_target_id
    const core = setupStep(inventory, "core.runtime")
    const needsCatalog =
      !deferred &&
      (onboarding.completed || isConfigReviewStep(onboarding.last_step))
    if (
      !targetId ||
      inventory?.target_id !== targetId ||
      (!deferred && !core?.ready) ||
      !needsCatalog ||
      settingsLoading ||
      Boolean(settingBusy) ||
      catalogAttempts.current.has(
        sessionTargetId ? sessionIdentity : `setup:${targetId}`
      ) ||
      settingsTargetId === targetId
    ) {
      return
    }
    queueMicrotask(() => {
      void loadSettings(targetId)
    })
  }, [
    inventory,
    deferred,
    loadSettings,
    onboarding.completed,
    onboarding.last_step,
    onboarding.selected_target_id,
    settingsLoading,
    settingBusy,
    settingsTargetId,
    sessionIdentity,
    sessionTargetId,
  ])

  const unsupportedSections = unsupportedConfigSections(settings)
  const configCatalogReady =
    Boolean(onboarding.selected_target_id) &&
    settings.length > 0 &&
    settingsTargetId === onboarding.selected_target_id &&
    !settingsLoading &&
    !settingsError &&
    unsupportedSections.length === 0

  const saveSetting = useCallback(
    async (
      item: SettingResult,
      value: string,
      action: "set" | "unset" | "rotate" | "verify" = "set"
    ) => {
      const targetId = onboarding.selected_target_id
      if (!targetId) return false
      if (deferred) {
        if (
          busy ||
          settingBusy ||
          !configCatalogReady ||
          !settings.some((candidate) => candidate.Spec.Key === item.Spec.Key)
        )
          return false
        setPendingSettings((previous) => ({
          ...previous,
          [item.Spec.Key]: { item, value, action },
        }))
        return true
      }
      if (
        busy ||
        settingBusy ||
        settingsLoading ||
        settingsError ||
        settingsTargetId !== targetId ||
        (sessionTargetId !== undefined &&
          (sessionTargetId !== targetId ||
            !sessionRunId ||
            sessionGeneration === undefined))
      )
        return false
      const epoch = ++settingsEpoch.current
      setSettingBusy(item.Spec.Key)
      setSettingsError("")
      try {
        await client.setSetting(item.Spec.Key, value, {
          action,
          expectedValue:
            action === "set" && !item.Spec.Secret ? item.Value : undefined,
          secretSource: item.Spec.Secret
            ? "desktop-protected-input"
            : undefined,
        })
        const next = await client.settings()
        if (epoch !== settingsEpoch.current) return false
        setSettings(next)
        setSettingsTargetId(targetId)
        const unsupported = unsupportedConfigSections(next)
        if (unsupported.length) {
          setSettingsError(
            "Desktop setup does not yet define a wizard scope for: " +
              unsupported.join(", ")
          )
          return false
        }
        return true
      } catch (value) {
        if (epoch === settingsEpoch.current) setSettingsError(errorText(value))
        return false
      } finally {
        if (epoch === settingsEpoch.current) setSettingBusy("")
      }
    },
    [
      busy,
      client,
      configCatalogReady,
      deferred,
      onboarding.selected_target_id,
      sessionTargetId,
      sessionRunId,
      sessionGeneration,
      settings,
      settingBusy,
      settingsError,
      settingsLoading,
      settingsTargetId,
    ]
  )

  const resetForTarget = useCallback(() => {
    settingsEpoch.current++
    catalogAttempts.current.clear()
    setSettings([])
    setSettingsTargetId("")
    setSettingsLoading(false)
    setSettingsError("")
    setPendingSettings({})
  }, [])

  return {
    settings,
    setSettings,
    settingsTargetId,
    setSettingsTargetId,
    settingsLoading,
    settingsError,
    settingBusy,
    pendingSettings,
    setPendingSettings,
    unsupportedSections,
    configCatalogReady,
    loadSettings,
    saveSetting,
    resetForTarget,
  }
}
