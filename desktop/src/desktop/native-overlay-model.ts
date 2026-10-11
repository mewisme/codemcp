/** Presentation-only messages between trusted Desktop shell and native overlay.
 * Do not put approval tokens, tool arguments, secrets or executable callbacks
 * into these descriptors. Actions resolve solely through the shell registry. */
export type NativeOverlayKind = "dialog" | "command" | "popover" | "menu" | "toast" | "tooltip"
export type NativeOverlayToastLevel = "info" | "success" | "warning" | "error" | "loading"

export interface NativeOverlayRect {
  x: number
  y: number
  width: number
  height: number
}

export interface NativeOverlayOption {
  id: string
  label: string
  description?: string
  shortcut?: string
  disabled?: boolean
  destructive?: boolean
}

/** Non-sensitive request identity and deadline only. Runtime tool arguments,
 * commands and decision credentials stay in the trusted shell. */
export interface NativeOverlayApprovalReview {
  requestId: string
  tool: string
  workspace: string
  source?: string
  expiresAt?: string
  error?: string
}

export interface NativeOverlaySurface {
  id: string
  kind: NativeOverlayKind
  title: string
  description?: string
  options?: NativeOverlayOption[]
  /** Coordinates in CSS pixels relative to Desktop's client area. */
  anchor?: NativeOverlayRect
  dismissible?: boolean
  review?: NativeOverlayApprovalReview
  toastLevel?: NativeOverlayToastLevel
}

export interface NativeOverlayTheme {
  scheme: "light" | "dark"
  mode: "standard" | "canvas"
  surfaceTransparency: number
  surfaceBlur: number
  reducedMotion: boolean
}

export interface NativeOverlayFrame {
  session: string
  revision: number
  surfaces: NativeOverlaySurface[]
  theme: NativeOverlayTheme
}

export interface NativeOverlayAction {
  session: string
  revision: number
  surfaceId: string
  actionId: string
}

export const NATIVE_OVERLAY_EVENTS = {
  ready: "codemcp:native-overlay:ready",
  rendered: "codemcp:native-overlay:rendered",
  action: "codemcp:native-overlay:action",
} as const

export interface NativeOverlayRendered {
  session: string
  revision: number
  surfaceIds: string[]
}

/** Enforce bridge limits in UTF-8 bytes, not JavaScript UTF-16 code units. */
export function boundedNativeOverlayText(input: string, maxBytes: number) {
  const encoder = new TextEncoder()
  let output = ""
  let bytes = 0
  for (const character of input) {
    const count = encoder.encode(character).length
    if (bytes + count > maxBytes) break
    output += character
    bytes += count
  }
  return output
}

const TOKEN = /^[\w.-]{1,96}$/
const MAX_SURFACES = 12
const MAX_OPTIONS = 32

function finiteNonnegative(value: number, max: number) {
  return Number.isFinite(value) && value >= 0 && value <= max
}

export function validateNativeOverlaySurface(
  value: NativeOverlaySurface
): NativeOverlaySurface {
  if (
    !TOKEN.test(value.id) ||
    !["dialog", "command", "popover", "menu", "toast", "tooltip"].includes(value.kind) ||
    value.title.length > 250 ||
    value.description?.length && value.description.length > 2000 ||
    (value.options?.length ?? 0) > MAX_OPTIONS ||
    (value.review && value.kind !== "dialog") ||
    (value.toastLevel && (value.kind !== "toast" ||
      !["info", "success", "warning", "error", "loading"].includes(value.toastLevel))) ||
    (value.kind === "popover" || value.kind === "menu" || value.kind === "tooltip") && !value.anchor ||
    (value.kind === "tooltip" &&
      ((value.options?.length ?? 0) > 0 || value.dismissible !== false ||
        !value.anchor?.width || !value.anchor?.height))
  ) {
    throw new Error("Invalid native overlay descriptor")
  }
  for (const option of value.options ?? []) {
    if (
      !TOKEN.test(option.id) ||
      option.label.length > 250 ||
      (option.description?.length ?? 0) > 1000 ||
      (option.shortcut?.length ?? 0) > 30
    ) {
      throw new Error("Invalid native overlay option")
    }
  }
  if (value.options && new Set(value.options.map((option) => option.id)).size !== value.options.length) {
    throw new Error("Duplicate native overlay action ID")
  }
  if (value.review && (
    value.review.requestId.length > 128 ||
    value.review.tool.length > 180 ||
    value.review.workspace.length > 180 ||
    (value.review.source?.length ?? 0) > 160 ||
    (value.review.expiresAt?.length ?? 0) > 80 ||
    (value.review.error?.length ?? 0) > 500
  )) throw new Error("Invalid native approval review")
  if (value.anchor) {
    if (
      !Number.isFinite(value.anchor.x) ||
      !Number.isFinite(value.anchor.y) ||
      Math.abs(value.anchor.x) > 100_000 ||
      Math.abs(value.anchor.y) > 100_000 ||
      !finiteNonnegative(value.anchor.width, 100_000) ||
      !finiteNonnegative(value.anchor.height, 100_000)
    ) {
      throw new Error("Invalid native overlay anchor")
    }
  }
  return value
}

export function validateNativeOverlayFrame(frame: NativeOverlayFrame) {
  if (!TOKEN.test(frame.session) || !Number.isSafeInteger(frame.revision) || frame.revision < 0 ||
    frame.surfaces.length > MAX_SURFACES ||
    new Set(frame.surfaces.map((surface) => surface.id)).size !== frame.surfaces.length) {
    throw new Error("Invalid native overlay frame")
  }
  frame.surfaces.forEach(validateNativeOverlaySurface)
  if (
    !["light", "dark"].includes(frame.theme.scheme) ||
    !["standard", "canvas"].includes(frame.theme.mode) ||
    !finiteNonnegative(frame.theme.surfaceTransparency, 100) ||
    !finiteNonnegative(frame.theme.surfaceBlur, 100)
  ) {
    throw new Error("Invalid native overlay appearance")
  }
  if (JSON.stringify(frame).length > 32_000) {
    throw new Error("Native overlay frame too large")
  }
  return frame
}

export type NativeOverlayActionHandler = (actionId: string) => void

interface Entry {
  surface: NativeOverlaySurface
  onAction: NativeOverlayActionHandler
}

export class NativeOverlayRegistry {
  readonly session: string
  private entries = new Map<string, Entry>()
  private listeners = new Set<() => void>()
  private version = 0

  constructor(session: string) {
    if (!TOKEN.test(session)) throw new Error("Invalid native overlay session")
    this.session = session
  }

  get revision() { return this.version }
  get surfaces(): NativeOverlaySurface[] {
    return [...this.entries.values()].map((entry) => entry.surface)
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private changed() {
    this.version += 1
    this.listeners.forEach((listener) => listener())
  }

  open(surface: NativeOverlaySurface, onAction: NativeOverlayActionHandler) {
    validateNativeOverlaySurface(surface)
    const key = surface.id
    const entry = { surface, onAction }
    this.entries.delete(key)
    this.entries.set(key, entry)
    this.changed()
    return () => {
      if (this.entries.get(key) === entry) {
        this.entries.delete(key)
        this.changed()
      }
    }
  }

  dismiss(id: string) {
    if (this.entries.delete(id)) this.changed()
  }

  clear() {
    if (this.entries.size === 0) return
    this.entries.clear()
    this.changed()
  }

  dispatch(action: NativeOverlayAction): boolean {
    if (
      action.session !== this.session ||
      action.revision !== this.version ||
      !TOKEN.test(action.surfaceId) ||
      !TOKEN.test(action.actionId)
    ) return false
    const entry = this.entries.get(action.surfaceId)
    if (!entry) return false
    if (action.actionId !== "dismiss" &&
      !entry.surface.options?.some((option) => option.id === action.actionId && !option.disabled)) {
      return false
    }
    if (action.actionId === "dismiss" && entry.surface.dismissible === false) {
      return false
    }
    entry.onAction(action.actionId)
    return true
  }

  snapshot(theme: NativeOverlayTheme) {
    return validateNativeOverlayFrame({
      session: this.session,
      revision: this.version,
      surfaces: this.surfaces,
      theme,
    })
  }
}
