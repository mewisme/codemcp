import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { ApprovalRequest } from "@/lib/api-types"

import * as client from "../client"
import { DesktopApprovalsPage } from "./index"

vi.mock("../client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client")>()
  return {
    ...actual,
    listOperatorRequests: vi.fn(),
    listOperatorGrants: vi.fn(),
    viewOperatorRequest: vi.fn(),
    resolveOperatorRequest: vi.fn(),
  }
})

const makeRequest = (id: string, workspace_id = "ws_owned", expires_at = "") =>
  ({
    id,
    title: id,
    status: "pending",
    workspace_id,
    target_tool: "run_command",
    created_at: "",
    expires_at,
  }) as ApprovalRequest

afterEach(() => {
  vi.clearAllMocks()
})

describe("typed Desktop approval stream fences", () => {
  it("renders only the current workspace and prevents expired requests from being actionable", () => {
    render(
      <DesktopApprovalsPage
        targetId="target_owned"
        generation={3}
        runId="run_owned"
        switchGeneration={3}
        workspaceId="ws_owned"
        connected
        requests={[
          makeRequest("live-owned"),
          makeRequest("foreign", "ws_foreign"),
          makeRequest("expired-owned", "ws_owned", "2020-01-01T00:00:00Z"),
        ]}
      />
    )
    expect(screen.getByText("live-owned")).toBeInTheDocument()
    expect(screen.queryByText("foreign")).not.toBeInTheDocument()
    expect(screen.getByText("expired-owned")).toBeInTheDocument()
    expect(screen.getByText(/Deadline passed/)).toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: "Approve" })).toHaveLength(1)
    expect(screen.getAllByRole("button", { name: "Deny" })).toHaveLength(1)
  })

  it("fences delayed responses from the old run and workspace while preserving the typed binding", async () => {
    type Rows = Awaited<ReturnType<typeof client.listOperatorRequests>>
    let resolveOld!: (rows: Rows) => void
    vi.mocked(client.listOperatorRequests)
      .mockImplementationOnce(
        () =>
          new Promise<Rows>((resolve) => {
            resolveOld = resolve
          })
      )
      .mockResolvedValueOnce([makeRequest("current-only", "ws_new")])
    vi.mocked(client.listOperatorGrants).mockResolvedValue([])

    const { rerender } = render(
      <DesktopApprovalsPage
        targetId="target_owned"
        generation={1}
        switchGeneration={1}
        runId="run_old"
        workspaceId="ws_owned"
        connected
      />
    )
    await waitFor(() =>
      expect(client.listOperatorRequests).toHaveBeenCalledTimes(1)
    )
    rerender(
      <DesktopApprovalsPage
        targetId="target_owned"
        generation={2}
        switchGeneration={2}
        runId="run_new"
        workspaceId="ws_new"
        connected
      />
    )
    await waitFor(() =>
      expect(screen.getByText("current-only")).toBeInTheDocument()
    )
    await act(async () => resolveOld([makeRequest("old-only")]))
    expect(screen.queryByText("old-only")).not.toBeInTheDocument()
    expect(client.listOperatorRequests).toHaveBeenLastCalledWith(
      "target_owned",
      { generation: 2, runId: "run_new" }
    )
    expect(client.listOperatorGrants).toHaveBeenLastCalledWith(
      "target_owned",
      "ws_new",
      { generation: 2, runId: "run_new" }
    )
  })

  it("invalidates an opened decision when the stream binding changes before confirmation", () => {
    const onResolve = vi.fn()
    const pending = makeRequest("pending-owned")
    const { rerender } = render(
      <DesktopApprovalsPage
        requests={[pending]}
        targetId="target_owned"
        generation={1}
        runId="run_old"
        switchGeneration={1}
        workspaceId="ws_owned"
        onResolve={onResolve}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    rerender(
      <DesktopApprovalsPage
        requests={[makeRequest("current-only", "ws_new")]}
        targetId="target_owned"
        generation={2}
        runId="run_new"
        switchGeneration={2}
        workspaceId="ws_new"
        onResolve={onResolve}
      />
    )
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
    expect(onResolve).not.toHaveBeenCalled()
  })
})
