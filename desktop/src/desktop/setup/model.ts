import type { RuntimeTargetView } from "../native"
import type {
  LauncherOnboardingState,
  OnboardingStepId,
  SetupInventory,
  SetupStep,
} from "./types"

export const onboardingSteps: Array<{
  id: OnboardingStepId
  title: string
  description: string
}> = [
  {
    id: "welcome",
    title: "Welcome",
    description: "Choose where CodeMCP should run.",
  },
  {
    id: "system",
    title: "System",
    description: "Review platform and installation readiness.",
  },
  {
    id: "runtime",
    title: "Runtime",
    description: "Provision the required CodeMCP runtime.",
  },
  {
    id: "chatgpt",
    title: "ChatGPT",
    description: "Review the OpenAI workspace setup path.",
  },
  {
    id: "clients",
    title: "Clients",
    description: "Review client connection options.",
  },
  {
    id: "integrations",
    title: "Integrations",
    description: "Configure recommended and optional integrations.",
  },
  {
    id: "preferences",
    title: "Preferences",
    description: "Choose local Desktop preferences.",
  },
  {
    id: "finish",
    title: "Finish",
    description: "Verify required health before entering Desktop.",
  },
]

export function defaultOnboardingState(): LauncherOnboardingState {
  return {
    schema_version: 1,
    completed_ui_steps: [],
    skipped_optional_ids: [],
    last_step: "welcome",
    completed: false,
    completion_version: 0,
  }
}

export function setupStep(
  inventory: SetupInventory | null,
  id: string
): SetupStep | undefined {
  return inventory?.steps.find((step) => step.id === id)
}

export function requiredSetupReady(inventory: SetupInventory | null) {
  if (!inventory) return false
  const required = inventory.steps.filter(
    (step) => step.importance === "required"
  )
  return required.length > 0 && required.every((step) => step.ready)
}

export function requiredSetupProgress(inventory: SetupInventory | null) {
  if (!inventory) return 0
  const required = inventory.steps.filter(
    (step) => step.importance === "required"
  )
  if (required.length === 0) return 0
  return Math.round(
    (required.filter((step) => step.ready).length / required.length) * 100
  )
}

export function chooseInitialTarget(
  state: LauncherOnboardingState,
  targets: RuntimeTargetView[],
  activeTargetId?: string
) {
  const persisted = state.selected_target_id
  if (persisted && targets.some((target) => target.target_id === persisted))
    return persisted
  if (
    activeTargetId &&
    targets.some((target) => target.target_id === activeTargetId)
  )
    return activeTargetId
  return (
    targets.find((target) => target.selected)?.target_id ??
    targets[0]?.target_id ??
    ""
  )
}

export function stepIndex(step: OnboardingStepId) {
  return onboardingSteps.findIndex((item) => item.id === step)
}

export function isPresentationSkipped(
  state: LauncherOnboardingState,
  id: string
) {
  return state.skipped_optional_ids.includes(id)
}
