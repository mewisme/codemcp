import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import type { ApprovalRequest } from "@/lib/api-types"
import { focusDesktopForApproval } from "@/lib/desktop-approval-notification"

import { listOperatorRequests, resolveOperatorRequest } from "../client"
import { DesktopApprovalAttention } from "./attention"

vi.mock("../client", () => ({
  listOperatorRequests: vi.fn(),
  resolveOperatorRequest: vi.fn(),
}))
vi.mock("@/lib/desktop-approval-notification", () => ({
  focusDesktopForApproval: vi.fn().mockResolvedValue(true),
}))
vi.mock("sonner", () => ({
  toast: { warning: vi.fn(), success: vi.fn() },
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

function renderAttention(
  overrides: { targetId?: string; generation?: number } = {}
) {
  const onOpenChange = vi.fn()
  const view = render(
    <TooltipProvider>
      <DesktopApprovalAttention
        connected
        targetId={overrides.targetId ?? "target_a"}
        generation={overrides.generation ?? 5}
        runId="run_a"
        onOpenChange={onOpenChange}
      />
    </TooltipProvider>
  )
  return { ...view, onOpenChange }
}

describe("DesktopApprovalAttention", () => {
  beforeEach(() => {
    vi.mocked(listOperatorRequests).mockReset()
    vi.mocked(resolveOperatorRequest).mockReset()
    vi.mocked(focusDesktopForApproval).mockClear()
    vi.mocked(listOperatorRequests).mockResolvedValue([request])
    vi.mocked(resolveOperatorRequest).mockResolvedValue(undefined)
  })
  afterEach(() => vi.restoreAllMocks())

  it("approves and denies queued requests directly without navigating away", async () => {
    const user = userEvent.setup()
    let requests = [
      request,
      {
        ...request,
        id: "req_next",
        title: "Approve next operation",
        created_at: new Date(
          Date.parse(request.created_at) + 1000
        ).toISOString(),
      },
    ]
    vi.mocked(listOperatorRequests).mockImplementation(async () => requests)
    vi.mocked(resolveOperatorRequest).mockImplementation(async (_, id) => {
      requests = requests.filter((item) => item.id !== id)
    })
    const { onOpenChange } = renderAttention()

    expect(
      await screen.findByText("Review configuration change")
    ).toBeInTheDocument()
    expect(listOperatorRequests).toHaveBeenCalledWith("target_a", {
      generation: 5,
      runId: "run_a",
    })
    expect(onOpenChange).toHaveBeenCalledWith(true)
    expect(focusDesktopForApproval).toHaveBeenCalledExactlyOnceWith(
      "config_set",
      "ws_test"
    )
    expect(toast.warning).not.toHaveBeenCalled()
    expect(screen.getByRole("timer")).toHaveTextContent(/\d{2}:\d{2} remaining/)
    expect(screen.getByRole("tab", { name: "Request" })).toBeInTheDocument()
    expect(
      screen.getByRole("tablist", { name: "Pending approval requests" })
    ).toHaveAttribute("data-variant", "line")
    expect(screen.getByRole("tab", { name: "1 · config_set" })).toHaveAttribute(
      "aria-selected",
      "true"
    )

    await user.click(screen.getByRole("tab", { name: "Context" }))
    expect(screen.getAllByText("ws_test")).toHaveLength(2)
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    await waitFor(() =>
      expect(resolveOperatorRequest).toHaveBeenCalledWith(
        "target_a",
        "req_test",
        "approve",
        "",
        { generation: 5, runId: "run_a" }
      )
    )
    expect(
      await screen.findByText("Approve next operation")
    ).toBeInTheDocument()
    expect(toast.warning).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    await waitFor(() =>
      expect(resolveOperatorRequest).toHaveBeenCalledWith(
        "target_a",
        "req_next",
        "deny",
        "",
        { generation: 5, runId: "run_a" }
      )
    )
    await waitFor(() => expect(onOpenChange).toHaveBeenLastCalledWith(false))
    expect(toast.success).toHaveBeenCalledWith("Request approved")
    expect(toast.success).toHaveBeenCalledWith("Request denied")
  })

  it("dismisses resolved requests after the next poll", async () => {
    vi.useFakeTimers()
    try {
      const { unmount, onOpenChange } = renderAttention()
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

  it("reopens a pending request that disappears and returns without stealing focus on steady polls", async () => {
    vi.useFakeTimers()
    try {
      let rows = [request]
      vi.mocked(listOperatorRequests).mockImplementation(async () => rows)
      const { unmount, onOpenChange } = renderAttention()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(
        screen.getByText("Review configuration change")
      ).toBeInTheDocument()
      expect(focusDesktopForApproval).toHaveBeenCalledTimes(1)

      rows = []
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      expect(onOpenChange).toHaveBeenLastCalledWith(false)

      rows = [request]
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })
      expect(
        screen.getByText("Review configuration change")
      ).toBeInTheDocument()
      expect(onOpenChange).toHaveBeenLastCalledWith(true)
      expect(focusDesktopForApproval).toHaveBeenCalledTimes(2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })
      expect(focusDesktopForApproval).toHaveBeenCalledTimes(2)
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("sorts approval tabs oldest-first and preserves manual selection when more arrive", async () => {
    const user = userEvent.setup()
    const old = {
      ...request,
      id: "req_old",
      title: "Old request",
      created_at: "2026-01-01T00:00:00Z",
    }
    const middle = {
      ...request,
      id: "req_mid",
      title: "Middle request",
      created_at: "2026-01-01T00:00:01Z",
    }
    let requests = [middle, old]
    vi.mocked(listOperatorRequests).mockImplementation(async () => requests)
    const { unmount } = renderAttention()
    expect(await screen.findByText("Old request")).toBeInTheDocument()
    const tabs = screen.getByRole("tablist", {
      name: "Pending approval requests",
    })
    expect(
      Array.from(tabs.querySelectorAll('[role="tab"]')).map((item) =>
        item.getAttribute("title")
      )
    ).toEqual(["Old request · ws_test", "Middle request · ws_test"])
    await user.click(screen.getByRole("tab", { name: "2 · config_set" }))
    expect(screen.getByText("Middle request")).toBeInTheDocument()

    requests = [
      {
        ...request,
        id: "req_new",
        title: "Newest request",
        created_at: "2026-01-01T00:00:02Z",
      },
      middle,
      old,
    ]
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 1600))
    })
    expect(screen.getByText("Middle request")).toBeInTheDocument()
    expect(screen.getByRole("tab", { name: "2 · config_set" })).toHaveAttribute(
      "aria-selected",
      "true"
    )
    expect(focusDesktopForApproval).toHaveBeenCalledTimes(1)
    unmount()
  })

  it("removes an expired tab locally and focuses the oldest remaining request", async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(listOperatorRequests).mockResolvedValue([
        {
          ...request,
          id: "req_expires",
          title: "Expiring first",
          created_at: "2026-01-01T00:00:00Z",
          expires_at: new Date(Date.now() + 1200).toISOString(),
        },
        {
          ...request,
          id: "req_remains",
          title: "Still pending",
          created_at: "2026-01-01T00:00:01Z",
          expires_at: new Date(Date.now() + 20_000).toISOString(),
        },
      ])
      const { unmount, onOpenChange } = renderAttention()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByText("Expiring first")).toBeInTheDocument()
      expect(screen.getAllByRole("tab", { name: /config_set/ })).toHaveLength(2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(screen.queryByText("Expiring first")).not.toBeInTheDocument()
      expect(screen.getByText("Still pending")).toBeInTheDocument()
      expect(
        screen.queryByRole("tablist", { name: "Pending approval requests" })
      ).not.toBeInTheDocument()
      expect(onOpenChange).toHaveBeenLastCalledWith(true)
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps pending decisions and errors scoped to each request tab", async () => {
    const user = userEvent.setup()
    let finishFirst!: () => void
    const earlier = {
      ...request,
      id: "req_earlier",
      title: "Earlier decision",
      created_at: "2026-01-01T00:00:00Z",
    }
    const later = {
      ...request,
      id: "req_later",
      title: "Later decision",
      created_at: "2026-01-01T00:00:01Z",
    }
    vi.mocked(listOperatorRequests).mockResolvedValue([later, earlier])
    vi.mocked(resolveOperatorRequest).mockImplementation(
      async (_target, id) => {
        if (id === earlier.id) {
          await new Promise<void>((resolve) => {
            finishFirst = resolve
          })
        }
      }
    )
    const { unmount } = renderAttention()
    expect(await screen.findByText("Earlier decision")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Approve" }))
    expect(screen.getByRole("button", { name: "Approving..." })).toBeDisabled()
    await user.click(screen.getByRole("tab", { name: "2 · config_set" }))
    expect(screen.getByText("Later decision")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled()
    await user.click(screen.getByRole("button", { name: "Deny" }))
    await waitFor(() =>
      expect(resolveOperatorRequest).toHaveBeenCalledWith(
        "target_a",
        later.id,
        "deny",
        "",
        { generation: 5, runId: "run_a" }
      )
    )
    expect(screen.getByText("Earlier decision")).toBeInTheDocument()
    await act(async () => finishFirst())
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    )
    unmount()
  })

  it("focuses once per new approval instead of stealing focus on every poll", async () => {
    vi.useFakeTimers()
    try {
      let requests = [request]
      vi.mocked(listOperatorRequests).mockImplementation(async () => requests)
      const { unmount } = renderAttention()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(focusDesktopForApproval).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })
      expect(focusDesktopForApproval).toHaveBeenCalledTimes(1)

      requests = [
        request,
        { ...request, id: "req_new", target_tool: "run_command" },
      ]
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })
      // A new tab must not steal focus while an approval is already open.
      expect(focusDesktopForApproval).toHaveBeenCalledTimes(1)
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not dismiss an approval when clicking outside or pressing Escape", async () => {
    const user = userEvent.setup()
    const { onOpenChange } = renderAttention()
    expect(
      await screen.findByText("Review configuration change")
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Close" })
    ).not.toBeInTheDocument()
    fireEvent.pointerDown(
      document.querySelector('[data-slot="dialog-overlay"]')!
    )
    await user.keyboard("{Escape}")
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.getByText("Review configuration change")).toBeInTheDocument()
    expect(onOpenChange).toHaveBeenLastCalledWith(true)
    expect(resolveOperatorRequest).not.toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
    expect(focusDesktopForApproval).toHaveBeenCalledTimes(1)
  })

  it("removes an expired request immediately without waiting for the next poll", async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(listOperatorRequests).mockResolvedValue([
        { ...request, expires_at: new Date(Date.now() + 2500).toISOString() },
      ])
      const { unmount } = renderAttention()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByRole("timer")).toHaveTextContent("00:03 remaining")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(screen.getByRole("timer")).toHaveTextContent("00:02 remaining")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      expect(resolveOperatorRequest).not.toHaveBeenCalled()
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("shows resolution errors without closing the pending request", async () => {
    vi.mocked(resolveOperatorRequest).mockRejectedValue(
      new Error("Runtime rejected decision")
    )
    renderAttention()
    expect(
      await screen.findByText("Review configuration change")
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Runtime rejected decision"
    )
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled()
  })

  it("keeps approval open while the runtime decision is pending", async () => {
    let finish!: () => void
    vi.mocked(resolveOperatorRequest).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const { onOpenChange } = renderAttention()
    expect(
      await screen.findByText("Review configuration change")
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    expect(screen.getByRole("button", { name: "Approving..." })).toBeDisabled()

    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.getByText("Review configuration change")).toBeInTheDocument()
    expect(onOpenChange).toHaveBeenLastCalledWith(true)
    await act(async () => finish())
    await waitFor(() => expect(onOpenChange).toHaveBeenLastCalledWith(false))
    expect(toast.success).toHaveBeenCalledWith("Request approved")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("recovers from a hung approval call with an actionable timeout", async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(resolveOperatorRequest).mockImplementation(
        () => new Promise(() => {})
      )
      const { unmount } = renderAttention()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      fireEvent.click(screen.getByRole("button", { name: "Approve" }))
      expect(
        screen.getByRole("button", { name: "Approving..." })
      ).toBeDisabled()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Approval response timed out"
      )
      expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled()
      expect(
        screen.queryByRole("button", { name: "Close" })
      ).not.toBeInTheDocument()
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("removes expired requests even when a decision is unresolved", async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(listOperatorRequests).mockResolvedValue([
        { ...request, expires_at: new Date(Date.now() + 1200).toISOString() },
      ])
      vi.mocked(resolveOperatorRequest).mockImplementation(
        () => new Promise(() => {})
      )
      const { unmount, onOpenChange } = renderAttention()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      fireEvent.click(screen.getByRole("button", { name: "Approve" }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(screen.queryByRole("timer")).not.toBeInTheDocument()
      fireEvent.keyDown(document, { key: "Escape" })
      expect(onOpenChange).toHaveBeenLastCalledWith(false)
      expect(screen.queryByRole("timer")).not.toBeInTheDocument()
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps requests with no server deadline actionable", async () => {
    vi.mocked(listOperatorRequests).mockResolvedValue([
      { ...request, expires_at: "0001-01-01T00:00:00Z" },
    ])
    renderAttention()
    expect(
      await screen.findByText("Review configuration change")
    ).toBeInTheDocument()
    expect(screen.getByRole("timer")).toHaveTextContent("No deadline")
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled()
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    await waitFor(() => expect(resolveOperatorRequest).toHaveBeenCalledOnce())
  })

  it("ignores a decision result from a previous runtime target", async () => {
    let finish!: () => void
    vi.mocked(resolveOperatorRequest).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    vi.mocked(listOperatorRequests).mockImplementation(async (target) =>
      target === "target_a"
        ? [request]
        : [{ ...request, id: "req_other", title: "Other runtime request" }]
    )
    const onOpenChange = vi.fn()
    const view = (targetId: string) => (
      <TooltipProvider>
        <DesktopApprovalAttention
          connected
          targetId={targetId}
          runId="run_a"
          onOpenChange={onOpenChange}
        />
      </TooltipProvider>
    )
    const { rerender } = render(view("target_a"))
    expect(
      await screen.findByText("Review configuration change")
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    rerender(view("target_b"))
    expect(await screen.findByText("Other runtime request")).toBeInTheDocument()
    await act(async () => finish())
    expect(screen.getByText("Other runtime request")).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
  })
})
