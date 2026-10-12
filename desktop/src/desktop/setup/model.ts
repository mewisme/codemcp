import type { RuntimeTargetView } from "@/desktop/native/runtime"
import type { SettingResult } from "@/lib/api-types"
import type {
  LauncherOnboardingState,
  OnboardingStepId,
  SetupInventory,
  SetupStep,
  WizardConfigSection,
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
    description: "Provision CodeMCP and review runtime configuration.",
  },
  {
    id: "access",
    title: "Access",
    description: "Review authentication, authorization, and approval settings.",
  },
  {
    id: "shell",
    title: "Shell",
    description: "Review local shell and execution settings.",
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
    description: "Review integration settings and optional integration setup.",
  },
  {
    id: "tunnel",
    title: "Tunnel",
    description: "Review secure tunnel and managed tunnel settings.",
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

export const wizardConfigScopes = {
  runtime: "runtime",
  access: "access",
  shell: "shell",
  integrations: "integrations",
  tunnel: "tunnel",
} as const satisfies Record<WizardConfigSection, OnboardingStepId>

export function isConfigReviewStep(
  step: OnboardingStepId
): step is WizardConfigSection {
  return Object.hasOwn(wizardConfigScopes, step)
}

export function settingsForStep(
  settings: SettingResult[],
  step: OnboardingStepId
) {
  if (!isConfigReviewStep(step)) return []
  return settings.filter((item) => item.Spec.Section === step)
}

// Canonical key namespaces determine subpages without a hard-coded key list.
export function configGroup(key: string) {
  const segments = key.split(".")
  return segments.length > 1 ? segments.slice(0, 2).join(".") : segments[0]
}

export function unsupportedConfigSections(settings: SettingResult[]) {
  return Array.from(
    new Set(
      settings
        .map((item) => item.Spec.Section?.trim() || "(missing)")
        .filter((section) => !Object.hasOwn(wizardConfigScopes, section))
    )
  ).sort()
}

export const requiredConfigReviewSteps = Object.values(wizardConfigScopes)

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

// Setup is staged until Apply: a missing or stopped runtime may be
// provisioned later, but an unavailable/incompatible or changing target
// cannot be trusted as an installation destination.
export function canReviewRuntimeSetup(target?: RuntimeTargetView) {
  if (!target || target.ownership_conflict) return false
  return (
    target.state === "missing" ||
    target.state === "stopped" ||
    target.state === "ready"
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
