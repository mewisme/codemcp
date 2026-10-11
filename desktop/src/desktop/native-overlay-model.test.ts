import { describe, expect, it, vi } from "vitest"
import {
  NativeOverlayRegistry, validateNativeOverlayFrame,
  type NativeOverlaySurface, type NativeOverlayTheme,
} from "./native-overlay-model"

const theme: NativeOverlayTheme = {
  scheme: "dark",
  mode: "canvas",
  surfaceTransparency: 24,
  surfaceBlur: 50,
  reducedMotion: false,
}

const dialog: NativeOverlaySurface = {
  id: "approval",
  kind: "dialog",
  title: "Confirm action",
  description: "Review the request",
  options: [{ id: "confirm", label: "Confirm" }, { id: "deny", label: "Deny", disabled: true }],
}

describe("native overlay registry", () => {
  it("owns ordered surfaces and guards callbacks against stale revisions and sessions", () => {
    const registry = new NativeOverlayRegistry("session-a")
    const onAction = vi.fn()
    const versions: number[] = []
    const unsubscribe = registry.subscribe(() => versions.push(registry.revision))
    const close = registry.open(dialog, onAction)
    const before = registry.snapshot(theme)
    expect(before.surfaces).toEqual([dialog])
    expect(registry.dispatch({
      session: "session-a", revision: before.revision, surfaceId: "approval", actionId: "confirm",
    })).toBe(true)
    expect(onAction).toHaveBeenCalledWith("confirm")
    expect(registry.dispatch({
      session: "other-session", revision: before.revision, surfaceId: "approval", actionId: "confirm",
    })).toBe(false)
    expect(registry.dispatch({
      session: "session-a", revision: before.revision, surfaceId: "approval", actionId: "deny",
    })).toBe(false)
    registry.open({ ...dialog, title: "Changed" }, onAction)
    expect(registry.dispatch({
      session: "session-a", revision: before.revision, surfaceId: "approval", actionId: "confirm",
    })).toBe(false)
    close() // a stale cleanup cannot unregister the replacement
    expect(registry.surfaces[0]?.title).toBe("Changed")
    registry.dismiss("approval")
    expect(registry.surfaces).toHaveLength(0)
    expect(versions).toEqual([1, 2, 3])
    unsubscribe()
  })

  it("rejects forged option IDs, duplicate entries, oversized data and anchors", () => {
    const registry = new NativeOverlayRegistry("session-b")
    expect(() => registry.open({ ...dialog, id: "../evil" }, () => {})).toThrow()
    expect(() => registry.open({
      ...dialog, options: [{ id: "x", label: "X" }, { id: "x", label: "Y" }],
    }, () => {})).toThrow()
    expect(() => registry.open({
      ...dialog, kind: "menu", anchor: undefined,
    }, () => {})).toThrow()
    expect(() => validateNativeOverlayFrame({
      session: "session-b", revision: 0, theme,
      surfaces: [{ ...dialog, description: "x".repeat(33_000) }],
    })).toThrow()
  })

  it("preserves dismiss controls and ordered nested menu surfaces", () => {
    const registry = new NativeOverlayRegistry("session-c")
    const onDismiss = vi.fn()
    registry.open({ ...dialog, dismissible: false }, onDismiss)
    registry.open({
      id: "menu", kind: "menu", title: "Tools",
      anchor: { x: -20, y: 5, width: 30, height: 20 },
      options: [{ id: "refresh", label: "Refresh" }],
    }, vi.fn())
    expect(registry.surfaces.map((s) => s.id)).toEqual(["approval", "menu"])
    expect(registry.dispatch({
      session: "session-c", revision: registry.revision,
      surfaceId: "approval", actionId: "dismiss",
    })).toBe(false)
    expect(onDismiss).not.toHaveBeenCalled()
  })

  it("accepts bounded passive toasts and rejects forged levels or toast approvals", () => {
    const registry = new NativeOverlayRegistry("toast-session")
    const onAction = vi.fn()
    registry.open({
      id: "native-sonner-1", kind: "toast", title: "Synchronizing managed-agent state",
      toastLevel: "info", dismissible: true,
      options: [{ id: "action", label: "Details" }],
    }, onAction)
    const revision = registry.revision
    expect(registry.dispatch({
      session: registry.session, revision, surfaceId: "native-sonner-1",
      actionId: "action",
    })).toBe(true)
    expect(onAction).toHaveBeenCalledWith("action")
    expect(() => registry.open({
      id: "invalid-toast", kind: "toast", title: "Wrong type",
      toastLevel: "dialog" as "info",
    }, vi.fn())).toThrow()
    expect(() => registry.open({
      id: "sensitive-toast", kind: "toast", title: "Request",
      review: { requestId: "req", tool: "config", workspace: "ws" },
    }, vi.fn())).toThrow()
  })

  it("requires a non-interactive, measured anchor for passive tooltips", () => {
    const registry = new NativeOverlayRegistry("tooltip-session")
    const tooltip: NativeOverlaySurface = {
      id: "native-tooltip-1", kind: "tooltip", title: "OpenAI Workspace",
      anchor: { x: 54, y: 120, width: 132, height: 29 },
      dismissible: false,
    }
    registry.open(tooltip, vi.fn())
    expect(registry.snapshot(theme).surfaces).toEqual([tooltip])
    expect(() => registry.open({ ...tooltip, anchor: undefined }, vi.fn())).toThrow()
    expect(() => registry.open({ ...tooltip, dismissible: true }, vi.fn())).toThrow()
    expect(() => registry.open({ ...tooltip, options: [{ id: "accept", label: "Accept" }] }, vi.fn())).toThrow()
    expect(() => registry.open({ ...tooltip, anchor: { x: 54, y: 120, width: 0, height: 29 } }, vi.fn())).toThrow()
  })
})
