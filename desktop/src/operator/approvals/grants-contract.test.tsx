import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { ApprovalRequest } from "@/lib/api-types"

import { ApprovalConfirmation } from "./confirmation"
import { ApprovalGrants } from "./grants"

const live = {
  id: "request_safe",
  title: "Temporary command grant",
  workspace_id: "ws_safe",
  target_tool: "run_command",
  status: "approved",
  runtime_session_grant: true,
  grant_expires_at: "2999-01-01T00:00:00Z",
} as ApprovalRequest

describe("Approval grant reviewer controls", () => {
  it("keeps Go-owned runtime grants as explicit, scoped revocation requests", () => {
    const onRevoke = vi.fn()
    render(
      <ApprovalGrants
        grants={[
          live,
          {
            ...live,
            id: "request_expired",
            grant_expires_at: "2000-01-01T00:00:00Z",
          },
        ]}
        active
        onRevoke={onRevoke}
      />
    )
    const actions = screen.getAllByRole("button", { name: "Revoke…" })
    expect(actions).toHaveLength(2)
    expect(actions[0]).toBeEnabled()
    expect(actions[1]).toBeDisabled()
    fireEvent.click(actions[0])
    expect(onRevoke).toHaveBeenCalledExactlyOnceWith(live)
    expect(
      screen.getByText(/Expired locally; awaiting Go refresh/)
    ).toBeInTheDocument()
  })

  it("requires a confirmation dialog for destructive grant revocation", () => {
    const onConfirm = vi.fn()
    render(
      <ApprovalConfirmation
        confirmation={{
          id: live.id,
          action: "revoke",
          generation: 1,
          targetId: "target_safe",
        }}
        selectedRequest={live}
        valid
        pending={false}
        reason=""
        setReason={vi.fn()}
        allowSimilar={false}
        setAllowSimilar={vi.fn()}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />
    )
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      `Confirm revoke for ${live.id}?`
    )
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument()
    expect(onConfirm).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })
})
