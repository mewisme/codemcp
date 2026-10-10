import { invoke, isTauri } from "@tauri-apps/api/core"

/** Native OS alert for a new pending approval; Sonner remains the in-app fallback. */
export async function notifyDesktopApproval(tool: string, workspace: string) {
  if (!isTauri()) return false
  try {
    await invoke("desktop_notify_approval", { tool, workspace })
    return true
  } catch {
    return false
  }
}

/** Reveal, restore, and focus Desktop for each newly discovered approval. */
export async function focusDesktopForApproval(tool: string, workspace: string) {
  if (!isTauri()) return false
  try {
    await invoke("desktop_show")
    return true
  } catch {
    // Keep an OS-level attention signal if the window cannot be activated.
    return notifyDesktopApproval(tool, workspace)
  }
}
