import { useCallback, useState } from "react"

import type { DesktopRuntimeBinding } from "@/runtime/runtime-client"

import type { DesktopSetupClient } from "./client"
import { useSetupApply } from "./controller/apply"
import { errorText } from "./controller/errors"
import { useSetupInventory } from "./controller/inventory"
import {
  useSetupNavigation,
  useSetupPersistence,
} from "./controller/persistence"
import { useSetupSettings } from "./controller/settings"
import { useSetupStepExecution } from "./controller/steps"

type SetupSessionOptions = {
  session?: DesktopRuntimeBinding
  selectActiveTarget?: (targetId: string) => Promise<boolean>
}

function sessionKey(
  session: DesktopRuntimeBinding | undefined,
  targetId: string
) {
  return session
    ? `${session.targetId}:${session.generation ?? ""}:${session.runId ?? ""}`
    : `setup:${targetId}`
}

export function useDesktopSetupController(
  client: DesktopSetupClient,
  deferred = false,
  { session, selectActiveTarget }: SetupSessionOptions = {}
) {
  const sessionTargetId = session?.targetId
  const sessionGeneration = session?.generation
  const sessionRunId = session?.runId
  const sessionIdentity = sessionKey(session, sessionTargetId ?? "")
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const { onboarding, setOnboarding, persist } = useSetupPersistence(client)
  const inventoryFlow = useSetupInventory({
    client,
    deferred,
    sessionTargetId,
    onboarding,
    setOnboarding,
    setError,
    setLoading,
  })
  const {
    invalidateInventory,
    invalidateTargetSnapshots,
    targets,
    setTargets,
    discoveryIssues,
    inventory,
    inspect,
    refresh,
  } = inventoryFlow
  const settingsFlow = useSetupSettings({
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
  })
  const {
    settings,
    settingsLoading,
    settingsError,
    settingBusy,
    pendingSettings,
    unsupportedSections,
    configCatalogReady,
    loadSettings,
    saveSetting,
    resetForTarget,
  } = settingsFlow

  const stepsFlow = useSetupStepExecution({
    client,
    onboarding,
    inspect,
    setTargets,
    setBusy,
    setError,
  })
  const {
    progress,
    setProgress,
    queuedSteps,
    setQueuedSteps,
    executeStep,
    verifyStep,
    queueStep,
  } = stepsFlow
  const { moveTo, navigateTo, skip } = useSetupNavigation({
    onboarding,
    persist,
    setOnboarding,
    targets,
    setError,
  })

  const selectTarget = useCallback(
    async (targetId: string) => {
      if (busy || !targetId || targetId === onboarding.selected_target_id)
        return
      if (!deferred && selectActiveTarget) {
        setBusy("target")
        setError("")
        try {
          if (!(await selectActiveTarget(targetId))) {
            setError("Unable to activate the selected runtime target.")
          }
        } catch (value) {
          setError(errorText(value))
        } finally {
          setBusy("")
        }
        return
      }
      resetForTarget()
      invalidateTargetSnapshots()
      setBusy("target")
      setError("")
      setProgress([])
      setQueuedSteps([])
      try {
        const next = { ...onboarding, selected_target_id: targetId }
        if (onboarding.completed) setOnboarding(next)
        else await persist(next)
        await inspect(targetId)
      } catch (value) {
        setError(errorText(value))
      } finally {
        setBusy("")
      }
    },
    [
      busy,
      deferred,
      inspect,
      onboarding,
      persist,
      selectActiveTarget,
      resetForTarget,
      invalidateTargetSnapshots,
      setProgress,
      setQueuedSteps,
      setOnboarding,
    ]
  )

  const complete = useSetupApply({
    client,
    deferred,
    onboarding,
    persist,
    inventoryFlow,
    settingsFlow,
    stepsFlow,
    setBusy,
    setError,
    selectActiveTarget,
  })

  return {
    onboarding,
    targets,
    discoveryIssues,
    inventory,
    progress,
    settings,
    settingsLoading,
    settingsError,
    settingBusy,
    pendingSettings,
    queuedSteps,
    unsupportedSections,
    configCatalogReady,
    loading,
    busy,
    error,
    setError,
    refresh,
    selectTarget,
    executeStep,
    verifyStep,
    loadSettings,
    saveSetting,
    queueStep,
    moveTo,
    navigateTo,
    skip,
    complete,
  }
}
