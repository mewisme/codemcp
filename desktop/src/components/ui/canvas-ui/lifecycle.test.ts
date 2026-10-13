import { describe, expect, it, vi } from "vitest"

import { disposeCanvasInstance } from "./lifecycle"

describe("Canvas instance disposal", () => {
  it("destroys the owned instance only once across repeated effect cleanup", () => {
    const instance = { destroy: vi.fn() }
    const ref: { current: typeof instance | null } = { current: instance }
    disposeCanvasInstance(ref)
    disposeCanvasInstance(ref)
    expect(instance.destroy).toHaveBeenCalledTimes(1)
    expect(ref.current).toBeNull()
  })

  it("detaches before destroy so reentrant cleanup is safe", () => {
    const ref: { current: { destroy(): void } | null } = { current: null }
    const destroy = vi.fn(() => disposeCanvasInstance(ref))
    ref.current = { destroy }
    disposeCanvasInstance(ref)
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(ref.current).toBeNull()
  })

  it("disposes a replacement instance independently", () => {
    const first = { destroy: vi.fn() }
    const second = { destroy: vi.fn() }
    const ref: { current: typeof first | null } = { current: first }
    disposeCanvasInstance(ref)
    ref.current = second
    disposeCanvasInstance(ref)
    expect(first.destroy).toHaveBeenCalledOnce()
    expect(second.destroy).toHaveBeenCalledOnce()
  })
})
