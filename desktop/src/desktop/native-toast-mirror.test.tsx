import { act, render, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ToastT } from "sonner"

import { DesktopNativeToastMirror, nativeToastSurface } from "./native-toast-mirror"

const mock = vi.hoisted(() => ({
  toasts: [] as unknown[],
  presented: [] as string[],
  handlers: new Map<string, (action: string) => void>(),
  opened: vi.fn(),
  stopped: vi.fn(),
  dismiss: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: { dismiss: mock.dismiss },
  useSonner: () => ({ toasts: mock.toasts }),
}))
vi.mock("./native-overlay-provider", () => ({
  useNativeOverlay: () => ({
    open: mock.opened,
    presentedIds: mock.presented,
  }),
}))

const info = {
  id: "desktop-openai-state",
  title: "Synchronizing native managed-agent state with the active runtime.",
  type: "info",
  duration: Infinity,
} satisfies ToastT

describe("native Sonner notification bridge", () => {
  beforeEach(() => {
    document.body.removeAttribute("data-native-sonner-mirrored")
    mock.toasts = []
    mock.presented = []
    mock.handlers.clear()
    mock.opened.mockReset().mockImplementation((surface: { id: string }, onAction: (action: string) => void) => {
      mock.handlers.set(surface.id, onAction)
      return mock.stopped
    })
    mock.stopped.mockClear()
    mock.dismiss.mockClear()
  })

  it("mirrors the managed-agent sync toast, awaiting native render before hiding Sonner", async () => {
    mock.toasts = [info]
    const { rerender } = render(<DesktopNativeToastMirror active />)
    await waitFor(() => expect(mock.opened).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "native-sonner-1",
        kind: "toast",
        title: info.title,
        toastLevel: "info",
      }),
      expect.any(Function)
    ))
    expect(document.body).not.toHaveAttribute("data-native-sonner-mirrored")
    mock.presented = ["native-sonner-1"]
    rerender(<DesktopNativeToastMirror active />)
    expect(document.body).toHaveAttribute("data-native-sonner-mirrored")
    await act(async () => mock.handlers.get("native-sonner-1")?.("dismiss"))
    expect(mock.dismiss).toHaveBeenCalledWith(info.id)
    rerender(<DesktopNativeToastMirror active={false} />)
    expect(mock.stopped).toHaveBeenCalled()
    expect(document.body).not.toHaveAttribute("data-native-sonner-mirrored")
  })

  it("preserves trusted action handlers and fails open for custom JSX notices", async () => {
    const callback = vi.fn()
    mock.toasts = [
      {
        id: 10, title: "Runtime disconnected", type: "warning",
        action: { label: "Retry", onClick: callback },
      } satisfies ToastT,
      { id: 11, title: <strong>Sensitive JSX</strong> },
    ]
    const { rerender } = render(<DesktopNativeToastMirror active />)
    expect(mock.opened).toHaveBeenCalledTimes(1)
    expect(document.body).not.toHaveAttribute("data-native-sonner-mirrored")
    const nativeId = (mock.opened.mock.calls[0][0] as { id: string }).id
    await act(async () => mock.handlers.get(nativeId)?.("action"))
    expect(callback).toHaveBeenCalledOnce()
    expect(mock.dismiss).toHaveBeenCalledWith(10)
    mock.toasts = []
    rerender(<DesktopNativeToastMirror active />)
    expect(mock.stopped).toHaveBeenCalled()
  })

  it("rejects nontextual actions without forwarding executable callbacks", () => {
    expect(nativeToastSurface({
      id: "complex", title: "Action",
      action: { label: "Run", onClick: (_event) => { void _event } },
    }, "native-sonner-3")).toBeNull()
    expect(nativeToastSurface({
      id: "large", title: "X".repeat(500), type: "error",
    }, "native-sonner-4")).toMatchObject({
      title: "X".repeat(250), toastLevel: "error",
    })
    expect(new TextEncoder().encode(nativeToastSurface({
      id: "vi", title: "Đang đồng bộ trạng thái của agent".repeat(30),
    }, "native-sonner-5")!.title).length).toBeLessThanOrEqual(250)
  })
})
