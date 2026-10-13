/**
 * React effect cleanup for Canvas renderer instances.
 *
 * Detach the instance before destroying it so unmount/StrictMode replay and
 * reentrant cleanup cannot release the same WebGL/WebGPU resources twice.
 * Each renderer still owns its own animation loop, observers and GPU context.
 */
export function disposeCanvasInstance<T extends { destroy(): void }>(ref: {
  current: T | null
}): void {
  const instance = ref.current
  ref.current = null
  instance?.destroy()
}
