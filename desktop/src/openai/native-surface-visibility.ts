import { setDesktopSurfaceVisible } from "../native"

// Tauri visibility commands are asynchronous. Serialize primary commands by
// surface, but serialize all managed-agent transitions together: an old agent
// must finish parking before a newly selected agent becomes visible.
const pending = new Map<string, Promise<void>>()
const managedAgentQueue = "managed-agent"

export function setNativeSurfaceVisibilityInOrder(
  surfaceId: string,
  visible: boolean,
  role: "primary" | "child" = "primary"
): Promise<void> {
  const key = role === "child" ? managedAgentQueue : surfaceId
  const previous = pending.get(key)
  const task = (previous ? previous.catch(() => {}) : Promise.resolve()).then(
    () => setDesktopSurfaceVisible(surfaceId, visible)
  )
  pending.set(key, task)
  const release = () => {
    if (pending.get(key) === task) pending.delete(key)
  }
  void task.then(release, release)
  return task
}
