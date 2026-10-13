import type { Dispatch, SetStateAction } from "react"
import { useCallback, useState } from "react"

import type { RuntimeTargetView } from "@/native/runtime"

import type { DesktopSetupClient } from "../client"
import type {
  LauncherOnboardingState,
  SetupInventory,
  SetupProgress,
} from "../types"
import { errorText } from "./errors"

export function useSetupStepExecution({
  client,
  onboarding,
  inspect,
  setTargets,
  setBusy,
  setError,
}: {
  client: DesktopSetupClient
  onboarding: LauncherOnboardingState
  inspect: (targetId: string) => Promise<SetupInventory | null>
  setTargets: Dispatch<SetStateAction<RuntimeTargetView[]>>
  setBusy: Dispatch<SetStateAction<string>>
  setError: Dispatch<SetStateAction<string>>
}) {
  const [progress, setProgress] = useState<SetupProgress[]>([])
  const [queuedSteps, setQueuedSteps] = useState<string[]>([])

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
    [
      client,
      inspect,
      onboarding.selected_target_id,
      setBusy,
      setError,
      setTargets,
    ]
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
    [client, inspect, onboarding.selected_target_id, setBusy, setError]
  )

  const queueStep = useCallback((stepId: string, include: boolean) => {
    setQueuedSteps((previous) =>
      include
        ? Array.from(new Set([...previous, stepId]))
        : previous.filter((value) => value !== stepId)
    )
  }, [])

  return {
    progress,
    setProgress,
    queuedSteps,
    setQueuedSteps,
    executeStep,
    verifyStep,
    queueStep,
  }
}
