import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { PressTracker } from "../press"
import { toastAdapter } from "./toast"

describe("Keyframery toast cut", () => {
  beforeEach(() => {
    document.documentElement.setAttribute("data-kf", "")
    document.documentElement.removeAttribute("data-kf-toast")
  })

  afterEach(() => {
    document.documentElement.removeAttribute("data-kf")
    document.documentElement.removeAttribute("data-kf-toast")
    document.body.replaceChildren()
  })

  it.each([
    ["Sonner", "data-sonner-toast"],
    ["shadcn", "data-slot"],
  ])("preserves the measured height of a %s toast", (_name, attribute) => {
    const trigger = document.createElement("button")
    document.body.append(trigger)
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 20,
      width: 30,
      height: 20,
    } as DOMRect)

    const toast = document.createElement("li")
    toast.setAttribute(attribute, attribute === "data-slot" ? "toast" : "")
    vi.spyOn(toast, "getBoundingClientRect").mockReturnValue({
      left: 200,
      top: 100,
      width: 350,
      height: 72,
    } as DOMRect)

    const animate = vi.fn()
    toast.animate = animate as unknown as HTMLElement["animate"]
    const press: PressTracker = {
      last: () => ({
        el: trigger,
        rect: trigger.getBoundingClientRect(),
        t: 0,
        kind: "pointer",
      }),
      onPress: () => () => {},
      dispose: () => {},
    }

    toastAdapter(press).added?.(toast, toast)

    expect(animate).toHaveBeenCalledWith(
      [
        { translate: "-350px -106px", filter: "blur(6px)" },
        { translate: "0 0", filter: "blur(0)" },
      ],
      expect.objectContaining({ duration: 480 })
    )
    // Sonner caches getBoundingClientRect().height before its hover expansion.
    // A scale or transform on the toast itself would corrupt that measurement.
    const frames = animate.mock.calls[0][0] as Keyframe[]
    expect(
      frames.every((frame) => !("scale" in frame) && !("transform" in frame))
    ).toBe(true)
  })

  it("does not animate a toast when toast cuts are disabled", () => {
    document.documentElement.setAttribute("data-kf-toast", "none")
    const toast = document.createElement("li")
    toast.setAttribute("data-sonner-toast", "")
    const animate = vi.fn()
    toast.animate = animate as unknown as HTMLElement["animate"]

    toastAdapter({
      last: () => null,
      onPress: () => () => {},
      dispose: () => {},
    }).added?.(toast, toast)

    expect(animate).not.toHaveBeenCalled()
  })
})
