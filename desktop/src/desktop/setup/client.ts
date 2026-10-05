import { invoke } from "@tauri-apps/api/core"

import {
  readRuntimeTargets,
  switchRuntimeTarget,
  type RuntimeSwitchResult,
  type RuntimeTargetsSnapshot,
} from "../native"
import type {
  LauncherOnboardingState,
  SetupExecutionResponse,
  SetupInventory,
  SetupVerificationResponse,
} from "./types"

export interface DesktopSetupClient {
  targets(): Promise<RuntimeTargetsSnapshot>
  inspect(targetId: string): Promise<SetupInventory>
  execute(targetId: string, stepId: string): Promise<SetupExecutionResponse>
  verify(targetId: string, stepId: string): Promise<SetupVerificationResponse>
  readOnboarding(): Promise<LauncherOnboardingState>
  saveOnboarding(
    state: LauncherOnboardingState
  ): Promise<LauncherOnboardingState>
  activateTarget(targetId: string): Promise<RuntimeSwitchResult>
}

export const desktopSetupClient: DesktopSetupClient = {
  targets: readRuntimeTargets,
  inspect: (targetId) =>
    invoke<SetupInventory>("desktop_setup_inspect", { target_id: targetId }),
  execute: (targetId, stepId) =>
    invoke<SetupExecutionResponse>("desktop_setup_execute", {
      target_id: targetId,
      step_id: stepId,
    }),
  verify: (targetId, stepId) =>
    invoke<SetupVerificationResponse>("desktop_setup_verify", {
      target_id: targetId,
      step_id: stepId,
    }),
  readOnboarding: () =>
    invoke<LauncherOnboardingState>("desktop_onboarding_state"),
  saveOnboarding: (onboarding) =>
    invoke<LauncherOnboardingState>("desktop_onboarding_save", { onboarding }),
  activateTarget: switchRuntimeTarget,
}
