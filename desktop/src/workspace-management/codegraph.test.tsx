import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import {
  type CodeGraphWorkspaceStatus,
  type WorkspaceManagementClient,
} from "./client"
import { WorkspaceCodeGraph } from "./codegraph"
import { codeGraphActionAllowed, codeGraphVerified } from "./codegraph-model"

function status(
  workspaceId = "ws_one",
  overrides: Partial<CodeGraphWorkspaceStatus> = {}
): CodeGraphWorkspaceStatus {
  return {
    workspace_id: workspaceId,
    project_path: "/projects/one",
    relative_path: ".",
    index_state: "unindexed",
    freshness: "unknown",
    runtime: {
      enabled: true,
      managed_installed: true,
      managed_supported: true,
      resolution: { source: "managed", verified: true },
    },
    ...overrides,
  }
}
function mockClient() {
  const client = {
    codeGraphStatus: vi.fn<WorkspaceManagementClient["codeGraphStatus"]>(),
    codeGraphAction: vi.fn<WorkspaceManagementClient["codeGraphAction"]>(),
  }
  return client
}
function mount(client: ReturnType<typeof mockClient>, workspaceId = "ws_one") {
  return render(
    <WorkspaceCodeGraph
      client={client as unknown as WorkspaceManagementClient}
      workspaceId={workspaceId}
      workspacePath="/projects/one"
      available
    />
  )
}

describe("Go-owned workspace CodeGraph index panel", () => {
  it("keeps global executable readiness and unindexed state distinct, with no unauthorized sync", async () => {
    const user = userEvent.setup()
    const client = mockClient()
    client.codeGraphStatus.mockResolvedValue(status())
    mount(client)
    expect(
      screen.getByRole("button", { name: "Initialize index" })
    ).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "Inspect index" }))
    expect(await screen.findByText("unindexed · unknown")).toBeInTheDocument()
    expect(
      screen.getByText(/Go executable: verified available/)
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Initialize index" })
    ).toBeEnabled()
    expect(screen.getByRole("button", { name: "Sync index" })).toBeDisabled()
    expect(client.codeGraphAction).not.toHaveBeenCalled()
  })

  it("never enables mutation when the Go executable is disabled or unverified", async () => {
    for (const enabled of [false, true]) {
      const client = mockClient()
      client.codeGraphStatus.mockResolvedValue(
        status("ws_one", {
          runtime: {
            ...status().runtime,
            enabled,
            resolution: { source: "managed", verified: false },
          },
        })
      )
      const view = mount(client)
      await userEvent
        .setup()
        .click(screen.getByRole("button", { name: "Inspect index" }))
      await screen.findByText(/Go executable: disabled or unverified/)
      expect(
        screen.getByRole("button", { name: "Initialize index" })
      ).toBeDisabled()
      view.unmount()
    }
  })

  it("requires explicit project-impact confirmation and rechecks Go state before init", async () => {
    const user = userEvent.setup()
    const client = mockClient()
    client.codeGraphStatus
      .mockResolvedValueOnce(status())
      .mockResolvedValueOnce(status())
      .mockResolvedValueOnce(
        status("ws_one", { index_state: "indexed", freshness: "fresh" })
      )
    client.codeGraphAction.mockResolvedValue({
      status: status("ws_one", { index_state: "indexed", freshness: "fresh" }),
    })
    mount(client)
    await user.click(screen.getByRole("button", { name: "Inspect index" }))
    await screen.findByText("unindexed · unknown")
    await user.click(screen.getByRole("button", { name: "Initialize index" }))
    expect(client.codeGraphAction).not.toHaveBeenCalled()
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "workspace-managed configuration"
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Initialize workspace index",
      })
    )
    await waitFor(() =>
      expect(client.codeGraphAction).toHaveBeenCalledWith("init", "ws_one", "")
    )
    expect(
      await screen.findByText(/Go verified workspace index fresh/)
    ).toBeInTheDocument()
    expect(screen.getByText("indexed · fresh")).toBeInTheDocument()
    expect(client.codeGraphStatus).toHaveBeenCalledTimes(3)
  })

  it("refuses a changed preflight index without dispatching an init", async () => {
    const user = userEvent.setup()
    const client = mockClient()
    client.codeGraphStatus
      .mockResolvedValueOnce(status())
      .mockResolvedValueOnce(
        status("ws_one", { index_state: "indexed", freshness: "fresh" })
      )
    mount(client)
    await user.click(screen.getByRole("button", { name: "Inspect index" }))
    await screen.findByText("unindexed · unknown")
    await user.click(screen.getByRole("button", { name: "Initialize index" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Initialize workspace index",
      })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(/state changed/)
    expect(client.codeGraphAction).not.toHaveBeenCalled()
  })

  it("does not turn a mutation ACK into terminal verified index readiness", async () => {
    const user = userEvent.setup()
    const client = mockClient()
    client.codeGraphStatus
      .mockResolvedValueOnce(status())
      .mockResolvedValueOnce(status())
      .mockResolvedValueOnce(status())
    client.codeGraphAction.mockResolvedValue({
      status: status(),
      output: "started",
    })
    mount(client)
    await user.click(screen.getByRole("button", { name: "Inspect index" }))
    await screen.findByText("unindexed · unknown")
    await user.click(screen.getByRole("button", { name: "Initialize index" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Initialize workspace index",
      })
    )
    expect(
      await screen.findByText(/terminal index readiness is not verified/)
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Sync index" })).toBeDisabled()
  })

  it("surfaces Go permission denial without claiming index completion", async () => {
    const user = userEvent.setup()
    const client = mockClient()
    client.codeGraphStatus.mockResolvedValue(status())
    client.codeGraphAction.mockRejectedValue(new Error("permission_denied"))
    mount(client)
    await user.click(screen.getByRole("button", { name: "Inspect index" }))
    await screen.findByText("unindexed · unknown")
    await user.click(screen.getByRole("button", { name: "Initialize index" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Initialize workspace index",
      })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "permission_denied"
    )
    expect(
      screen.getByText(/Operation failed or readiness remains unverified/)
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/Go verified workspace index/)
    ).not.toBeInTheDocument()
  })

  it("drops an in-flight preflight response when the workspace is replaced", async () => {
    const user = userEvent.setup()
    const client = mockClient()
    let finish!: (result: CodeGraphWorkspaceStatus) => void
    client.codeGraphStatus
      .mockResolvedValueOnce(status())
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
    const view = mount(client)
    await user.click(screen.getByRole("button", { name: "Inspect index" }))
    await screen.findByText("unindexed · unknown")
    await user.click(screen.getByRole("button", { name: "Initialize index" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Initialize workspace index",
      })
    )
    await waitFor(() => expect(client.codeGraphStatus).toHaveBeenCalledTimes(2))
    view.rerender(
      <WorkspaceCodeGraph
        client={client as unknown as WorkspaceManagementClient}
        workspaceId="ws_two"
        workspacePath="/projects/two"
        available
      />
    )
    await act(async () => finish(status()))
    expect(client.codeGraphAction).not.toHaveBeenCalled()
    expect(screen.queryByText("unindexed · unknown")).toBeNull()
  })

  it("requires the current workspace and indexed state to verify sync", () => {
    const indexed = status("ws_one", {
      index_state: "indexed",
      freshness: "dirty",
    })
    expect(codeGraphActionAllowed(indexed, "sync", "ws_one", "")).toBe(true)
    expect(codeGraphActionAllowed(indexed, "sync", "ws_two", "")).toBe(false)
    expect(codeGraphVerified(indexed, "sync", "ws_one", "")).toBe(false)
    expect(
      codeGraphVerified(
        { ...indexed, freshness: "fresh" },
        "sync",
        "ws_one",
        ""
      )
    ).toBe(true)
    expect(codeGraphActionAllowed(status(), "sync", "ws_one", "")).toBe(false)
  })
})
