import { type RefObject, useEffect } from "react"

import {
  readDesktopSurfaceGeometry,
  reconcileDesktopSurfaceBounds,
  setDesktopSurfaceBounds,
} from "../native"
import { setNativeSurfaceVisibilityInOrder } from "./native-surface-visibility"
import { recordSurfaceGeometry } from "./surface-diagnostics"

/**
 * Places an existing launcher-owned native WebView at its React rectangle.
 * Owns only observation, queued placement, visibility intent and reconciliation;
 * never creates, navigates, destroys or reloads native browser sessions.
 */
export function useNativeSurfacePlacement({
  element,
  surfaceId,
  active,
  obscured,
  resizePreview,
  revealNonce,
  keepVisible,
  onNativeReady,
}: {
  element: RefObject<HTMLDivElement | null>
  surfaceId?: string
  active: boolean
  obscured: boolean
  resizePreview: boolean
  revealNonce: number
  keepVisible: boolean
  onNativeReady?: (surfaceId: string) => void
}) {
  const role = keepVisible ? "primary" : "child"

  useEffect(() => {
    if (!surfaceId) return
    recordSurfaceGeometry({
      role,
      kind: "resize",
      phase: resizePreview ? "dragging" : "idle",
    })
  }, [role, resizePreview, surfaceId])

  useEffect(() => {
    const node = element.current
    if (!surfaceId || !node || !active || obscured) return
    let cancelled = false
    let frame = 0
    let inFlight = false
    let shown = false
    let wantedVisible = false
    let retryAfter = 0
    type Bounds = { x: number; y: number; width: number; height: number }
    let lastBounds: Bounds | null = null
    let queuedBounds: Bounds | null = null
    let lastVisibilityRefresh = Date.now()
    let diagnosticPending = false
    const report = (
      kind:
        | "bounds-queued"
        | "bounds-applied"
        | "park"
        | "shown"
        | "reconcile"
        | "ipc-failed",
      bounds?: Bounds,
      repaired?: boolean
    ) => {
      recordSurfaceGeometry({
        role,
        kind,
        dom: bounds,
        repaired,
        hostViewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          dpr: window.devicePixelRatio || 1,
        },
      })
    }

    const sampleGeometry = async (rect: DOMRect) => {
      if (diagnosticPending || cancelled) return
      diagnosticPending = true
      try {
        const native = await readDesktopSurfaceGeometry(surfaceId)
        if (cancelled) return
        const parent = node.parentElement?.getBoundingClientRect()
        recordSurfaceGeometry({
          role,
          kind: "sample",
          dom: {
            x: rect.left,
            y: rect.top,
            width: rect.width,
            height: rect.height,
          },
          container: parent
            ? { width: parent.width, height: parent.height }
            : undefined,
          native: native ?? undefined,
          hostViewport: {
            width: window.innerWidth,
            height: window.innerHeight,
            dpr: window.devicePixelRatio || 1,
          },
        })
      } catch {
        if (!cancelled) report("ipc-failed")
      } finally {
        diagnosticPending = false
      }
    }

    const flush = async () => {
      if (inFlight || cancelled) return
      inFlight = true
      try {
        // A wheel gesture or a layout transition can update the DOM multiple
        // times before a Tauri command completes. Apply only the newest
        // rectangle, in order, instead of racing stale native moves.
        while (queuedBounds && !cancelled) {
          const bounds = queuedBounds
          queuedBounds = null
          await setDesktopSurfaceBounds(surfaceId, bounds)
          report("bounds-applied", bounds)
        }
        if (!cancelled && wantedVisible && !shown) {
          await setNativeSurfaceVisibilityInOrder(surfaceId, true, role)
          if (cancelled) return
          shown = true
          report("shown")
          if (!cancelled && !wantedVisible) {
            // An offscreen transition may happen while show IPC is in flight.
            // Park immediately after that show ACK rather than waiting for
            // another animation frame or window event to correct visibility.
            shown = false
            await setNativeSurfaceVisibilityInOrder(surfaceId, false, role)
            report("park")
          } else if (!cancelled) {
            onNativeReady?.(surfaceId)
          }
        }
      } catch {
        report("ipc-failed")
        // Do not cache a failed bounds/visibility update as a completed
        // geometry change. Retry later, even if the DOM rectangle is stable.
        lastBounds = null
        shown = false
        retryAfter = Date.now() + 1000
      } finally {
        inFlight = false
        if (!cancelled && queuedBounds) void flush()
      }
    }

    const sync = () => {
      if (cancelled || Date.now() < retryAfter) return
      const rect = node.getBoundingClientRect()
      const insideWindow =
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < window.innerHeight &&
        rect.left < window.innerWidth
      if (rect.width < 1 || rect.height < 1 || !insideWindow) {
        wantedVisible = false
        // Re-entering the viewport must always reapply bounds before showing
        // the native window, even if it returns to the same coordinates.
        lastBounds = null
        queuedBounds = null
        if (shown) {
          shown = false
          void setNativeSurfaceVisibilityInOrder(surfaceId, false, role).catch(
            () => report("ipc-failed")
          )
          report("park")
        }
        return
      }
      wantedVisible = true
      const bounds = {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      }
      if (
        lastBounds?.x === bounds.x &&
        lastBounds?.y === bounds.y &&
        lastBounds?.width === bounds.width &&
        lastBounds?.height === bounds.height
      )
        return
      lastBounds = bounds
      queuedBounds = bounds
      report("bounds-queued", bounds)
      void flush()
    }
    const watchLayout = () => {
      sync()
      frame = window.requestAnimationFrame(watchLayout)
    }
    const observer = new ResizeObserver(sync)
    observer.observe(node)
    window.addEventListener("resize", sync)
    window.addEventListener("scroll", sync, true)
    sync()
    const watchdog = window.setInterval(() => {
      if (cancelled || !shown || !wantedVisible || inFlight || queuedBounds)
        return
      const rect = node.getBoundingClientRect()
      if (
        rect.width < 1 ||
        rect.height < 1 ||
        rect.bottom <= 0 ||
        rect.right <= 0 ||
        rect.top >= window.innerHeight ||
        rect.left >= window.innerWidth
      )
        return
      // The native WebView2 controller can lag or lose its size on owner
      // resize/reconnect without the React rectangle changing. Compare
      // real native bounds and repair only when they differ. Serialize
      // with the normal placement queue so an older watchdog cannot
      // overwrite a newer resize/visibility transition.
      const measured = {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      }
      void sampleGeometry(rect)
      inFlight = true
      void (async () => {
        try {
          const repaired = await reconcileDesktopSurfaceBounds(
            surfaceId,
            measured
          )
          report("reconcile", measured, repaired)
          if (
            !cancelled &&
            wantedVisible &&
            Date.now() - lastVisibilityRefresh >= 6000
          ) {
            await setNativeSurfaceVisibilityInOrder(surfaceId, true, role)
            lastVisibilityRefresh = Date.now()
          }
        } catch {
          report("ipc-failed")
          // Retry normal bounds + visible application once the active
          // runtime has settled. Never reload the ChatGPT session.
          lastBounds = null
          shown = false
          retryAfter = Date.now() + 1000
        } finally {
          inFlight = false
          if (!cancelled && queuedBounds) void flush()
        }
      })()
    }, 2500)
    // ResizeObserver cannot see an element moving without changing size,
    // e.g. when a status banner appears above the native surface. Inspect
    // its rectangle per paint, but send IPC only if geometry has changed.
    frame = window.requestAnimationFrame(watchLayout)
    return () => {
      cancelled = true
      window.clearInterval(watchdog)
      window.cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener("resize", sync)
      window.removeEventListener("scroll", sync, true)
      void setNativeSurfaceVisibilityInOrder(surfaceId, false, role).catch(() => {
        report("ipc-failed")
      })
      report("park")
    }
  }, [
    surfaceId,
    active,
    obscured,
    onNativeReady,
    revealNonce,
    keepVisible,
    role,
    element,
  ])
}
