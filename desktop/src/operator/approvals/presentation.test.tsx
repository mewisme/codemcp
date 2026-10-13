import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import type { ApprovalRequest } from "@/lib/api-types"

import { DesktopApprovalAttention } from "./attention"

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  resolve: vi.fn(),
  focus: vi.fn(async () => true),
}))

vi.mock("../client", () => ({
  listOperatorRequests: mocks.list,
  resolveOperatorRequest: mocks.resolve,
}))
vi.mock("@/lib/desktop-approval-notification", () => ({
  focusDesktopForApproval: mocks.focus,
}))

const request = {
  id: "req_single_ui",
  status: "pending",
  workspace_id: "ws_test",
  target_tool: "config_set",
  title: "Confirm settings update",
  arguments: { value: "needs-review" },
  command: "echo ready",
  source: "tunnel",
  created_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 60_000).toISOString(),
} satisfies ApprovalRequest

function Harness({
  targetId = "target_a",
  runId = "run_a",
  onOpenChange = vi.fn(),
  presentationReady = true,
}: {
  targetId?: string
  runId?: string
  onOpenChange?: (open: boolean) => void
  presentationReady?: boolean
}) {
  return (
    <TooltipProvider>
      <DesktopApprovalAttention
        connected
        targetId={targetId}
        runId={runId}
        generation={5}
        onOpenChange={onOpenChange}
        presentationReady={presentationReady}
      />
    </TooltipProvider>
  )
}

describe("single trusted React approval dialog", () => {
  beforeEach(() => {
    mocks.list.mockReset().mockResolvedValue([request])
    mocks.resolve.mockReset().mockResolvedValue(undefined)
    mocks.focus.mockClear()
  })

  it("keeps pending approval state but does not mount the dialog before native parking finishes", async () => {
    const onOpenChange = vi.fn()
    const { rerender } = render(
      <Harness presentationReady={false} onOpenChange={onOpenChange} />
    )
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(true))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(
      screen.queryByText("Confirm settings update")
    ).not.toBeInTheDocument()
    rerender(<Harness presentationReady onOpenChange={onOpenChange} />)
    expect(
      await screen.findByText("Confirm settings update")
    ).toBeInTheDocument()
  })

  it("shows complete request details and resolves through the bound Go runtime", async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<Harness onOpenChange={onOpenChange} />)
    expect(
      await screen.findByText("Confirm settings update")
    ).toBeInTheDocument()
    expect(screen.getByText(/needs-review/)).toBeInTheDocument()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(onOpenChange).toHaveBeenCalledWith(true)
    await user.click(screen.getByRole("button", { name: "Approve" }))
    await waitFor(() =>
      expect(mocks.resolve).toHaveBeenCalledWith(
        "target_a",
        request.id,
        "approve",
        "",
        { generation: 5, runId: "run_a" }
      )
    )
  })

  it("only presents explicit approval decisions as ways to close", async () => {
    render(<Harness />)
    await screen.findByText("Confirm settings update")
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled()
    expect(
      screen.queryByRole("button", { name: "Close" })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: /Review full details/ })
    ).not.toBeInTheDocument()
    expect(mocks.resolve).not.toHaveBeenCalled()
  })

  it("does not dismiss approvals without a runtime binding", async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(<Harness runId="" onOpenChange={onOpenChange} />)
    await screen.findByText("Confirm settings update")
    expect(mocks.list).toHaveBeenCalledWith("target_a", {
      generation: 5,
      runId: undefined,
    })
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled()
    fireEvent.pointerDown(
      document.querySelector('[data-slot="dialog-overlay"]')!
    )
    await user.keyboard("{Escape}")
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(onOpenChange).toHaveBeenLastCalledWith(true)
    expect(mocks.resolve).not.toHaveBeenCalled()
  })

  it("does not resolve a stale request after switching targets", async () => {
    const user = userEvent.setup()
    mocks.list.mockImplementation(async (target: string) =>
      target === "target_a"
        ? [request]
        : [{ ...request, target_tool: "run_command" }]
    )
    const { rerender } = render(<Harness />)
    await screen.findByText("Confirm settings update")
    rerender(<Harness targetId="target_b" runId="run_b" />)
    await waitFor(() =>
      expect(mocks.list).toHaveBeenCalledWith("target_b", {
        generation: 5,
        runId: "run_b",
      })
    )
    expect(mocks.resolve).not.toHaveBeenCalled()
    // Fresh request data may open again, but it must carry the new runtime binding.
    const approve = await screen.findByRole("button", { name: "Approve" })
    await user.click(approve)
    await waitFor(() =>
      expect(mocks.resolve).toHaveBeenCalledWith(
        "target_b",
        request.id,
        "approve",
        "",
        { generation: 5, runId: "run_b" }
      )
    )
  })
})
