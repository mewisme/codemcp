import { invoke } from "@tauri-apps/api/core"

/** Saved by the native launcher, independently of Go runtime configuration. */
export interface DesktopNotificationPreferences {
  enabled: boolean
  approval: boolean
  completion: boolean
  background: boolean
  suppress_when_focused: boolean
}

export function readDesktopNotificationPreferences() {
  return invoke<DesktopNotificationPreferences>(
    "desktop_notification_preferences_get"
  )
}

export function setDesktopNotificationPreferences(
  preferences: DesktopNotificationPreferences
) {
  return invoke<DesktopNotificationPreferences>(
    "desktop_notification_preferences_set",
    { preferences }
  )
}
