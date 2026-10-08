import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { ApprovalRequest } from "@/lib/api"
import { DesktopApprovalsPage } from "./index"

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
    fireEvent.click(screen.getByText("approve…"))
    expect(onResolve).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText("Confirm"))
    expect(onResolve).toHaveBeenCalledWith(request, "approve")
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
    fireEvent.click(screen.getByText("deny…"))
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
})
