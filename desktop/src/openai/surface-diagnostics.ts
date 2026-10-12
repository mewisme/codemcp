import { diagnostics } from "../diagnostics/collector"

// WebView2-specific producer and detector. The collector and export format are
// shared infrastructure: add new subsystem producers without importing OpenAI.
export type SurfaceRole = "primary" | "child"
export type SurfaceBounds = {
  x: number
  y: number
  width: number
  height: number
}
export type NativeGeometry = {
  bounds: SurfaceBounds
  window_scale: number
  native_visible: boolean
  viewport: {
    width: number
    height: number
    device_pixel_ratio: number
    document_width: number
    document_height: number
  } | null
}

type GeometryEvent = {
  role: SurfaceRole
  kind:
    | "bounds-queued"
    | "bounds-applied"
    | "park"
    | "shown"
    | "reconcile"
    | "sample"
    | "ipc-failed"
    | "resize"
  dom?: SurfaceBounds
  native?: NativeGeometry
  container?: { width: number; height: number }
  hostViewport?: { width: number; height: number; dpr: number }
  phase?: "idle" | "dragging" | "settling"
  repaired?: boolean
  at?: number
}
type GeometryIncident =
  "dom-collapsed" | "native-bounds-mismatch" | "webview-viewport-mismatch"

const SOURCE = "desktop.webview"
const streaks = new Map<
  SurfaceRole,
  { reason: GeometryIncident; count: number }
>()
let lastTriggered = new Map<string, number>()

function validBounds(value: SurfaceBounds): boolean {
  return (
    [value.x, value.y, value.width, value.height].every(Number.isFinite) &&
    value.width >= 0 &&
    value.height >= 0
  )
}

function anomalyOf(event: GeometryEvent): GeometryIncident | null {
  const { dom, native, container } = event
  if (!dom || !validBounds(dom)) return null
  if (
    event.role === "primary" &&
    container &&
    container.width > 250 &&
    container.height > 250 &&
    (dom.width < container.width * 0.55 || dom.height < container.height * 0.55)
  ) {
    return "dom-collapsed"
  }
  if (!native || !native.native_visible || !validBounds(native.bounds))
    return null
  const difference = Math.max(
    Math.abs(native.bounds.x - dom.x),
    Math.abs(native.bounds.y - dom.y),
    Math.abs(native.bounds.width - dom.width),
    Math.abs(native.bounds.height - dom.height)
  )
  if (difference > 14) return "native-bounds-mismatch"
  const viewport = native.viewport
  if (
    viewport &&
    native.bounds.width > 200 &&
    native.bounds.height > 200 &&
    (viewport.width < native.bounds.width * 0.7 ||
      viewport.height < native.bounds.height * 0.7)
  ) {
    return "webview-viewport-mismatch"
  }
  return null
}

export function recordSurfaceGeometry(event: GeometryEvent): void {
  const at = event.at ?? Date.now()
  // Numeric-only, flat fields: the collector never accepts document content,
  // paths, URL, user identifiers, runtime IDs or arbitrary string payloads.
  diagnostics.record(
    SOURCE,
    event.kind,
    {
      primary: event.role === "primary",
      dom_x: event.dom?.x ?? null,
      dom_y: event.dom?.y ?? null,
      dom_width: event.dom?.width ?? null,
      dom_height: event.dom?.height ?? null,
      native_x: event.native?.bounds.x ?? null,
      native_y: event.native?.bounds.y ?? null,
      native_width: event.native?.bounds.width ?? null,
      native_height: event.native?.bounds.height ?? null,
      native_visible: event.native?.native_visible ?? null,
      native_dpi: event.native?.window_scale ?? null,
      viewport_width: event.native?.viewport?.width ?? null,
      viewport_height: event.native?.viewport?.height ?? null,
      viewport_dpr: event.native?.viewport?.device_pixel_ratio ?? null,
      document_width: event.native?.viewport?.document_width ?? null,
      document_height: event.native?.viewport?.document_height ?? null,
      container_width: event.container?.width ?? null,
      container_height: event.container?.height ?? null,
      host_width: event.hostViewport?.width ?? null,
      host_height: event.hostViewport?.height ?? null,
      host_dpr: event.hostViewport?.dpr ?? null,
      phase_dragging: event.phase === "dragging",
      repaired: event.repaired ?? null,
    },
    at
  )

  if (event.kind !== "sample" || !event.dom) return
  const reason = anomalyOf(event)
  if (!reason) {
    streaks.delete(event.role)
    return
  }
  const previous = streaks.get(event.role)
  const count = previous?.reason === reason ? previous.count + 1 : 1
  streaks.set(event.role, { reason, count })

  const native = event.native
  const dom = event.dom
  const mismatch =
    native &&
    Math.max(
      Math.abs(native.bounds.width - dom.width),
      Math.abs(native.bounds.height - dom.height)
    )
  const severe =
    reason === "dom-collapsed" ||
    (reason === "native-bounds-mismatch" &&
      mismatch !== undefined &&
      mismatch > 120) ||
    (reason === "webview-viewport-mismatch" &&
      native?.viewport != null &&
      native.viewport.width < native.bounds.width * 0.45)
  if (count < 2 && !severe) return

  const key = event.role + ":" + reason
  if (at - (lastTriggered.get(key) ?? -Infinity) < 30_000) return
  lastTriggered.set(key, at)
  diagnostics.captureIncident(SOURCE, reason, at)
}

/** Isolated detector reset; the shared collector is owned by diagnostics/. */
export function resetWebViewDetector(): void {
  streaks.clear()
  lastTriggered = new Map()
}
