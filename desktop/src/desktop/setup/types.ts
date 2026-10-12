import type { RuntimeTargetKind } from "@/desktop/native/runtime"
import type { SettingResult } from "@/lib/api-types"

export type SetupImportance = "required" | "recommended" | "optional"
export type SetupState =
  "ready" | "unconfigured" | "needs_action" | "unavailable" | "failed"
export type SetupAction = "execute" | "verify"

export type SetupDiagnostic = {
  code: string
  message: string
  retryable: boolean
}

export type SetupComponent = {
  id: string
  state: SetupState
  configured: boolean
  ready: boolean
  existing: boolean
  detail?: string
}

export type SetupStep = {
  id: string
  title: string
  importance: SetupImportance
  state: SetupState
  configured: boolean
  ready: boolean
  existing: boolean
  prerequisites: string[]
  actions: SetupAction[]
  retryable: boolean
  idempotent: boolean
  requires_user_interaction: boolean
  components: SetupComponent[]
  diagnostics: SetupDiagnostic[]
}

export type SetupProgress = {
  sequence: number
  step_id: string
  phase: string
  state: string
  message?: string
  terminal?: boolean
}

export type SetupInventory = {
  target_id: string
  target_kind: RuntimeTargetKind
  platform: string
  arch: string
  distribution?: string
  config_root_id: string
  steps: SetupStep[]
  settings?: SettingResult[]
}

export type SetupExecutionResponse = {
  target_id: string
  execution: {
    step: SetupStep
    progress: SetupProgress[]
    succeeded: boolean
  }
}

export type SetupVerificationResponse = {
  target_id: string
  verification: {
    step: SetupStep
    verified: boolean
  }
}

export const onboardingStepIds = [
  "welcome",
  "system",
  "runtime",
  "access",
  "shell",
  "chatgpt",
  "clients",
  "integrations",
  "tunnel",
  "preferences",
  "finish",
] as const

export type OnboardingStepId = (typeof onboardingStepIds)[number]

export type WizardConfigSection =
  "runtime" | "access" | "shell" | "integrations" | "tunnel"

export type LauncherOnboardingState = {
  schema_version: number
  completed_ui_steps: OnboardingStepId[]
  skipped_optional_ids: string[]
  selected_target_id?: string
  last_step: OnboardingStepId
  completed: boolean
  completion_version: number
}
