import { useCallback, useEffect, useState } from "react"

import type { RuntimeTargetView } from "../native"
import type { DesktopSetupClient } from "./client"
import {
  chooseInitialTarget,
  defaultOnboardingState,
  requiredSetupReady,
} from "./model"
import type {
  LauncherOnboardingState,
  OnboardingStepId,
  SetupInventory,
  SetupProgress,
} from "./types"

export function useDesktopSetupController(client: DesktopSetupClient) {
  const [onboarding, setOnboarding] = useState<LauncherOnboardingState>(
    defaultOnboardingState
  )
  const [targets, setTargets] = useState<RuntimeTargetView[]>([])
  const [inventory, setInventory] = useState<SetupInventory | null>(null)
  const [progress, setProgress] = useState<SetupProgress[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")

  const persist = useCallback(
    async (next: LauncherOnboardingState) => {
      const saved = await client.saveOnboarding(next)
      setOnboarding(saved)
      return saved
    },
    [client]
  )

  const inspect = useCallback(
    async (targetId: string) => {
      if (!targetId) {
        setInventory(null)
        return null
      }
      const next = await client.inspect(targetId)
      setInventory(next)
      return next
    },
    [client]
  )

  const refresh = useCallback(async () => {
    const snapshot = await client.targets()
    setTargets(snapshot.targets)
    const targetId = onboarding.selected_target_id
    if (
      targetId &&
      snapshot.targets.some((target) => target.target_id === targetId)
    )
      await inspect(targetId)
    return snapshot
  }, [client, inspect, onboarding.selected_target_id])

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const [saved, snapshot] = await Promise.all([
          client.readOnboarding(),
          client.targets(),
        ])
        if (!active) return
        setTargets(snapshot.targets)
        const targetId = chooseInitialTarget(
          saved,
          snapshot.targets,
          snapshot.active_target_id
        )
        let nextState = saved
        if (targetId !== saved.selected_target_id) {
          nextState = await client.saveOnboarding({
            ...saved,
            selected_target_id: targetId || undefined,
          })
        }
        if (!active) return
        setOnboarding(nextState)
        if (targetId) {
          const nextInventory = await client.inspect(targetId)
          if (active) setInventory(nextInventory)
        }
      } catch (value) {
        if (active) setError(errorText(value))
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => {
      active = false
    }
  }, [client])

  const selectTarget = useCallback(
    async (targetId: string) => {
      setBusy("target")
      setError("")
      setProgress([])
      try {
        await persist({
          ...onboarding,
          selected_target_id: targetId,
          completed: false,
          completion_version: 0,
        })
        await inspect(targetId)
      } catch (value) {
        setError(errorText(value))
      } finally {
        setBusy("")
      }
    },
    [inspect, onboarding, persist]
  )

  const executeStep = useCallback(
    async (stepId: string) => {
      const targetId = onboarding.selected_target_id
      if (!targetId) return false
      setBusy(stepId)
      setError("")
      setProgress([])
      try {
        const result = await client.execute(targetId, stepId)
        setProgress(result.execution.progress ?? [])
        await inspect(targetId)
        const snapshot = await client.targets()
        setTargets(snapshot.targets)
        if (!result.execution.succeeded) {
          setError(
            result.execution.step.diagnostics[0]?.message ||
              result.execution.step.title + " did not complete"
          )
        }
        return result.execution.succeeded
      } catch (value) {
        setError(errorText(value))
        return false
      } finally {
        setBusy("")
      }
    },
    [client, inspect, onboarding.selected_target_id]
  )

  const verifyStep = useCallback(
    async (stepId: string) => {
      const targetId = onboarding.selected_target_id
      if (!targetId) return false
      setBusy("verify:" + stepId)
      setError("")
      try {
        const result = await client.verify(targetId, stepId)
        await inspect(targetId)
        return result.verification.verified
      } catch (value) {
        setError(errorText(value))
        return false
      } finally {
        setBusy("")
      }
    },
    [client, inspect, onboarding.selected_target_id]
  )

  const moveTo = useCallback(
    async (current: OnboardingStepId, next: OnboardingStepId) => {
      const completed = onboarding.completed_ui_steps.includes(current)
        ? onboarding.completed_ui_steps
        : [...onboarding.completed_ui_steps, current]
      try {
        await persist({
          ...onboarding,
          completed_ui_steps: completed,
          last_step: next,
        })
      } catch (value) {
        setError(errorText(value))
      }
    },
    [onboarding, persist]
  )

  const navigateTo = useCallback(
    async (next: OnboardingStepId) => {
      try {
        await persist({
          ...onboarding,
          last_step: next,
        })
      } catch (value) {
        setError(errorText(value))
      }
    },
    [onboarding, persist]
  )

  const skip = useCallback(
    async (id: string, current?: OnboardingStepId, next?: OnboardingStepId) => {
      const skipped = onboarding.skipped_optional_ids.includes(id)
        ? onboarding.skipped_optional_ids
        : [...onboarding.skipped_optional_ids, id]
      const completed =
        current && !onboarding.completed_ui_steps.includes(current)
          ? [...onboarding.completed_ui_steps, current]
          : onboarding.completed_ui_steps
      try {
        await persist({
          ...onboarding,
          skipped_optional_ids: skipped,
          completed_ui_steps: completed,
          last_step: next ?? onboarding.last_step,
        })
      } catch (value) {
        setError(errorText(value))
      }
    },
    [onboarding, persist]
  )

  const complete = useCallback(async () => {
    const targetId = onboarding.selected_target_id
    if (!targetId || !inventory) return false
    setBusy("finish")
    setError("")
    try {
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
      await client.activateTarget(targetId)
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
      return true
    } catch (value) {
      setError(errorText(value))
      return false
    } finally {
      setBusy("")
    }
  }, [client, inventory, onboarding, persist])

  return {
    onboarding,
    targets,
    inventory,
    progress,
    loading,
    busy,
    error,
    setError,
    refresh,
    selectTarget,
    executeStep,
    verifyStep,
    moveTo,
    navigateTo,
    skip,
    complete,
  }
}

function errorText(value: unknown) {
  return value instanceof Error ? value.message : String(value)
}
