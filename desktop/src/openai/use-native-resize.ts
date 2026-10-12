import { useCallback, useEffect, useRef, useState } from "react"

/**
 * Controls only the transient native WebView resize placeholder and settling
 * acknowledgements. Session, surface and route ownership stay with the Go
 * runtime, Rust host and Desktop shell.
 */
export function useNativeSurfaceResize({
  primaryId,
  activeChildId,
  connected,
  obscured,
}: {
  primaryId?: string
  activeChildId?: string
  connected: boolean
  obscured: boolean
}) {
  const [resizePhase, setResizePhase] = useState<
    "idle" | "dragging" | "settling"
  >("idle")
  const resizePhaseRef = useRef<"idle" | "dragging" | "settling">("idle")
  const resizePendingRef = useRef(new Set<string>())
  const resizeFrameRef = useRef<number | null>(null)
  const resizeTimeoutRef = useRef<number | null>(null)
  const finishNativeResize = useCallback(() => {
    resizePhaseRef.current = "idle"
    resizePendingRef.current.clear()
    if (resizeFrameRef.current !== null) {
      window.cancelAnimationFrame(resizeFrameRef.current)
      resizeFrameRef.current = null
    }
    if (resizeTimeoutRef.current !== null) {
      window.clearTimeout(resizeTimeoutRef.current)
      resizeTimeoutRef.current = null
    }
    setResizePhase("idle")
  }, [])

  const nativeSurfaceReady = useCallback(
    (surfaceId: string) => {
      if (resizePhaseRef.current !== "settling") return
      resizePendingRef.current.delete(surfaceId)
      if (resizePendingRef.current.size === 0) finishNativeResize()
    },
    [finishNativeResize]
  )

  const beginResize = useCallback(() => {
    if (resizePhaseRef.current !== "idle") return
    resizePhaseRef.current = "dragging"
    setResizePhase("dragging")
  }, [])

  // Both pointer listeners and panel layout changes terminate a drag.
  // A native settling acknowledgement is required from every visible surface.
  const endResize = useCallback(() => {
    if (resizePhaseRef.current !== "dragging") return
    resizePhaseRef.current = "settling"
    resizePendingRef.current = new Set(
      [primaryId, activeChildId].filter((id): id is string => Boolean(id))
    )
    if (!connected || obscured || resizePendingRef.current.size === 0) {
      finishNativeResize()
      return
    }
    // Let react-resizable-panels commit the final layout before reattaching
    // the native children. DOM previews remain in place until both native
    // bounds and visibility commands acknowledge completion.
    resizeFrameRef.current = window.requestAnimationFrame(() => {
      resizeFrameRef.current = null
      setResizePhase("settling")
      // Host detachment or a failed IPC must never leave previews stuck.
      resizeTimeoutRef.current = window.setTimeout(finishNativeResize, 2000)
    })
  }, [activeChildId, connected, finishNativeResize, obscured, primaryId])

  useEffect(() => {
    if (resizePhase !== "dragging") return
    window.addEventListener("pointerup", endResize)
    window.addEventListener("pointercancel", endResize)
    window.addEventListener("blur", endResize)
    return () => {
      window.removeEventListener("pointerup", endResize)
      window.removeEventListener("pointercancel", endResize)
      window.removeEventListener("blur", endResize)
    }
  }, [endResize, resizePhase])

  useEffect(() => {
    if (resizePhaseRef.current !== "idle" && (!connected || obscured))
      finishNativeResize()
  }, [connected, finishNativeResize, obscured])

  useEffect(
    () => () => {
      if (resizeFrameRef.current !== null)
        window.cancelAnimationFrame(resizeFrameRef.current)
      if (resizeTimeoutRef.current !== null)
        window.clearTimeout(resizeTimeoutRef.current)
    },
    []
  )

  return { resizePhase, beginResize, endResize, nativeSurfaceReady }
}
