import { act, renderHook, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import {
  useDesktopNativeNavigation,
  type DesktopNavigationOptions,
} from "./navigation"
import type { DesktopNavigationIntent } from "@/desktop/native/navigation"

function harness(initial: DesktopNavigationIntent | null) {
  let notify: (intent: DesktopNavigationIntent) => void = () => {}
  const close = vi.fn()
  const subscribe = vi.fn(
    async (receive: (intent: DesktopNavigationIntent) => void) => {
      notify = receive
      return close
    }
  )
  const take = vi.fn().mockResolvedValue(initial)
  const navigate = vi.fn()
  const selectTarget = vi.fn().mockResolvedValue(true)
  const options: DesktopNavigationOptions = {
    ready: false,
    targets: [],
    activeTargetId: "target_one",
    selectTarget,
    navigate,
    take,
    subscribe,
  }
  return {
    options,
    receive: (intent: DesktopNavigationIntent) => notify(intent),
    navigate,
    selectTarget,
    take,
    subscribe,
    close,
  }
}

describe("native Desktop navigation", () => {
  it("queues cold-start links until discovery then switches the exact runtime once", async () => {
    const deepLink: DesktopNavigationIntent = {
      navigation_id: 8,
      route: "/approvals",
      target_id: "target_two",
      workspace_id: "ws_alpha",
      resource_id: "req_one",
    }
    const fixture = harness(deepLink)
    const view = renderHook(
      (props: DesktopNavigationOptions) => useDesktopNativeNavigation(props),
      { initialProps: fixture.options }
    )
    await waitFor(() => expect(fixture.take).toHaveBeenCalledOnce())
    expect(fixture.selectTarget).not.toHaveBeenCalled()
    view.rerender({
      ...fixture.options,
      ready: true,
      targets: [{ target_id: "target_one" }, { target_id: "target_two" }],
    })
    await waitFor(() => {
      expect(fixture.selectTarget).toHaveBeenCalledExactlyOnceWith("target_two")
      expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith(
        "/approvals?workspace_id=ws_alpha&resource_id=req_one"
      )
    })
    act(() => fixture.receive(deepLink))
    expect(fixture.navigate).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(fixture.close).toHaveBeenCalledOnce()
  })

  it("does not navigate into a different target when native activation fails", async () => {
    const fixture = harness({
      navigation_id: 10,
      route: "/agents",
      target_id: "target_other",
      resource_id: "agent_one",
    })
    fixture.selectTarget.mockResolvedValue(false)
    renderHook(() =>
      useDesktopNativeNavigation({
        ...fixture.options,
        ready: true,
        targets: [{ target_id: "target_other" }],
      })
    )
    await waitFor(() => expect(fixture.selectTarget).toHaveBeenCalledOnce())
    expect(fixture.navigate).not.toHaveBeenCalled()
  })

  it("rejects unsupported routes and ignores duplicate notification events", async () => {
    const fixture = harness(null)
    const view = renderHook(() =>
      useDesktopNativeNavigation({
        ...fixture.options,
        ready: true,
        targets: [{ target_id: "target_one" }],
      })
    )
    await waitFor(() => expect(fixture.subscribe).toHaveBeenCalledOnce())
    act(() =>
      fixture.receive({ navigation_id: 2, route: "/advanced" as "/agents" })
    )
    expect(fixture.navigate).not.toHaveBeenCalled()
    act(() => fixture.receive({ navigation_id: 3, route: "/activity" }))
    await waitFor(() =>
      expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith("/activity")
    )
    act(() => fixture.receive({ navigation_id: 3, route: "/activity" }))
    expect(fixture.navigate).toHaveBeenCalledTimes(1)
    view.unmount()
  })
})
