import type { Dispatch, SetStateAction } from "react"
import { useCallback } from "react"

import type { DesktopSetupClient } from "../client"
import {
  canReviewRuntimeSetup,
  requiredConfigReviewSteps,
  requiredSetupReady,
  unsupportedConfigSections,
} from "../model"
import type { LauncherOnboardingState } from "../types"
import { errorText } from "./errors"
import type { useSetupInventory } from "./inventory"
import type { useSetupSettings } from "./settings"
import type { useSetupStepExecution } from "./steps"

// All Go setup side effects remain behind the one explicit Apply action.
// The existing session-bound client is reused; no new retry or recovery client.
export function useSetupApply({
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
}: {
  client: DesktopSetupClient
  deferred: boolean
  onboarding: LauncherOnboardingState
  persist: (state: LauncherOnboardingState) => Promise<LauncherOnboardingState>
  inventoryFlow: ReturnType<typeof useSetupInventory>
  settingsFlow: ReturnType<typeof useSetupSettings>
  stepsFlow: ReturnType<typeof useSetupStepExecution>
  setBusy: Dispatch<SetStateAction<string>>
  setError: Dispatch<SetStateAction<string>>
  selectActiveTarget?: (targetId: string) => Promise<boolean>
}) {
  const { inventory, setInventory, targets } = inventoryFlow
  const {
    settings,
    setSettings,
    settingsTargetId,
    setSettingsTargetId,
    pendingSettings,
    setPendingSettings,
    configCatalogReady,
    loadSettings,
  } = settingsFlow
  const { queuedSteps, setQueuedSteps, setProgress } = stepsFlow

  const complete = useCallback(async () => {
    const targetId = onboarding.selected_target_id
    if (!targetId || !inventory) return false
    if (
      !canReviewRuntimeSetup(
        targets.find((target) => target.target_id === targetId)
      )
    ) {
      setError(
        "Selected runtime is not available for setup. Refresh targets before applying."
      )
      return false
    }
    setBusy("finish")
    setError("")
    try {
      let attached = targets.some(
        (target) => target.target_id === targetId && target.active
      )
      const unreviewed = requiredConfigReviewSteps.filter(
        (step) => !onboarding.completed_ui_steps.includes(step)
      )
      if (unreviewed.length) {
        setError(
          "Review every canonical config scope before applying: " +
            unreviewed.join(", ")
        )
        return false
      }
      if (deferred) {
        if (!configCatalogReady) {
          setError("Canonical configuration catalog is not available.")
          return false
        }
        // All side effects belong to this one explicit apply action.
        for (const step of inventory.steps.filter(
          (item) => item.importance === "required" && !item.ready
        )) {
          const result = await client.execute(targetId, step.id)
          setProgress(result.execution.progress ?? [])
          if (!result.execution.succeeded) {
            setError(
              result.execution.step.diagnostics[0]?.message ||
                step.title + " could not be applied"
            )
            setInventory(await client.inspect(targetId))
            return false
          }
        }
        setInventory(await client.inspect(targetId))
        let settingsClient = client
        if (Object.keys(pendingSettings).length > 0) {
          // Setup inspection can run before the Go runtime is attached. Only
          // the native activation result (or a verified live inventory) can
          // authorize subsequent canonical configuration writes.
          const session = attached
            ? await client.targets()
            : await client.activateTarget(targetId)
          const activeId =
            "target" in session
              ? session.target.target_id
              : session.active_target_id
          if (client.withRuntimeSession) {
            if (
              activeId !== targetId ||
              session.connection.target_id !== targetId ||
              (session.connection.phase !== "connected" &&
                session.connection.phase !== "degraded") ||
              !session.connection.run_id
            ) {
              throw new Error(
                "Selected runtime session is not ready for configuration"
              )
            }
            settingsClient = client.withRuntimeSession({
              targetId,
              generation: session.switch_generation,
              runId: session.connection.run_id,
            })
          }
          attached = true
        }
        for (const pending of Object.values(pendingSettings)) {
          await settingsClient.setSetting(
            pending.item.Spec.Key,
            pending.value,
            {
              action: pending.action,
              expectedValue:
                pending.action === "set" && !pending.item.Spec.Secret
                  ? pending.item.Value
                  : undefined,
              secretSource: pending.item.Spec.Secret
                ? "desktop-protected-input"
                : undefined,
            }
          )
          setPendingSettings((previous) => {
            const next = { ...previous }
            delete next[pending.item.Spec.Key]
            return next
          })
        }
        for (const stepId of queuedSteps.filter(
          (id) => !onboarding.skipped_optional_ids.includes(id)
        )) {
          const result = await client.execute(targetId, stepId)
          if (!result.execution.succeeded) {
            setError(
              result.execution.step.diagnostics[0]?.message ||
                stepId + " could not be applied"
            )
            return false
          }
          setQueuedSteps((previous) => previous.filter((id) => id !== stepId))
        }
      }
      const required = inventory.steps.filter(
        (step) => step.importance === "required"
      )
      for (const step of required) {
        const verification = await client.verify(targetId, step.id)
        if (!verification.verification.verified) {
          const latest = await client.inspect(targetId)
          setInventory(latest)
          setError(step.title + " is not ready yet")
          return false
        }
      }
      const latest = await client.inspect(targetId)
      setInventory(latest)
      if (!requiredSetupReady(latest)) {
        setError("Required setup is not healthy yet")
        return false
      }
      let latestSettings = settings
      if (!deferred && settingsTargetId !== targetId) {
        if (!(await loadSettings(targetId))) return false
        latestSettings = await client.settings()
        setSettings(latestSettings)
        setSettingsTargetId(targetId)
      }
      const unsupported = unsupportedConfigSections(latestSettings)
      if (unsupported.length) {
        setError(
          "Desktop setup update required for config scopes: " +
            unsupported.join(", ")
        )
        return false
      }
      if (!attached) {
        if (!deferred) {
          if (!selectActiveTarget || !(await selectActiveTarget(targetId))) {
            throw new Error("Selected runtime is not active")
          }
        } else {
          await client.activateTarget(targetId)
        }
      }
      const completedUiSteps = Array.from(
        new Set([...onboarding.completed_ui_steps, "finish" as const])
      )
      await persist({
        ...onboarding,
        completed_ui_steps: completedUiSteps,
        last_step: "finish",
        completed: true,
        completion_version: 1,
      })
      setPendingSettings({})
      setQueuedSteps([])
      return true
    } catch (value) {
      setError(errorText(value))
      return false
    } finally {
      setBusy("")
    }
  }, [
    client,
    configCatalogReady,
    deferred,
    inventory,
    loadSettings,
    onboarding,
    pendingSettings,
    persist,
    settings,
    settingsTargetId,
    targets,
    queuedSteps,
    selectActiveTarget,
    setBusy,
    setError,
    setInventory,
    setPendingSettings,
    setProgress,
    setQueuedSteps,
    setSettings,
    setSettingsTargetId,
  ])

  return complete
}
