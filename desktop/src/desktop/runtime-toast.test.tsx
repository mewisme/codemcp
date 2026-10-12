import { render } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"

import type { DesktopConnectionSnapshot } from "@/desktop/native/runtime"
import { DesktopRuntimeToast } from "./runtime-toast"

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
  },
}))

const connection = {
  phase: "disconnected",
  control_connected: false,
  stream_connected: false,
  reconnect_attempt: 0,
  runtime_replacements: 0,
} as DesktopConnectionSnapshot

describe("DesktopRuntimeToast", () => {
  beforeEach(() => vi.clearAllMocks())

  it("shows one actionable disconnected toast and dismisses it on recovery", () => {
    const refresh = vi.fn()
    const navigate = vi.fn()
    const props = {
      error: "",
      target: null,
      connection,
      onRefresh: refresh,
      onNavigate: navigate,
    }
    const { rerender } = render(
      <DesktopRuntimeToast {...props} phase="disconnected" />
    )

    expect(toast.warning).toHaveBeenCalledWith(
      "Desktop is not attached to a runtime target.",
      expect.objectContaining({
        id: "desktop-runtime-recovery",
        duration: Infinity,
        action: expect.objectContaining({ label: "Retry" }),
      })
    )
    const action = vi.mocked(toast.warning).mock.calls[0][1]?.action as
      { onClick: (event: unknown) => void } | undefined
    expect(action).toBeDefined()
    action?.onClick({})
    expect(refresh).toHaveBeenCalledOnce()

    rerender(<DesktopRuntimeToast {...props} phase="disconnected" />)
    expect(toast.warning).toHaveBeenCalledTimes(1)

    rerender(
      <DesktopRuntimeToast
        {...props}
        phase="connected"
        connection={{ ...connection, phase: "connected" }}
      />
    )
    expect(toast.dismiss).toHaveBeenCalledWith("desktop-runtime-recovery")
  })

  it("routes an incompatible runtime to details with an error toast", () => {
    const navigate = vi.fn()
    render(
      <DesktopRuntimeToast
        phase="degraded"
        error=""
        target={null}
        connection={{ ...connection, reason: "incompatible_protocol" }}
        onRefresh={vi.fn()}
        onNavigate={navigate}
      />
    )
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining("incompatible"),
      expect.objectContaining({ id: "desktop-runtime-recovery" })
    )
  })
})
