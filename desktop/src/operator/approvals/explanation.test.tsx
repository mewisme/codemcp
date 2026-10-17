import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  getApprovalExplainStatus,
  triggerApprovalExplanation,
  viewApprovalExplanation,
} from "../client"
import { ApprovalExplanation } from "./explanation"

vi.mock("../client", async (original) => ({
  ...(await original<typeof import("../client")>()),
  getApprovalExplainStatus: vi.fn(),
  viewApprovalExplanation: vi.fn(),
  triggerApprovalExplanation: vi.fn(),
}))

const props = {
  id: "request_one",
  targetId: "target_a",
  binding: { generation: 7, runId: "run_a" },
  active: true,
}
const status = {
  mode: "manual",
  available: true,
  configured: true,
  readiness: "ready",
}
const empty = { request_id: "request_one", state: "none", attempt: 0 }

describe("Approval Go explanation, reviewer scope and late result fencing", () => {
  beforeEach(() => {
    vi.mocked(getApprovalExplainStatus).mockReset().mockResolvedValue(status)
    vi.mocked(viewApprovalExplanation).mockReset().mockResolvedValue(empty)
    vi.mocked(triggerApprovalExplanation).mockReset()
  })

  it("shows actual Go explanation result and never equates an explanation with approval", async () => {
    const user = userEvent.setup()
    vi.mocked(viewApprovalExplanation).mockResolvedValue({
      ...empty,
      state: "ready",
      attempt: 1,
      explanation: {
        summary: "Review the command before approving",
        provider_id: "llm",
        model: "test",
        generated_at: "2026-10-17T00:00:00Z",
        risk_notes: ["May modify files"],
      },
    })
    render(<ApprovalExplanation {...props} />)
    expect(await screen.findByText(/Explanation: ready/)).toBeInTheDocument()
    expect(screen.getByText(/Advisory Go explanation only/)).toBeInTheDocument()
    expect(
      screen.getByText(/Review the command before approving/)
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Approve" })
    ).not.toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Refresh explanation" })
    )
    expect(viewApprovalExplanation).toHaveBeenLastCalledWith(
      "target_a",
      "request_one",
      props.binding
    )
  })

  it("only retries a Go-failed explanation when provider is available", async () => {
    const user = userEvent.setup()
    vi.mocked(viewApprovalExplanation).mockResolvedValue({
      ...empty,
      state: "failed",
      attempt: 1,
      failure: "provider_unavailable",
    })
    vi.mocked(triggerApprovalExplanation).mockResolvedValue({
      ...empty,
      state: "pending",
      attempt: 2,
    })
    render(<ApprovalExplanation {...props} />)
    expect(
      await screen.findByRole("button", { name: "Retry Go explanation" })
    ).toBeEnabled()
    await user.click(
      screen.getByRole("button", { name: "Retry Go explanation" })
    )
    await waitFor(() =>
      expect(triggerApprovalExplanation).toHaveBeenCalledWith(
        "target_a",
        "request_one",
        true,
        props.binding
      )
    )
    expect(
      screen.getByText(/Explanation: pending · Attempt 2/)
    ).toBeInTheDocument()
  })

  it("keeps explanation trigger disabled when Go marks provider unavailable", async () => {
    vi.mocked(getApprovalExplainStatus).mockResolvedValue({
      ...status,
      available: false,
      readiness: "unavailable",
    })
    render(<ApprovalExplanation {...props} />)
    expect(await screen.findByText(/Explanation: none/)).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Generate explanation" })
    ).toBeNull()
    expect(triggerApprovalExplanation).not.toHaveBeenCalled()
  })

  it("rejects wrong request identity and discards stale results from another run", async () => {
    vi.mocked(viewApprovalExplanation).mockResolvedValueOnce({
      request_id: "request_other",
      state: "ready",
    })
    const view = render(<ApprovalExplanation {...props} />)
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /another request/
    )
    let finish!: (
      result: Awaited<ReturnType<typeof viewApprovalExplanation>>
    ) => void
    vi.mocked(viewApprovalExplanation).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Refresh explanation" }))
    await waitFor(() =>
      expect(viewApprovalExplanation).toHaveBeenCalledTimes(2)
    )
    view.rerender(
      <ApprovalExplanation
        {...props}
        binding={{ generation: 8, runId: "run_new" }}
      />
    )
    await act(async () =>
      finish({
        ...empty,
        state: "ready",
        explanation: {
          summary: "OLD SECRET",
          provider_id: "llm",
          model: "test",
          generated_at: "2026-10-17T00:00:00Z",
        },
      })
    )
    expect(screen.queryByText(/OLD SECRET/)).not.toBeInTheDocument()
  })
})
