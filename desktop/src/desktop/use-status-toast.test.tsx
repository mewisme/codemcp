import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"

import { useStatusToast } from "./use-status-toast"

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    dismiss: vi.fn(),
  },
}))

describe("useStatusToast", () => {
  beforeEach(() => vi.clearAllMocks())

  it("does not emit a duplicate toast for rerenders with an unchanged status", () => {
    const { rerender, unmount } = renderHook(
      ({ message }) =>
        useStatusToast({ id: "list-error", level: "error", message }),
      { initialProps: { message: "Request failed" } }
    )

    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith(
      "Request failed",
      expect.objectContaining({ id: "list-error", duration: Infinity })
    )
    rerender({ message: "Request failed" })
    expect(toast.error).toHaveBeenCalledTimes(1)

    rerender({ message: "" })
    expect(toast.dismiss).toHaveBeenCalledWith("list-error")
    unmount()
  })

  it("uses the latest action without reopening the toast", () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = renderHook(
      ({ onClick }) =>
        useStatusToast({
          id: "retry-toast",
          message: "Not connected",
          action: { label: "Retry", onClick },
        }),
      { initialProps: { onClick: first } }
    )
    const action = vi.mocked(toast.error).mock.calls[0][1]?.action as
      { onClick: () => void } | undefined
    rerender({ onClick: second })

    expect(toast.error).toHaveBeenCalledTimes(1)
    action?.onClick()
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledOnce()
  })

  it("suppresses a toast while an equivalent surface is presented and restores it when that surface leaves", () => {
    const { rerender } = renderHook(
      ({ represented }) =>
        useStatusToast({
          id: "diagnostics",
          message: "Diagnostics unavailable",
          represented,
        }),
      { initialProps: { represented: false } }
    )
    expect(toast.error).toHaveBeenCalledTimes(1)

    rerender({ represented: true })
    expect(toast.dismiss).toHaveBeenCalledWith("diagnostics")
    expect(toast.error).toHaveBeenCalledTimes(1)

    rerender({ represented: false })
    expect(toast.error).toHaveBeenCalledTimes(2)
  })

  it("does not emit a notification on mount when equivalent information is already shown", () => {
    renderHook(() =>
      useStatusToast({
        id: "modal",
        message: "Action required",
        represented: true,
      })
    )
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.dismiss).toHaveBeenCalledWith("modal")
  })
})
