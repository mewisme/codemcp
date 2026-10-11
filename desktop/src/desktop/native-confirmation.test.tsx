import { act, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { DesktopNativeOverlayProvider } from "./native-overlay-provider"
import { DesktopNativeConfirmation } from "./native-confirmation"
import { NATIVE_OVERLAY_EVENTS, type NativeOverlayFrame } from "./native-overlay-model"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => {
    void _command
    void _args
    return undefined
  }),
  callbacks: new Map<string, (value: { payload: unknown }) => void>(),
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }))
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, callback: (value: { payload: unknown }) => void) => {
    mocks.callbacks.set(event, callback)
    return () => { mocks.callbacks.delete(event) }
  }),
}))
vi.mock("@/components/layout/theme-provider", () => ({
  useTheme: () => ({ theme: "light" }),
}))
vi.mock("./presentation/state", () => ({
  useDesktopPresentation: () => ({
    preferences: { mode: "standard", surfaceBlur: 10, surfaceTransparency: 0 },
    reducedMotion: false,
  }),
}))

describe("native global confirmation", () => {
  beforeEach(() => {
    mocks.invoke.mockReset().mockImplementation(async (command) =>
      command === "desktop_overlay_host_status"
        ? { availability: "available", prepared: false }
        : undefined
    )
    mocks.callbacks.clear()
  })

  it("keeps the shell unobscured until native ack and dispatches actions only in the shell", async () => {
    const confirm = vi.fn()
    const close = vi.fn()
    render(
      <DesktopNativeOverlayProvider>
        <DesktopNativeConfirmation
          id="quit"
          open
          onOpenChange={close}
          title="Quit CodeMCP Desktop?"
          description="The runtime remains running."
          cancelLabel="Stay"
          confirmLabel="Quit"
          destructive
          onConfirm={confirm}
        />
      </DesktopNativeOverlayProvider>
    )
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_prepare"))
    await act(async () => {
      mocks.callbacks.get(NATIVE_OVERLAY_EVENTS.ready)?.({ payload: null })
    })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(
      "desktop_overlay_host_present", expect.anything()
    ))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    const call = mocks.invoke.mock.calls.filter(([command]) => command === "desktop_overlay_host_present").at(-1)
    const frame = (call![1] as { frame: NativeOverlayFrame }).frame
    expect(frame.surfaces[0]?.options?.find((option) => option.id === "confirm")?.destructive).toBe(true)
    await act(async () => {
      mocks.callbacks.get(NATIVE_OVERLAY_EVENTS.action)?.({
        payload: {
          session: frame.session,
          revision: frame.revision,
          surfaceId: frame.surfaces[0]!.id,
          actionId: "confirm",
        },
      })
    })
    expect(confirm).toHaveBeenCalledOnce()
    await act(async () => {
      mocks.callbacks.get(NATIVE_OVERLAY_EVENTS.action)?.({
        payload: {
          session: frame.session,
          revision: frame.revision,
          surfaceId: frame.surfaces[0]!.id,
          actionId: "cancel",
        },
      })
    })
    expect(close).toHaveBeenCalledWith(false)
  })

  it("preserves the existing AlertDialog when native overlays are unsupported", async () => {
    mocks.invoke.mockImplementation(async (command) =>
      command === "desktop_overlay_host_status"
        ? { availability: "unsupported", prepared: false }
        : undefined
    )
    const confirm = vi.fn()
    render(
      <DesktopNativeOverlayProvider>
        <DesktopNativeConfirmation
          id="quit" open onOpenChange={() => {}}
          title="Quit CodeMCP Desktop?"
          description="Go runtime stays running."
          confirmLabel="Quit"
          onConfirm={confirm}
        />
      </DesktopNativeOverlayProvider>
    )
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument()
    screen.getByRole("button", { name: "Quit" }).click()
    expect(confirm).toHaveBeenCalledOnce()
    expect(mocks.invoke).not.toHaveBeenCalledWith("desktop_overlay_host_prepare")
  })
})
