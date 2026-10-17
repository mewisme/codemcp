import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { ApprovalRequest } from "@/lib/api-types"

import * as operatorClient from "../client"
import { DesktopApprovalsPage } from "./index"

vi.mock("../client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client")>()
  return {
    ...actual,
    viewOperatorRequest: vi.fn(),
    resolveOperatorRequest: vi.fn(),
    listOperatorRequests: vi.fn(),
    listOperatorGrants: vi.fn(),
  }
})

const request = {
  id: "approval_one",
  title: "Review command",
  status: "pending",
  workspace_id: "ws_one",
  target_tool: "shell",
  created_at: "",
  expires_at: "",
} as ApprovalRequest

describe("DesktopApprovalsPage", () => {
  it("uses an inline inspect panel and a small-screen child view rather than a dialog", async () => {
    const user = userEvent.setup()
    vi.mocked(operatorClient.viewOperatorRequest).mockResolvedValue({
      ...request,
      arguments: { command: "cm status" },
    })
    render(
      <DesktopApprovalsPage
        requests={[request]}
        switchGeneration={1}
        targetId="runtime_one"
        connected
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Review" }))
    const panel = await screen.findByRole("complementary", {
      name: "Approval inspect",
    })
    expect(panel).toHaveTextContent("Approval review")
    expect(panel).not.toHaveClass(
      "lg:sticky",
      "lg:overflow-y-auto",
      "lg:self-start"
    )
    expect(panel.className).not.toMatch(/(?:max-h-|overflow-y-|sticky|top-)/)
    const close = screen.getByRole("button", { name: "Close approval inspect" })
    expect(close).toHaveAttribute("title", "Close approval inspect")
    expect(close).toHaveClass("size-7")
    expect(close.querySelectorAll("svg")).toHaveLength(1)
    expect(close).not.toHaveTextContent(/Back|Close/)
    expect(
      screen.queryByRole("dialog", { name: "Approval review" })
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole("region", { name: "Desktop approvals" })
    ).toHaveClass("hidden", "@min-[56rem]/panes:flex")
    expect(
      screen.getByRole("button", { name: "Close approval inspect" })
    ).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Request" }))
    expect(screen.getByRole("tab", { name: "Tree" })).toBeInTheDocument()
    fireEvent.click(
      screen.getByRole("button", { name: "Close approval inspect" })
    )
    expect(
      screen.queryByRole("complementary", { name: "Approval inspect" })
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole("region", { name: "Desktop approvals" })
    ).not.toHaveClass("hidden")
  })
  it("does not reopen the deep-linked child view after Back", async () => {
    vi.mocked(operatorClient.viewOperatorRequest).mockResolvedValue(request)
    render(
      <DesktopApprovalsPage
        requests={[request]}
        switchGeneration={1}
        targetId="runtime_one"
        connected
        focusId={request.id}
      />
    )
    expect(
      await screen.findByRole("complementary", { name: "Approval inspect" })
    ).toBeInTheDocument()
    fireEvent.click(
      screen.getByRole("button", { name: "Close approval inspect" })
    )
    expect(
      screen.queryByRole("complementary", { name: "Approval inspect" })
    ).not.toBeInTheDocument()
    expect(operatorClient.viewOperatorRequest).toHaveBeenCalledTimes(1)
  })

  it("retries a failed deep-linked inspection without changing the runtime binding", async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(operatorClient.viewOperatorRequest)
        .mockRejectedValueOnce(new Error("temporary inspect failure"))
        .mockResolvedValue(request)
      const { unmount } = render(
        <DesktopApprovalsPage
          requests={[request]}
          switchGeneration={1}
          targetId="runtime_one"
          connected
          focusId={request.id}
        />
      )
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(operatorClient.viewOperatorRequest).toHaveBeenCalledTimes(1)
      expect(
        screen.queryByRole("complementary", { name: "Approval inspect" })
      ).not.toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(operatorClient.viewOperatorRequest).toHaveBeenCalledTimes(2)
      expect(
        screen.getByRole("complementary", { name: "Approval inspect" })
      ).toBeInTheDocument()
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("marks approval filters and request rows as Canvas glass surfaces", () => {
    const { container } = render(
      <DesktopApprovalsPage requests={[request]} switchGeneration={1} />
    )
    expect(
      container.querySelectorAll('[data-desktop-surface="glass"]')
    ).toHaveLength(3)
    expect(
      screen
        .getByRole("textbox", { name: "Search approvals" })
        .closest('[data-desktop-surface="glass"]')
    ).toBeTruthy()
    expect(
      screen.getByRole("combobox", { name: "Filter approval status" })
    ).toHaveAttribute("data-desktop-surface", "glass")
  })

  it("bounds visible approval rows before expanding them", () => {
    const requests = Array.from({ length: 240 }, (_, index) => ({
      ...request,
      id: `approval_${index}`,
      title: `Review ${index}`,
    }))
    render(<DesktopApprovalsPage requests={requests} switchGeneration={1} />)
    expect(screen.getByText("Review 99")).toBeInTheDocument()
    expect(screen.queryByText("Review 100")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /Show more approvals/ }))
    expect(screen.getByText("Review 199")).toBeInTheDocument()
    expect(screen.queryByText("Review 200")).not.toBeInTheDocument()
  })
  it("requires explicit confirmation before resolving", () => {
    const onResolve = vi.fn().mockResolvedValue(undefined)
    render(
      <DesktopApprovalsPage
        requests={[request]}
        switchGeneration={1}
        targetId="runtime_one"
        onResolve={onResolve}
      />
    )
    fireEvent.click(screen.getByText("Approve"))
    expect(onResolve).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText("Confirm"))
    expect(onResolve).toHaveBeenCalledWith(request, "approve")
  })

  it("offers a temporary similar-command grant only as an explicit opt-in", async () => {
    const user = userEvent.setup()
    const onResolve = vi.fn().mockResolvedValue(undefined)
    render(
      <DesktopApprovalsPage
        requests={[
          { ...request, target_tool: "run_command", command: "git status" },
        ]}
        switchGeneration={1}
        targetId="runtime_one"
        onResolve={onResolve}
      />
    )
    await user.click(screen.getByRole("button", { name: "Approve" }))
    const grant = screen.getByRole("checkbox", {
      name: /Request a temporary Go runtime-session grant/,
    })
    expect(grant).not.toBeChecked()
    await user.click(grant)
    expect(grant).toBeChecked()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await user.click(screen.getByRole("button", { name: "Approve" }))
    expect(
      screen.getByRole("checkbox", {
        name: /Request a temporary Go runtime-session grant/,
      })
    ).not.toBeChecked()
  })

  it("never offers approve/deny for a request whose deadline has already passed", () => {
    render(
      <DesktopApprovalsPage
        requests={[{ ...request, expires_at: "2020-01-01T00:00:00Z" }]}
        switchGeneration={1}
        targetId="runtime_one"
        connected
      />
    )
    expect(screen.getByText(/Deadline passed/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull()
  })

  it("revalidates the Go request before a native approval and blocks a changed deadline", async () => {
    vi.mocked(operatorClient.viewOperatorRequest)
      .mockReset()
      .mockResolvedValueOnce({
        ...request,
        status: "expired",
      })
    vi.mocked(operatorClient.resolveOperatorRequest).mockReset()
    const user = userEvent.setup()
    render(
      <DesktopApprovalsPage
        requests={[request]}
        switchGeneration={7}
        targetId="runtime_one"
        generation={7}
        runId="run_one"
        connected
      />
    )
    await user.click(screen.getByRole("button", { name: "Approve" }))
    await user.click(screen.getByRole("button", { name: "Confirm" }))
    await waitFor(() =>
      expect(operatorClient.viewOperatorRequest).toHaveBeenCalledWith(
        "runtime_one",
        request.id,
        { generation: 7, runId: "run_one" }
      )
    )
    expect(operatorClient.resolveOperatorRequest).not.toHaveBeenCalled()
  })

  it("rejects confirmation after target generation changes", () => {
    const onResolve = vi.fn()
    const { rerender } = render(
      <DesktopApprovalsPage
        requests={[request]}
        switchGeneration={1}
        targetId="runtime_one"
        onResolve={onResolve}
      />
    )
    fireEvent.click(screen.getByText("Deny"))
    rerender(
      <DesktopApprovalsPage
        requests={[request]}
        switchGeneration={2}
        targetId="runtime_two"
        onResolve={onResolve}
      />
    )
    expect((screen.getByText("Confirm") as HTMLButtonElement).disabled).toBe(
      true
    )
    expect(onResolve).not.toHaveBeenCalled()
  })

  it("rejects a pending confirmation when the run changes on the same target", () => {
    const onResolve = vi.fn()
    const { rerender } = render(
      <DesktopApprovalsPage
        requests={[request]}
        switchGeneration={1}
        targetId="runtime_one"
        generation={4}
        runId="run_previous"
        onResolve={onResolve}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    rerender(
      <DesktopApprovalsPage
        requests={[request]}
        switchGeneration={1}
        targetId="runtime_one"
        generation={5}
        runId="run_current"
        onResolve={onResolve}
      />
    )
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled()
    expect(onResolve).not.toHaveBeenCalled()
  })

  it("submits one decision while an approval response is in flight", async () => {
    let finish!: () => void
    const onResolve = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    render(
      <DesktopApprovalsPage
        requests={[request]}
        switchGeneration={1}
        targetId="runtime_one"
        onResolve={onResolve}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    expect(onResolve).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled()
    await act(async () => {
      finish()
    })
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    )
  })

  it("does not expose queued requests or grants from a previous runtime", async () => {
    type ListedRequest = Awaited<
      ReturnType<typeof operatorClient.listOperatorRequests>
    >[number]
    const previous = request as ListedRequest
    let resolveOld!: (rows: ListedRequest[]) => void
    vi.mocked(operatorClient.listOperatorRequests)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve
          })
      )
      .mockResolvedValueOnce([{ ...previous, id: "approval_current" }])
    vi.mocked(operatorClient.listOperatorGrants).mockResolvedValue([])
    const { rerender } = render(
      <DesktopApprovalsPage
        switchGeneration={1}
        targetId="runtime_previous"
        generation={1}
        runId="run_previous"
        connected
      />
    )
    await waitFor(() =>
      expect(operatorClient.listOperatorRequests).toHaveBeenCalledTimes(1)
    )
    rerender(
      <DesktopApprovalsPage
        switchGeneration={2}
        targetId="runtime_current"
        generation={2}
        runId="run_current"
        connected
      />
    )
    expect(screen.queryByText("approval_one")).not.toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByText(/approval_current/)).toBeInTheDocument()
    )
    await act(async () => {
      resolveOld([previous])
    })
    expect(screen.queryByText("approval_one")).not.toBeInTheDocument()
    expect(operatorClient.listOperatorRequests).toHaveBeenLastCalledWith(
      "runtime_current",
      { generation: 2, runId: "run_current" }
    )
  })

  it("keeps approval and grant polling single-flight within the same runtime", async () => {
    vi.useFakeTimers()
    try {
      type ListedRequest = Awaited<
        ReturnType<typeof operatorClient.listOperatorRequests>
      >[number]
      const listedRequest = request as ListedRequest
      let release!: (rows: ListedRequest[]) => void
      vi.mocked(operatorClient.listOperatorRequests)
        .mockImplementationOnce(
          () =>
            new Promise<ListedRequest[]>((resolve) => {
              release = resolve
            })
        )
        .mockResolvedValue([{ ...listedRequest, id: "approval_latest" }])
      vi.mocked(operatorClient.listOperatorGrants).mockResolvedValue([])
      const { unmount } = render(
        <DesktopApprovalsPage
          switchGeneration={1}
          targetId="runtime_one"
          generation={1}
          runId="run_one"
          connected
        />
      )
      expect(operatorClient.listOperatorRequests).toHaveBeenCalledTimes(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      expect(operatorClient.listOperatorRequests).toHaveBeenCalledTimes(1)
      expect(operatorClient.listOperatorGrants).toHaveBeenCalledTimes(1)
      await act(async () => release([listedRequest]))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      expect(operatorClient.listOperatorRequests).toHaveBeenCalledTimes(2)
      expect(screen.getByText(/approval_latest/)).toBeInTheDocument()
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})
