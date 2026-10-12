import { invoke } from "@tauri-apps/api/core"

export function launcherStartupEnabled() {
  return invoke<boolean>("desktop_startup_enabled")
}

export function setLauncherStartup(enabled: boolean) {
  return invoke<boolean>("desktop_set_startup", { enabled })
}

export function hideDesktop() {
  return invoke<void>("desktop_hide")
}

export function desktopTrayAvailable() {
  return invoke<boolean>("desktop_tray_available")
}

export function quitDesktop() {
  return invoke<void>("desktop_quit")
}
