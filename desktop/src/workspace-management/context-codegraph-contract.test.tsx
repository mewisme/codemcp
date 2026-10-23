import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type {
  CodeGraphWorkspaceStatus,
  WorkspaceManagementClient,
} from "./client"
import { WorkspaceCodeGraph } from "./codegraph"
import { WorkspaceContextControls } from "./context-controls"

function indexed(
  overrides: Partial<CodeGraphWorkspaceStatus> = {}
): CodeGraphWorkspaceStatus {
  return {
    workspace_id: "ws_one",
    project_path: "/projects/one",
    relative_path: ".",
    index_state: "indexed",
    freshness: "dirty",
    runtime: {
      enabled: true,
      managed_installed: true,
      managed_supported: true,
      resolution: { source: "managed", verified: true },
    },
    ...overrides,
  }
}

function codeGraphClient() {
  return {
    codeGraphStatus: vi.fn<WorkspaceManagementClient["codeGraphStatus"]>(),
    codeGraphAction: vi.fn<WorkspaceManagementClient["codeGraphAction"]>(),
  }
}

function mountGraph(client: ReturnType<typeof codeGraphClient>) {
  return render(
    <WorkspaceCodeGraph
      client={client as unknown as WorkspaceManagementClient}
      workspaceId="ws_one"
      workspacePath="/projects/one"
      available
    />
  )
}

describe("Workspace context and CodeGraph negative-path regression", () => {
  it("requires explicit sync confirmation, rechecks Go status and preserves typed skipped outcome", async () => {
    const user = userEvent.setup()
    const client = codeGraphClient()
    client.codeGraphStatus
      .mockResolvedValueOnce(indexed())
      .mockResolvedValueOnce(indexed())
      .mockResolvedValueOnce(indexed({ freshness: "fresh" }))
    client.codeGraphAction.mockResolvedValue({
      status: indexed({ freshness: "fresh" }),
      skipped: true,
      reason: "already synchronized",
      output: "no changes",
    })
    mountGraph(client)

    await user.click(screen.getByRole("button", { name: "Inspect index" }))
    await screen.findByText("indexed · dirty")
    await user.click(screen.getByRole("button", { name: "Sync index" }))
    expect(client.codeGraphAction).not.toHaveBeenCalled()
    const confirmation = screen.getByRole("alertdialog")
    expect(confirmation).toHaveTextContent("workspace-managed configuration")
    await user.click(
      within(confirmation).getByRole("button", { name: "Sync workspace index" })
    )

    await waitFor(() =>
      expect(client.codeGraphAction).toHaveBeenCalledWith("sync", "ws_one", "")
    )
    expect(
      await screen.findByText("sync skipped: already synchronized")
    ).toBeInTheDocument()
    expect(screen.getByText("indexed · fresh")).toBeInTheDocument()
    expect(client.codeGraphStatus).toHaveBeenCalledTimes(3)
    expect(screen.getByText("Go operation output")).toBeInTheDocument()
  })

  it("rejects a changed project before sync without dispatching the operation", async () => {
    const user = userEvent.setup()
    const client = codeGraphClient()
    client.codeGraphStatus
      .mockResolvedValueOnce(indexed())
      .mockResolvedValueOnce(indexed({ project_path: "/projects/other" }))
    mountGraph(client)
    await user.click(screen.getByRole("button", { name: "Inspect index" }))
    await screen.findByText("indexed · dirty")
    await user.click(screen.getByRole("button", { name: "Sync index" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Sync workspace index",
      })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent("state changed")
    expect(client.codeGraphAction).not.toHaveBeenCalled()
  })

  it("invalidates a stale status when the project subdirectory changes", async () => {
    const user = userEvent.setup()
    const client = codeGraphClient()
    let finish!: (status: CodeGraphWorkspaceStatus) => void
    client.codeGraphStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    mountGraph(client)
    await user.click(screen.getByRole("button", { name: "Inspect index" }))
    await waitFor(() =>
      expect(client.codeGraphStatus).toHaveBeenCalledWith("ws_one", "")
    )
    const project = screen.getByRole("textbox", {
      name: "CodeGraph project subdirectory",
    })
    expect(project).toBeDisabled()
    await act(async () => finish(indexed()))
    await screen.findByText("indexed · dirty")
    await user.type(project, "src")
    expect(screen.queryByText("indexed · dirty")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Sync index" })).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "Inspect index" }))
    expect(client.codeGraphStatus).toHaveBeenLastCalledWith("ws_one", "src")
    expect(client.codeGraphAction).not.toHaveBeenCalled()
  })

  it("does not claim sync success on a typed result from a different workspace", async () => {
    const user = userEvent.setup()
    const client = codeGraphClient()
    client.codeGraphStatus.mockResolvedValue(indexed())
    client.codeGraphAction.mockResolvedValue({
      status: indexed({ workspace_id: "ws_other", freshness: "fresh" }),
    })
    mountGraph(client)
    await user.click(screen.getByRole("button", { name: "Inspect index" }))
    await screen.findByText("indexed · dirty")
    await user.click(screen.getByRole("button", { name: "Sync index" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Sync workspace index",
      })
    )
    expect(
      await screen.findByText(/terminal index readiness is not verified/)
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/Go verified workspace index/)
    ).not.toBeInTheDocument()
  })

  it("shows Go context truncation and diagnostics without representing the snapshot as complete", async () => {
    const user = userEvent.setup()
    const onRead = vi.fn()
    const value = {
      summary: {
        instruction_bytes: 64,
        memory_bytes: 24,
        rules: 3,
        skills: 1,
        memory_files: [{ path: "memory.md", truncated: true }],
      },
      instruction_context: {
        instruction_truncated: true,
        integration_diagnostics: [
          {
            id: "codegraph",
            state: "unavailable",
            message: "executable not verified",
          },
        ],
        instruction_budget: [
          { title: "Rules", included: false },
          { title: "Memory", included: true, truncated: true },
        ],
      },
    }
    const view = render(
      <WorkspaceContextControls
        value={null}
        loading={false}
        progress={null}
        onRead={onRead}
        onCancel={vi.fn()}
      />
    )
    await user.click(screen.getByRole("button", { name: "Build context" }))
    expect(onRead).toHaveBeenCalledWith(
      expect.objectContaining({
        IncludeGit: true,
        IncludeMemory: true,
        IncludeSkills: true,
      })
    )
    view.rerender(
      <WorkspaceContextControls
        value={value}
        loading={false}
        progress={null}
        onRead={onRead}
        onCancel={vi.fn()}
      />
    )
    expect(
      screen.getByText(/Instruction preview was truncated/)
    ).toBeInTheDocument()
    expect(
      screen.getByText(/codegraph: executable not verified/)
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Rules: excluded by context budget/)
    ).toBeInTheDocument()
    expect(screen.getByText(/Memory: truncated/)).toBeInTheDocument()
    expect(
      screen.getByText(/Memory file truncated: memory.md/)
    ).toBeInTheDocument()

    await user.clear(
      screen.getByRole("textbox", { name: "Project context subdirectory" })
    )
    await user.type(
      screen.getByRole("textbox", { name: "Project context subdirectory" }),
      "src"
    )
    expect(
      screen.getByText(/Preview uses previous options/)
    ).toBeInTheDocument()
  })

  it("refuses invalid context limits before dispatching a context transfer", async () => {
    const user = userEvent.setup()
    const onRead = vi.fn()
    render(
      <WorkspaceContextControls
        value={null}
        loading={false}
        progress={null}
        onRead={onRead}
        onCancel={vi.fn()}
      />
    )
    const limit = screen.getByRole("spinbutton", {
      name: "Maximum context instruction bytes",
    })
    await user.clear(limit)
    await user.type(limit, "0")
    expect(screen.getByRole("button", { name: "Build context" })).toBeDisabled()
    expect(onRead).not.toHaveBeenCalled()
  })
})
