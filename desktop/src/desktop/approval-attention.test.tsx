import { render, screen, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { ApprovalRequest } from "@/lib/api"
import { listOperatorRequests } from "./operator/client"
import { DesktopApprovalAttention } from "./approval-attention"

vi.mock("./operator/client", () => ({ listOperatorRequests: vi.fn() }))
vi.mock("@/lib/desktop-approval-notification", () => ({
  notifyDesktopApproval: vi.fn().mockResolvedValue(true),
}))
vi.mock("sonner", () => ({
  toast: { warning: vi.fn() },
}))

const request = {
  id: "req_test",
  status: "pending",
  workspace_id: "ws_test",
  target_tool: "config_set",
  title: "Review configuration change",
  arguments: { setting: "test" },
  source: "tunnel",
  resolved_at: undefined,
  resolved_by: undefined,
  reason: undefined,
  runtime_session_grant: undefined,
  grant_expires_at: undefined,
  guard_code: undefined,
  guard_reason: undefined,
  command: undefined,
  created_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 60000).toISOString(),
} satisfies ApprovalRequest

describe("DesktopApprovalAttention", () => {
  beforeEach(() => {
    vi.mocked(listOperatorRequests).mockReset()
    vi.mocked(listOperatorRequests).mockResolvedValue([request])
  })
  afterEach(() => vi.restoreAllMocks())

  it("discovers pending requests outside Approvals and routes review to the exact request", async () => {
    const onReview = vi.fn()
    const onOpenChange = vi.fn()
    render(
      <TooltipProvider>
        <DesktopApprovalAttention
          connected
          targetId="target_a"
          generation={5}
          runId="run_a"
          onOpenChange={onOpenChange}
          onReview={onReview}
        />
      </TooltipProvider>
    )
    expect(
      await screen.findByText("Review configuration change")
    ).toBeInTheDocument()
    expect(listOperatorRequests).toHaveBeenCalledWith("target_a", {
      generation: 5,
      runId: "run_a",
    })
    expect(onOpenChange).toHaveBeenCalledWith(true)
    expect(toast.warning).not.toHaveBeenCalled()
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Review request" }))
    expect(onReview).toHaveBeenCalledWith(request)
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it("dismisses resolved requests after the next poll", async () => {
    vi.useFakeTimers()
    try {
      const onOpenChange = vi.fn()
      const { unmount } = render(
        <TooltipProvider>
          <DesktopApprovalAttention
            connected
            targetId="target_a"
            runId="run_a"
            onOpenChange={onOpenChange}
            onReview={vi.fn()}
          />
        </TooltipProvider>
      )
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(
        screen.getByText("Review configuration change")
      ).toBeInTheDocument()
      vi.mocked(listOperatorRequests).mockResolvedValue([])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })
      expect(
        screen.queryByText("Review configuration change")
      ).not.toBeInTheDocument()
      expect(onOpenChange).toHaveBeenCalledWith(false)
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})
