import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { ApprovalRequest } from "@/lib/api-types"

import * as operatorClient from "../client"
import { DesktopApprovalsPage } from "./index"

vi.mock("../client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client")>()
  return { ...actual, viewOperatorRequest: vi.fn() }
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
    ).toHaveClass("hidden", "lg:flex")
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
})
