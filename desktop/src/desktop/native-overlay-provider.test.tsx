import { act, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useState } from "react"

import { DesktopNativeOverlayProvider, useNativeOverlay } from "./native-overlay-provider"
import { NATIVE_OVERLAY_EVENTS } from "./native-overlay-model"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => {
    void _command
    void _args
    return undefined
  }),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }))
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, fn: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(name, fn)
    return () => { mocks.listeners.delete(name) }
  }),
}))
vi.mock("@/components/layout/theme-provider", () => ({
  useTheme: () => ({ theme: "dark" }),
}))
vi.mock("./presentation/state", () => ({
  useDesktopPresentation: () => ({
    preferences: {
      mode: "canvas", surfaceTransparency: 24, surfaceBlur: 50,
    },
    reducedMotion: true,
  }),
}))

function Consumer({ onAction }: { onAction: (value: string) => void }) {
  const { open, available, failed, supported } = useNativeOverlay()
  const [dispose, setDispose] = useState<(() => void) | null>(null)
  return (
    <div>
      <output data-testid="overlay-available">{available ? "available" : "pending"}</output>
      <output data-testid="overlay-failed">{failed ? "failed" : "healthy"}</output>
      <output data-testid="overlay-supported">{String(supported)}</output>
      <button
        onClick={() => {
          const stop = open({
            id: "sample",
            kind: "dialog",
            title: "Native preview",
            options: [{ id: "confirm", label: "Confirm" }],
          }, onAction)
          setDispose(() => stop)
        }}
      >Open</button>
      <button onClick={() => dispose?.()}>Close</button>
    </div>
  )
}

describe("native overlay shell provider", () => {
  beforeEach(() => {
    mocks.listeners.clear()
    mocks.invoke.mockClear()
    mocks.invoke.mockImplementation(async (command) =>
      command === "desktop_overlay_host_status"
        ? { availability: "available", prepared: false }
        : undefined
    )
  })

  it("prepares lazily, fences actions and mirrors Canvas/dark appearance", async () => {
    const onAction = vi.fn()
    render(
      <DesktopNativeOverlayProvider>
        <Consumer onAction={onAction} />
      </DesktopNativeOverlayProvider>
    )
    await waitFor(() => {
      expect(mocks.listeners.has(NATIVE_OVERLAY_EVENTS.ready)).toBe(true)
      expect(mocks.listeners.has(NATIVE_OVERLAY_EVENTS.action)).toBe(true)
    })
    expect(mocks.invoke).not.toHaveBeenCalledWith("desktop_overlay_host_prepare")

    await act(async () => { screen.getByRole("button", { name: "Open" }).click() })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_prepare"))

    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.ready)?.({ payload: null })
    })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(
      "desktop_overlay_host_present",
      expect.objectContaining({
        frame: expect.objectContaining({
          surfaces: [expect.objectContaining({ title: "Native preview" })],
          theme: {
            scheme: "dark", mode: "canvas", surfaceTransparency: 24,
            surfaceBlur: 50, reducedMotion: true,
          },
        }),
      })
    ))
    const calls = mocks.invoke.mock.calls.filter((call) => call[0] === "desktop_overlay_host_present")
    const snapshot = (calls[calls.length - 1]![1] as {
      frame: { session: string; revision: number }
    }).frame
    // Tauri eval() resolving does not prove the Radix portal was rendered.
    expect(screen.getByTestId("overlay-available").textContent).toBe("pending")
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.rendered)?.({
        payload: {
          session: snapshot.session, revision: snapshot.revision,
          surfaceIds: ["sample"],
        },
      })
    })
    expect(screen.getByTestId("overlay-available").textContent).toBe("available")
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.action)?.({
        payload: {
          session: snapshot.session, revision: snapshot.revision,
          surfaceId: "sample", actionId: "confirm",
        },
      })
    })
    expect(onAction).toHaveBeenCalledWith("confirm")
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.action)?.({
        payload: {
          session: "another-session", revision: snapshot.revision,
          surfaceId: "sample", actionId: "confirm",
        },
      })
    })
    expect(onAction).toHaveBeenCalledTimes(1)

    await act(async () => { screen.getByRole("button", { name: "Close" }).click() })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_dismiss"))
  })

  it("does not deadlock the publication queue when native present never resolves", async () => {
    mocks.invoke.mockImplementation(async (command) => {
      if (command === "desktop_overlay_host_status") {
        return { availability: "available", prepared: false }
      }
      if (command === "desktop_overlay_host_present") {
        return new Promise<never>(() => {})
      }
      return undefined
    })
    render(
      <DesktopNativeOverlayProvider>
        <Consumer onAction={vi.fn()} />
      </DesktopNativeOverlayProvider>
    )
    await waitFor(() => expect(mocks.listeners.has(NATIVE_OVERLAY_EVENTS.ready)).toBe(true))
    await act(async () => { screen.getByRole("button", { name: "Open" }).click() })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_prepare"))
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.ready)?.({ payload: null })
    })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(
      "desktop_overlay_host_present", expect.anything()
    ))
    // Timed-out IPC must not hold the queue or silently hide the trusted
    // shadcn fallback while the native window is unresponsive.
    await waitFor(
      () => expect(screen.getByTestId("overlay-failed")).toHaveTextContent("failed"),
      { timeout: 4000 }
    )
    expect(screen.getByTestId("overlay-supported")).toHaveTextContent("false")
    expect(screen.getByTestId("overlay-available")).toHaveTextContent("pending")
    await act(async () => { screen.getByRole("button", { name: "Close" }).click() })
    expect(mocks.invoke.mock.calls.filter(([name]) => name === "desktop_overlay_host_present")).toHaveLength(1)
  })
})
