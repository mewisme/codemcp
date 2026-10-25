import type { Dispatch, SetStateAction } from "react"
import { useCallback, useState } from "react"

import type { RuntimeTargetView } from "@/native/runtime"

import type { DesktopSetupClient } from "../client"
import { canReviewRuntimeSetup } from "../model"
import { defaultOnboardingState } from "../model"
import type { OnboardingStepId } from "../types"
import type { LauncherOnboardingState } from "../types"
import { errorText } from "./errors"

export function useSetupPersistence(client: DesktopSetupClient) {
  const [onboarding, setOnboarding] = useState<LauncherOnboardingState>(
    defaultOnboardingState
  )
  const persist = useCallback(
    async (next: LauncherOnboardingState) => {
      const saved = await client.saveOnboarding(next)
      setOnboarding(saved)
      return saved
    },
    [client]
  )

  return { onboarding, setOnboarding, persist }
}

export function useSetupNavigation({
  onboarding,
  persist,
  setOnboarding,
  targets,
  setError,
}: {
  onboarding: LauncherOnboardingState
  persist: (next: LauncherOnboardingState) => Promise<LauncherOnboardingState>
  setOnboarding: (next: LauncherOnboardingState) => void
  targets: RuntimeTargetView[]
  setError: Dispatch<SetStateAction<string>>
}) {
  const moveTo = useCallback(
    async (current: OnboardingStepId, next: OnboardingStepId) => {
      if (
        next !== "welcome" &&
        !canReviewRuntimeSetup(
          targets.find(
            (target) => target.target_id === onboarding.selected_target_id
          )
        )
      ) {
        setError(
          "Selected runtime is not available for setup. Check its diagnostics and refresh targets."
        )
        return
      }
      const completed = onboarding.completed_ui_steps.includes(current)
        ? onboarding.completed_ui_steps
        : [...onboarding.completed_ui_steps, current]
      try {
        const nextState = {
          ...onboarding,
          completed_ui_steps: completed,
          last_step: next,
        }
        if (onboarding.completed) setOnboarding(nextState)
        else await persist(nextState)
      } catch (value) {
        setError(errorText(value))
      }
    },
    [onboarding, persist, setOnboarding, targets, setError]
  )

  const navigateTo = useCallback(
    async (next: OnboardingStepId) => {
      if (
        next !== "welcome" &&
        !canReviewRuntimeSetup(
          targets.find(
            (target) => target.target_id === onboarding.selected_target_id
          )
        )
      ) {
        setError(
          "Selected runtime is not available for setup. Return to Welcome and refresh targets."
        )
        return
      }
      try {
        const nextState = {
          ...onboarding,
          last_step: next,
        }
        if (onboarding.completed) setOnboarding(nextState)
        else await persist(nextState)
      } catch (value) {
        setError(errorText(value))
      }
    },
    [onboarding, persist, setOnboarding, targets, setError]
  )

  const skip = useCallback(
    async (id: string, current?: OnboardingStepId, next?: OnboardingStepId) => {
      if (
        next &&
        !canReviewRuntimeSetup(
          targets.find(
            (target) => target.target_id === onboarding.selected_target_id
          )
        )
      ) {
        setError(
          "Selected runtime is not available for setup. Refresh targets before continuing."
        )
        return
      }
      const skipped = onboarding.skipped_optional_ids.includes(id)
        ? onboarding.skipped_optional_ids
        : [...onboarding.skipped_optional_ids, id]
      const completed =
        current && !onboarding.completed_ui_steps.includes(current)
          ? [...onboarding.completed_ui_steps, current]
          : onboarding.completed_ui_steps
      try {
        const nextState = {
          ...onboarding,
          skipped_optional_ids: skipped,
          completed_ui_steps: completed,
          last_step: next ?? onboarding.last_step,
        }
        if (onboarding.completed) setOnboarding(nextState)
        else await persist(nextState)
      } catch (value) {
        setError(errorText(value))
      }
    },
    [onboarding, persist, setOnboarding, targets, setError]
  )

  return { moveTo, navigateTo, skip }
}
