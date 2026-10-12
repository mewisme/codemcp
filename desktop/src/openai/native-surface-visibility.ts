import { setDesktopSurfaceVisible } from "../native"

// Tauri visibility commands are asynchronous. An old React surface can
// unmount while its hide command is still in flight, and a new surface may
// show the same native WebView before that hide arrives. Serialize all
// visibility changes per native surface so the last intent always wins.
const pending = new Map<string, Promise<void>>()

export function setNativeSurfaceVisibilityInOrder(
  surfaceId: string,
  visible: boolean
): Promise<void> {
  const previous = pending.get(surfaceId)
  const task = (previous ? previous.catch(() => {}) : Promise.resolve()).then(
    () => setDesktopSurfaceVisible(surfaceId, visible)
  )
  pending.set(surfaceId, task)
  const release = () => {
    if (pending.get(surfaceId) === task) pending.delete(surfaceId)
  }
  void task.then(release, release)
  return task
}
