import { invoke } from "@tauri-apps/api/core"

export interface DesktopDevProfile {
  enabled: boolean
  mode: "auto" | "manual"
  target?: "native_windows" | "wsl"
  distribution?: string
  source_dir?: string
  verified: boolean
  reason?: string
}

export function readDesktopDevProfile() {
  return invoke<DesktopDevProfile>("desktop_dev_profile_read")
}

export function updateDesktopDevProfile(
  profile: Pick<
    DesktopDevProfile,
    "enabled" | "mode" | "distribution" | "source_dir"
  >
) {
  return invoke<DesktopDevProfile>("desktop_dev_profile_update", {
    enabled: profile.enabled,
    mode: profile.mode,
    distribution: profile.distribution,
    source_dir: profile.source_dir,
  })
}

/** Native launcher-owned lifecycle. No Go runtime connection is required. */
export type DesktopDevRestartPhase =
  | "idle"
  | "validating"
  | "building_frontend"
  | "building_runtime"
  | "restarting"
  | "waiting_ready"
  | "completed"
  | "failed"

export interface DesktopDevRestartStatus {
  phase: DesktopDevRestartPhase
  target_id?: string
  started_at?: string
  finished_at?: string
  message?: string
  error?: string
  logs?: string[]
}

export const devRestartActive = (phase: DesktopDevRestartPhase) =>
  phase !== "idle" && phase !== "completed" && phase !== "failed"

export function readDesktopDevRestartStatus() {
  return invoke<DesktopDevRestartStatus>("desktop_runtime_dev_restart_status")
}

export function startDesktopDevRestart(expectedTargetId: string) {
  return invoke<DesktopDevRestartStatus>("desktop_runtime_dev_restart", {
    expected_target_id: expectedTargetId,
  })
}

export function desktopDevRestartAvailable(expectedTargetId: string) {
  return invoke<boolean>("desktop_runtime_dev_restart_available", {
    expected_target_id: expectedTargetId,
  })
}
