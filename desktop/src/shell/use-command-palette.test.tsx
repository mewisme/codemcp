import { act, renderHook } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { useDesktopCommandPalette } from "./use-command-palette"

describe("Desktop command palette shell shortcuts", () => {
  it("toggles from Ctrl+K and Meta+K and prevents browser handling", () => {
    const { result, unmount } = renderHook(() => useDesktopCommandPalette())
    expect(result.current.commandOpen).toBe(false)

    const ctrl = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      cancelable: true,
      bubbles: true,
    })
    act(() => window.dispatchEvent(ctrl))
    expect(ctrl.defaultPrevented).toBe(true)
    expect(result.current.commandOpen).toBe(true)

    act(() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "K", metaKey: true })
      )
    )
    expect(result.current.commandOpen).toBe(false)
    unmount()
  })

  it("opens from the titlebar event and releases the window listeners on unmount", () => {
    const { result, unmount } = renderHook(() => useDesktopCommandPalette())
    act(() => window.dispatchEvent(new Event("desktop:open-command")))
    expect(result.current.commandOpen).toBe(true)
    unmount()

    const next = renderHook(() => useDesktopCommandPalette())
    act(() => window.dispatchEvent(new Event("desktop:open-command")))
    expect(next.result.current.commandOpen).toBe(true)
    next.unmount()
  })
})
