import { invoke } from "@tauri-apps/api/core"

import type { SettingResult } from "@/lib/api-types"
import {
  readRuntimeTargets,
  type RuntimeSwitchResult,
  type RuntimeTargetsSnapshot,
  switchRuntimeTarget,
} from "@/native/runtime"
import {
  type DesktopRuntimeBinding,
  type DesktopRuntimeClient,
  desktopRuntimeClient,
} from "@/runtime/runtime-client"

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
  settings(): Promise<SettingResult[]>
  setSetting(
    key: string,
    value: string,
    options?: {
      action?: "set" | "unset" | "rotate" | "verify"
      expectedValue?: string
      secretSource?: string
    }
  ): Promise<SettingResult>
  /** Return a new Setup facade using the exact captured native runtime session. */
  withRuntimeSession?(binding: DesktopRuntimeBinding): DesktopSetupClient
}

export function createDesktopSetupClient(
  runtimeClient: DesktopRuntimeClient = desktopRuntimeClient
): DesktopSetupClient {
  return {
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
      invoke<LauncherOnboardingState>("desktop_onboarding_save", {
        onboarding,
      }),
    activateTarget: switchRuntimeTarget,
    settings: () => runtimeClient.settings({ includeCatalog: true }),
    setSetting: (key, value, options) =>
      runtimeClient.setSetting(key, value, {
        ...options,
        secretSource: options?.secretSource ?? "desktop-protected-input",
      }),
    withRuntimeSession: (binding) =>
      createDesktopSetupClient(runtimeClient.withBinding(binding)),
  }
}

export const desktopSetupClient = createDesktopSetupClient()
