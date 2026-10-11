import { act, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { ApprovalRequest } from "@/lib/api-types"
import { DesktopNativeOverlayProvider } from "./native-overlay-provider"
import { DesktopApprovalAttention } from "./approval-attention"
import { NATIVE_OVERLAY_EVENTS, type NativeOverlayFrame } from "./native-overlay-model"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(async (_command: string, _params?: unknown): Promise<unknown> => {
    void _command
    void _params
    return undefined
  }),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  list: vi.fn(),
  resolve: vi.fn(),
  focus: vi.fn(async () => true),
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }))
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, callback: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(event, callback)
    return () => { mocks.listeners.delete(event) }
  }),
}))
vi.mock("@/components/layout/theme-provider", () => ({
  useTheme: () => ({ theme: "dark" }),
}))
vi.mock("./presentation/state", () => ({
  useDesktopPresentation: () => ({
    preferences: { mode: "standard", surfaceBlur: 50, surfaceTransparency: 24 },
    reducedMotion: false,
  }),
}))
vi.mock("./operator/client", () => ({
  listOperatorRequests: mocks.list,
  resolveOperatorRequest: mocks.resolve,
}))
vi.mock("@/lib/desktop-approval-notification", () => ({
  focusDesktopForApproval: mocks.focus,
}))
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn() },
}))

const request = {
  id: "req_native",
  status: "pending",
  workspace_id: "ws_test",
  target_tool: "config_set",
  title: "Confirm settings update",
  arguments: { secret: "do-not-transfer", value: "sensitive-argument" },
  command: "do-not-transfer-command",
  source: "tunnel",
  created_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 60_000).toISOString(),
} satisfies ApprovalRequest

function Harness({
  targetId = "target_a",
  runId = "run_a",
  onReview = vi.fn(),
}: {
  targetId?: string
  runId?: string
  onReview?: (workspace: string, id: string) => void
}) {
  return (
    <DesktopNativeOverlayProvider>
      <TooltipProvider>
        <DesktopApprovalAttention
          connected
          targetId={targetId}
          runId={runId}
          generation={5}
          onOpenChange={() => {}}
          onReview={onReview}
        />
      </TooltipProvider>
    </DesktopNativeOverlayProvider>
  )
}

function latestFrame(): NativeOverlayFrame {
  const calls = mocks.invoke.mock.calls.filter(([name]) => name === "desktop_overlay_host_present")
  expect(calls.length).toBeGreaterThan(0)
  return (calls[calls.length - 1]![1] as { frame: NativeOverlayFrame }).frame
}

describe("native approval migration", () => {
  beforeEach(() => {
    mocks.invoke.mockReset().mockImplementation(async (command) =>
      command === "desktop_overlay_host_status"
        ? { availability: "available", prepared: false }
        : undefined
    )
    mocks.listeners.clear()
    mocks.list.mockReset().mockResolvedValue([request])
    mocks.resolve.mockReset().mockResolvedValue(undefined)
    mocks.focus.mockClear()
  })
  afterEach(() => vi.restoreAllMocks())

  it("keeps native WebViews uncovered while starting, then presents safe metadata and resolves through Go", async () => {
    const { rerender } = render(<Harness />)
    // A supported native host must not flash the DOM dialog and hide the
    // authenticated ChatGPT WebView while the overlay is being prepared.
    expect(screen.queryByText("Confirm settings update")).not.toBeInTheDocument()
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_prepare"))
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.ready)?.({ payload: null })
    })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(
      "desktop_overlay_host_present", expect.anything()
    ))
    const frame = latestFrame()
    expect(frame.surfaces).toHaveLength(1)
    expect(frame.surfaces[0]?.review).toMatchObject({
      requestId: "req_native", workspace: "ws_test", tool: "config_set",
    })
    const serialized = JSON.stringify(frame)
    expect(serialized).not.toContain("do-not-transfer")
    expect(serialized).not.toContain("sensitive-argument")
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.rendered)?.({
        payload: {
          session: frame.session, revision: frame.revision,
          surfaceIds: frame.surfaces.map((surface) => surface.id),
        },
      })
    })
    await waitFor(() => {
      expect(screen.queryByRole("tab", { name: "Request" })).not.toBeInTheDocument()
    })

    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.action)?.({
        payload: {
          session: frame.session,
          revision: frame.revision,
          surfaceId: frame.surfaces[0]!.id,
          actionId: "approve",
        },
      })
    })
    await waitFor(() => expect(mocks.resolve).toHaveBeenCalledWith(
      "target_a", "req_native", "approve", "", { generation: 5, runId: "run_a" }
    ))
    rerender(<Harness />)
  })

  it("ignores stale actions after a runtime switch even when request IDs are reused", async () => {
    mocks.list.mockImplementation(async (target: string) =>
      target === "target_a"
        ? [request]
        : [{ ...request, target_tool: "run_command" }]
    )
    const { rerender } = render(<Harness />)
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_prepare"))
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.ready)?.({ payload: null })
    })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(
      "desktop_overlay_host_present", expect.anything()
    ))
    const old = latestFrame()
    rerender(<Harness targetId="target_b" runId="run_b" />)
    await waitFor(() => {
      expect(latestFrame().surfaces[0]?.id).not.toBe(old.surfaces[0]?.id)
    })
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.action)?.({
        payload: {
          session: old.session, revision: old.revision,
          surfaceId: old.surfaces[0]!.id, actionId: "approve",
        },
      })
    })
    expect(mocks.resolve).not.toHaveBeenCalled()
  })

  it("keeps native approval dismissible while its decision has not returned", async () => {
    mocks.resolve.mockImplementation(() => new Promise(() => {}))
    render(<Harness />)
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_prepare"))
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.ready)?.({ payload: null })
    })
    await waitFor(() => expect(latestFrame().surfaces).toHaveLength(1))
    const frame = latestFrame()
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.action)?.({
        payload: {
          session: frame.session, revision: frame.revision,
          surfaceId: frame.surfaces[0]!.id, actionId: "approve",
        },
      })
    })
    await waitFor(() => expect(latestFrame().surfaces[0]?.options?.find((o) => o.id === "approve")?.disabled).toBe(true))
    const busyFrame = latestFrame()
    expect(busyFrame.surfaces[0]?.dismissible).toBe(true)
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.action)?.({
        payload: {
          session: busyFrame.session, revision: busyFrame.revision,
          surfaceId: busyFrame.surfaces[0]!.id, actionId: "dismiss",
        },
      })
    })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_dismiss"))
  })

  it("opens the authenticated full request from the native review action", async () => {
    const onReview = vi.fn()
    render(<Harness onReview={onReview} />)
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_prepare"))
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.ready)?.({ payload: null })
    })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith(
      "desktop_overlay_host_present", expect.anything()
    ))
    const frame = latestFrame()
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.action)?.({
        payload: {
          session: frame.session, revision: frame.revision,
          surfaceId: frame.surfaces[0]!.id, actionId: "review",
        },
      })
    })
    expect(onReview).toHaveBeenCalledWith("ws_test", "req_native")
    expect(mocks.resolve).not.toHaveBeenCalled()
  })

  it("keeps complete arguments in the trusted shadcn fallback on unsupported hosts", async () => {
    mocks.invoke.mockImplementation(async (command) =>
      command === "desktop_overlay_host_status"
        ? { availability: "unsupported", prepared: false }
        : undefined
    )
    render(<Harness />)
    expect(await screen.findByText("Confirm settings update")).toBeInTheDocument()
    expect(screen.getByText(/do-not-transfer/)).toBeInTheDocument()
    expect(mocks.invoke).not.toHaveBeenCalledWith("desktop_overlay_host_prepare")
  })

  it("still detects approvals during a connected-but-unbound runtime session", async () => {
    render(<Harness runId="" />)
    await waitFor(() => expect(mocks.list).toHaveBeenCalledWith(
      "target_a", { generation: 5, runId: undefined }
    ))
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_prepare")
    )
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.ready)?.({ payload: null })
    })
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_present", expect.anything())
    )
    const frame = latestFrame()
    expect(frame.surfaces[0]?.options?.find((option) => option.id === "approve")?.disabled).toBe(true)
    expect(frame.surfaces[0]?.options?.find((option) => option.id === "deny")?.disabled).toBe(true)
    expect(frame.surfaces[0]?.options?.find((option) => option.id === "review")?.disabled).toBeUndefined()
    expect(mocks.resolve).not.toHaveBeenCalled()
  })

  it("recovers the full approval review when eval succeeds but the native dialog never renders", async () => {
    render(<Harness />)
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_prepare")
    )
    await act(async () => {
      mocks.listeners.get(NATIVE_OVERLAY_EVENTS.ready)?.({ payload: null })
    })
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_present", expect.anything())
    )
    // No renderer ACK: presenting to the native host alone cannot hide the
    // trusted shell's actual approval or its complete review arguments.
    expect(await screen.findByText("Confirm settings update", {}, { timeout: 2500 })).toBeInTheDocument()
    expect(screen.getByText(/do-not-transfer/)).toBeInTheDocument()
    // The shell fallback becomes available first; the separate renderer ACK
    // deadline gives slow WebView2 portals time to finish before native hide.
    await waitFor(
      () => expect(mocks.invoke).toHaveBeenCalledWith("desktop_overlay_host_dismiss"),
      { timeout: 4000 }
    )
  })
})
