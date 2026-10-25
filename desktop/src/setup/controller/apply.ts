import type { Dispatch, SetStateAction } from "react"
import { useCallback } from "react"

import type { DesktopSetupClient } from "../client"
import { canReviewRuntimeSetup, requiredSetupReady } from "../model"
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
    if (!targetId || !inventory || inventory.target_id !== targetId)
      return false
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
      if (deferred) {
        if (
          Object.keys(pendingSettings).length &&
          (!configCatalogReady || settingsTargetId !== targetId)
        ) {
          setError(
            "Reload advanced configuration for this target before applying staged changes."
          )
          return false
        }
        // All side effects belong to this one explicit apply action.
        for (const step of inventory.steps.filter(
          (item) => item.importance === "required" && !item.ready
        )) {
          const result = await client.execute(targetId, step.id)
          if (
            result.target_id !== targetId ||
            result.execution.step.id !== step.id
          )
            throw new Error(
              "Required setup response does not match the selected target and step"
            )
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
        const refreshed = await client.inspect(targetId)
        if (refreshed.target_id !== targetId)
          throw new Error("Setup inventory changed runtime target")
        setInventory(refreshed)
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
          if (
            !client.withRuntimeSession ||
            activeId !== targetId ||
            session.connection.target_id !== targetId ||
            (session.connection.phase !== "connected" &&
              session.connection.phase !== "degraded") ||
            !session.connection.run_id
          )
            throw new Error(
              "Selected runtime session is not ready for protected configuration"
            )
          settingsClient = client.withRuntimeSession({
            targetId,
            generation: session.switch_generation,
            runId: session.connection.run_id,
          })
          attached = true
        }
        for (const pending of Object.values(pendingSettings)) {
          if (!settings.some((item) => item.Spec.Key === pending.item.Spec.Key))
            throw new Error(
              "Staged setting is absent from the selected runtime catalog"
            )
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
          if (
            !inventory.steps.some(
              (step) => step.id === stepId && step.importance !== "required"
            )
          )
            throw new Error(
              "Optional setup action is not present in the inspected target"
            )
          const result = await client.execute(targetId, stepId)
          if (
            result.target_id !== targetId ||
            result.execution.step.id !== stepId
          )
            throw new Error(
              "Optional setup response does not match the selected target and step"
            )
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
      const verifiedInventory = await client.inspect(targetId)
      if (verifiedInventory.target_id !== targetId)
        throw new Error("Verification inventory changed runtime target")
      const required = verifiedInventory.steps.filter(
        (step) => step.importance === "required"
      )
      if (!required.length)
        throw new Error("Required Go setup inventory is unavailable")
      for (const step of required) {
        const verification = await client.verify(targetId, step.id)
        if (
          verification.target_id !== targetId ||
          verification.verification.step.id !== step.id
        )
          throw new Error(
            "Go verification response does not match the selected target and step"
          )
        if (!verification.verification.verified) {
          const latest = await client.inspect(targetId)
          setInventory(latest)
          setError(step.title + " is not ready yet")
          return false
        }
      }
      const latest = await client.inspect(targetId)
      if (latest.target_id !== targetId)
        throw new Error("Final Go inventory changed runtime target")
      setInventory(latest)
      if (!requiredSetupReady(latest)) {
        setError("Required setup is not healthy yet")
        return false
      }
      if (!deferred && settingsTargetId !== targetId) {
        if (!(await loadSettings(targetId))) return false
        setSettings(await client.settings())
        setSettingsTargetId(targetId)
      }
      if (!attached) {
        if (!deferred) {
          if (!selectActiveTarget || !(await selectActiveTarget(targetId))) {
            throw new Error("Selected runtime is not active")
          }
        } else {
          const activation = await client.activateTarget(targetId)
          if (
            activation.target.target_id !== targetId ||
            activation.connection.target_id !== targetId
          )
            throw new Error("Runtime activation switched to a different target")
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
