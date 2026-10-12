import { invoke } from "@tauri-apps/api/core"

export interface DesktopNavigationIntent {
  navigation_id?: number
  route:
    | "/home"
    | "/runtime"
    | "/agents"
    | "/approvals"
    | "/workspaces"
    | "/activity"
    | "/settings"
  target_id?: string
  workspace_id?: string
  resource_id?: string
}

export function takeDesktopNavigation() {
  return invoke<DesktopNavigationIntent | null>("desktop_take_navigation")
}
