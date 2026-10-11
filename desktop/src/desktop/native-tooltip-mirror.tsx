import { useEffect, useRef, useState } from "react"

import { boundedNativeOverlayText, type NativeOverlaySurface } from "./native-overlay-model"
import { useNativeOverlay } from "./native-overlay-provider"

const TOOLTIP_SELECTOR = '[data-slot="tooltip-content"]'
const MAX_TEXT_BYTES = 250

/** Read Radix's already-positioned, visible tooltip rather than attempting
 * to reconstruct its layout from sidebar button labels or pointer coordinates.
 * The source remains in the trusted shell; only its plain text and rectangle
 * cross to the presentation-only native overlay WebView. */
// eslint-disable-next-line react-refresh/only-export-components -- standalone DOM-to-native serializer
export function nativeTooltipSurface(
  element: HTMLElement,
  id: string
): NativeOverlaySurface | null {
  const state = element.getAttribute("data-state")
  if (state === "closed") return null
  if (element.querySelector("button, a[href], input, select, textarea, [role='button']")) {
    return null
  }
  const title = boundedNativeOverlayText(
    (element.textContent ?? "").replace(/\s+/g, " ").trim(),
    MAX_TEXT_BYTES
  )
  if (!title) return null
  const rect = element.getBoundingClientRect()
  if (
    ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
    rect.width < 1 || rect.height < 1 ||
    rect.right <= 0 || rect.bottom <= 0 ||
    rect.left >= window.innerWidth || rect.top >= window.innerHeight
  ) return null
  return {
    id,
    kind: "tooltip",
    title,
    anchor: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
    dismissible: false,
  }
}

interface RegisteredTooltip {
  source: HTMLElement
  signature: string
  id: string
  stop: () => void
}

/** Mirrors the shared Radix TooltipContent into an owner-attached native
 * surface when ChatGPT's child WebView2 is active. Uses a MutationObserver
 * because Radix portals are mounted outside the sidebar's React subtree.
 * No tooltips or native host windows are needed on ordinary Desktop routes. */
export function DesktopNativeTooltipMirror({ active }: { active: boolean }) {
  const { open, supported, presentedIds } = useNativeOverlay()
  const registered = useRef<RegisteredTooltip | null>(null)
  const nextId = useRef(0)
  const [surfaceId, setSurfaceId] = useState<string | null>(null)

  useEffect(() => {
    if (!active || supported === false) {
      registered.current?.source.removeAttribute("data-native-tooltip-mirrored")
      registered.current?.stop()
      registered.current = null
      return
    }

    let disposed = false
    let raf = 0
    const scan = () => {
      raf = 0
      if (disposed) return
      let source: HTMLElement | null = null
      let surface: NativeOverlaySurface | null = null
      for (const tooltip of document.querySelectorAll<HTMLElement>(TOOLTIP_SELECTOR)) {
        const result = nativeTooltipSurface(tooltip, "native-tooltip-placeholder")
        if (result) {
          source = tooltip
          surface = result
          break
        }
      }
      const previous = registered.current
      if (!source || !surface) {
        if (previous) {
          previous.source.removeAttribute("data-native-tooltip-mirrored")
          previous.stop()
          registered.current = null
          setSurfaceId(null)
        }
        return
      }
      const signature = JSON.stringify(surface)
      if (previous?.source === source && previous.signature === signature) return
      previous?.source.removeAttribute("data-native-tooltip-mirrored")
      previous?.stop()
      // Distinct IDs fence render ACKs across quick hover changes and window
      // resizing. An old tooltip must not hide the next Radix fallback.
      const id = `native-tooltip-${++nextId.current}`
      const stop = open({ ...surface, id }, () => {})
      registered.current = { source, signature, id, stop }
      setSurfaceId(id)
    }
    const schedule = () => {
      if (!disposed && !raf) raf = window.requestAnimationFrame(scan)
    }
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "style"],
    })
    window.addEventListener("scroll", schedule, true)
    window.addEventListener("resize", schedule)
    schedule()
    return () => {
      disposed = true
      observer.disconnect()
      window.removeEventListener("scroll", schedule, true)
      window.removeEventListener("resize", schedule)
      window.cancelAnimationFrame(raf)
      registered.current?.source.removeAttribute("data-native-tooltip-mirrored")
      registered.current?.stop()
      registered.current = null
    }
  }, [active, supported, open])

  useEffect(() => {
    const source = registered.current?.source
    source?.toggleAttribute(
      "data-native-tooltip-mirrored",
      Boolean(active && surfaceId && presentedIds.includes(surfaceId))
    )
    return () => source?.removeAttribute("data-native-tooltip-mirrored")
  }, [active, surfaceId, presentedIds])

  return null
}
