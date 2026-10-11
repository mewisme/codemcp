import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"

import { NativeOverlayPresentation } from "./native-overlay-root"
import type { NativeOverlayFrame } from "./native-overlay-model"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}))

const frame: NativeOverlayFrame = {
  session: "toast-session",
  revision: 5,
  theme: {
    scheme: "dark",
    mode: "canvas",
    surfaceBlur: 40,
    surfaceTransparency: 20,
    reducedMotion: true,
  },
  surfaces: [
    {
      id: "toast-sync",
      kind: "toast",
      title: "Synchronizing native managed-agent state",
      description: "OpenAI Workspace",
      toastLevel: "info",
      dismissible: true,
      options: [{ id: "retry", label: "Retry" }],
    },
    {
      id: "toast-error",
      kind: "toast",
      title: "Runtime disconnected",
      toastLevel: "error",
      dismissible: false,
    },
  ],
}

describe("native overlay toast renderer", () => {
  afterEach(() => {
    document.body.removeAttribute("data-desktop-canvas-shell")
    document.documentElement.classList.remove("dark")
  })

  it("renders an interactive native toast stack and returns only bounded IDs", async () => {
    const user = userEvent.setup()
    const action = vi.fn()
    const { unmount } = render(
      <NativeOverlayPresentation frame={frame} onAction={action} />
    )
    expect(screen.getByText("Synchronizing native managed-agent state")).toBeInTheDocument()
    expect(screen.getByText("Runtime disconnected")).toBeInTheDocument()
    expect(document.querySelectorAll("[data-native-overlay-hit]")).toHaveLength(2)
    expect(screen.getByRole("alert")).toHaveAttribute("data-native-toast", "error")
    expect(screen.getAllByRole("button", { name: "Dismiss notification" })).toHaveLength(1)
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(action).toHaveBeenCalledWith({
      session: "toast-session", revision: 5,
      surfaceId: "toast-sync", actionId: "retry",
    })
    await user.click(screen.getByRole("button", { name: "Dismiss notification" }))
    expect(action).toHaveBeenCalledWith({
      session: "toast-session", revision: 5,
      surfaceId: "toast-sync", actionId: "dismiss",
    })
    unmount()
    expect(document.querySelector("[data-native-toast-stack]")).toBeNull()
  })

  it("keeps approval content above coexisting native notifications", () => {
    const action = vi.fn()
    const { unmount } = render(
      <NativeOverlayPresentation
        frame={{
          ...frame,
          revision: 6,
          surfaces: [
            ...frame.surfaces,
            {
              id: "approval-dialog",
              kind: "dialog",
              title: "Approve request",
              options: [{ id: "approve", label: "Approve" }],
            },
          ],
        }}
        onAction={action}
      />
    )
    expect(screen.getByText("Approve request")).toBeInTheDocument()
    expect(screen.getByText("Synchronizing native managed-agent state")).toBeInTheDocument()
    expect(document.querySelectorAll("[data-native-overlay-hit]")).toHaveLength(3)
    expect(document.querySelector("[data-native-toast-stack]")).toHaveClass("z-40")
    unmount()
  })

  it("paints a passive native tooltip at the original Radix measured position", () => {
    const { unmount } = render(
      <NativeOverlayPresentation
        frame={{
          ...frame,
          revision: 7,
          surfaces: [
            ...frame.surfaces,
            {
              id: "native-tooltip-sidebar", kind: "tooltip",
              title: "Connections", dismissible: false,
              anchor: { x: 57, y: 202, width: 106, height: 28 },
            },
          ],
        }}
        onAction={vi.fn()}
      />
    )
    const label = screen.getByRole("tooltip", { name: "Connections" })
    expect(label).toHaveAttribute("data-native-overlay-surface-id", "native-tooltip-sidebar")
    expect(label).toHaveStyle({ left: "57px", top: "202px", width: "106px" })
    expect(label).toHaveClass("pointer-events-none")
    expect(screen.getByText("Synchronizing native managed-agent state")).toBeInTheDocument()
    expect(document.querySelectorAll("[data-native-overlay-hit]")).toHaveLength(3)
    unmount()
  })
})
