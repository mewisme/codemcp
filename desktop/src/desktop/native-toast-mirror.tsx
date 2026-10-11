import { useEffect, useRef } from "react"
import { toast, useSonner, type Action, type ToastT } from "sonner"

import { useNativeOverlay, type NativeOverlayContextValue } from "./native-overlay-provider"
import type { NativeOverlaySurface, NativeOverlayToastLevel } from "./native-overlay-model"

const MAX_NATIVE_TOASTS = 3

// Rust validates UTF-8 byte lengths, not JS UTF-16 string lengths. Keep
// Vietnamese/multilingual messages valid without dropping the whole stack.
function boundedText(input: string, maxBytes: number) {
  const encoder = new TextEncoder()
  let output = ""
  let bytes = 0
  for (const character of input) {
    const size = encoder.encode(character).length
    if (bytes + size > maxBytes) break
    output += character
    bytes += size
  }
  return output
}

// The isolated overlay is presentation-only. Mirror text notifications, never
// JSX/functions/promises or arbitrary React elements. Business callbacks stay
// in the trusted Desktop shell registry, identified only by fixed action IDs.
function readableAction(value: ToastT["action"] | ToastT["cancel"]): Action | null {
  if (
    !value || typeof value !== "object" || !("label" in value) ||
    !("onClick" in value) || typeof value.label !== "string" ||
    typeof value.onClick !== "function" || value.onClick.length > 0
  ) return null
  return value as Action
}

export function nativeToastSurface(
  entry: ToastT,
  id: string
): NativeOverlaySurface | null {
  if (typeof entry.title !== "string" || entry.jsx || entry.promise ||
      (entry.description != null && typeof entry.description !== "string")) return null
  // Refuse non-textual interactive content rather than silently dropping
  // callbacks or rendering a different approval/security interaction.
  if ((entry.action && !readableAction(entry.action)) ||
      (entry.cancel && !readableAction(entry.cancel))) return null
  const level = (
    ["info", "success", "warning", "error", "loading"].includes(entry.type ?? "")
      ? entry.type : "info"
  ) as NativeOverlayToastLevel
  return {
    id,
    kind: "toast",
    title: boundedText(entry.title, 250),
    description: typeof entry.description === "string"
      ? boundedText(entry.description, 2000) : undefined,
    toastLevel: level,
    dismissible: entry.dismissible !== false,
    options: [
      ...(readableAction(entry.action)
        ? [{ id: "action", label: boundedText(String(readableAction(entry.action)!.label), 250) }] : []),
      ...(readableAction(entry.cancel)
        ? [{ id: "cancel", label: boundedText(String(readableAction(entry.cancel)!.label), 250) }] : []),
    ],
  }
}

type Entry = { signature: string; stop: () => void }

/** Native copies of Sonner's simple notifications, mounted only while the
 * OpenAI route has native child WebViews. No new toast source or store exists. */
export function DesktopNativeToastMirror({ active }: { active: boolean }) {
  const { toasts } = useSonner()
  const { open, presentedIds }: NativeOverlayContextValue = useNativeOverlay()
  const entries = useRef(new Map<string, Entry>())
  const nativeIds = useRef(new Map<ToastT["id"], string>())
  const nextId = useRef(0)
  const latest = useRef(new Map<string, ToastT>())

  useEffect(() => {
    const next = new Map<string, { original: ToastT; surface: NativeOverlaySurface }>()
    const activeIds = new Set(toasts.map((entry) => entry.id))
    for (const id of nativeIds.current.keys()) {
      if (!activeIds.has(id)) nativeIds.current.delete(id)
    }
    if (active) {
      for (const entry of toasts.slice(0, MAX_NATIVE_TOASTS)) {
        let nativeId = nativeIds.current.get(entry.id)
        if (!nativeId) {
          nativeId = `native-sonner-${++nextId.current}`
          nativeIds.current.set(entry.id, nativeId)
        }
        const surface = nativeToastSurface(entry, nativeId)
        if (surface) next.set(nativeId, { original: entry, surface })
      }
    }

    latest.current = new Map([...next].map(([id, value]) => [id, value.original]))
    for (const [id, prior] of entries.current) {
      if (!next.has(id)) {
        prior.stop()
        entries.current.delete(id)
      }
    }
    for (const [id, item] of next) {
      const signature = JSON.stringify(item.surface)
      const prior = entries.current.get(id)
      if (prior?.signature === signature) continue
      prior?.stop()
      const stop = open(item.surface, (action) => {
        const current = latest.current.get(id)
        if (!current) return
        if (action === "dismiss") {
          toast.dismiss(current.id)
          return
        }
        const handler = readableAction(action === "action" ? current.action : current.cancel)
        // Only 0-argument actions are mirrored, so no fabricated DOM event
        // needs to cross the overlay's trust or process boundary.
        if (handler) {
          handler.onClick(undefined as never)
          toast.dismiss(current.id)
        }
      })
      entries.current.set(id, { signature, stop })
    }
  }, [active, toasts, open])

  useEffect(() => () => {
    for (const entry of entries.current.values()) entry.stop()
    entries.current.clear()
    document.body.removeAttribute("data-native-sonner-mirrored")
  }, [])

  useEffect(() => {
    const ids = [...entries.current.keys()]
    // The original Sonner remains visible until native React confirms its
    // actual rendered window. Avoid duplicate toasts without losing fallback
    // when the native window fails or the current route changes.
    const mirrored = active && toasts.length > 0 && toasts.length <= MAX_NATIVE_TOASTS &&
      ids.length === toasts.length &&
      ids.every((id) => presentedIds.includes(id))
    document.body.toggleAttribute("data-native-sonner-mirrored", mirrored)
    return () => document.body.removeAttribute("data-native-sonner-mirrored")
  }, [active, presentedIds, toasts])

  return null
}
