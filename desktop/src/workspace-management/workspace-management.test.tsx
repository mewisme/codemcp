import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useEffect } from "react"
import {
  MemoryRouter,
  type NavigateFunction,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom"
import { describe, expect, it, vi } from "vitest"

import type { Workspace } from "@/lib/runtime-domain"

import type {
  WorkspaceContainer,
  WorkspaceManagementClient,
  WorkspaceOperation,
} from "./client"
import { DesktopWorkspaceManagement } from "./index"

const initialWorkspaces: Workspace[] = [
  {
    id: "ws_alpha",
    path: "/projects/alpha",
    available: true,
    allow_dirs: ["/shared/data"],
    legacy_ids: ["legacy_alpha"],
  },
  {
    id: "ws_beta",
    path: "/projects/beta",
    available: false,
    error: "Root missing",
  },
]
const initialContainers: WorkspaceContainer[] = [
  { id: "container_one", name: "Engineering", workspace_ids: ["ws_alpha"] },
  { id: "container_two", name: "Archived", workspace_ids: [] },
]

function createClient() {
  let workspaces = structuredClone(initialWorkspaces)
  let containers = structuredClone(initialContainers)
  const mutate = vi.fn(
    async (operation: WorkspaceOperation, input: Record<string, unknown>) => {
      switch (operation) {
        case "workspace.register": {
          const path = String(input.Path)
          workspaces = [
            ...workspaces,
            { id: "ws_registered", path, available: true },
          ]
          return workspaces.at(-1)
        }
        case "workspace.relocate": {
          const current = workspaces.find(
            (item) => item.id === input.workspace_id
          )!
          const after = { ...current, id: "ws_moved", path: String(input.path) }
          workspaces = workspaces.map((item) =>
            item.id === current.id ? after : item
          )
          return { before: current, after }
        }
        case "workspace.access.add":
        case "workspace.access.remove": {
          workspaces = workspaces.map((item) => {
            if (item.id !== input.ID) return item
            return {
              ...item,
              allow_dirs: operation.endsWith("add")
                ? [...(item.allow_dirs ?? []), String(input.Path)]
                : (item.allow_dirs ?? []).filter((dir) => dir !== input.Path),
            }
          })
          return workspaces.find((item) => item.id === input.ID)
        }
        case "workspace.unregister":
        case "workspace.purge":
          workspaces = workspaces.filter(
            (item) => item.id !== (input.ID ?? input.Target)
          )
          return { deleted: true }
        case "workspace.container.create":
          containers = [
            ...containers,
            {
              id: "container_new",
              name: String(input.Name),
              workspace_ids: [],
            },
          ]
          return containers.at(-1)
        case "workspace.container.rename":
          containers = containers.map((item) =>
            item.id === input.ID ? { ...item, name: String(input.Name) } : item
          )
          return containers.find((item) => item.id === input.ID)
        case "workspace.container.delete":
          containers = containers.filter((item) => item.id !== input.ID)
          return { deleted: true }
        case "workspace.container.add":
        case "workspace.container.remove":
          containers = containers.map((item) =>
            item.id === input.ContainerID
              ? {
                  ...item,
                  workspace_ids: operation.endsWith("add")
                    ? [
                        ...(item.workspace_ids ?? []),
                        ...(input.WorkspaceIDs as string[]),
                      ]
                    : (item.workspace_ids ?? []).filter(
                        (id) => !(input.WorkspaceIDs as string[]).includes(id)
                      ),
                }
              : item
          )
          return containers.find((item) => item.id === input.ContainerID)
      }
    }
  )
  const client: WorkspaceManagementClient = {
    list: vi.fn(async () => structuredClone(workspaces)),
    show: vi.fn(async (id) => {
      const workspace = workspaces.find((item) => item.id === id)
      if (!workspace) throw new Error("not_found")
      return structuredClone(workspace)
    }),
    access: vi.fn(async (id) => {
      const workspace = workspaces.find((item) => item.id === id)
      if (!workspace) throw new Error("not_found")
      return [...(workspace.allow_dirs ?? [])]
    }),
    containers: vi.fn(async () => structuredClone(containers)),
    showContainer: vi.fn(async (id) => {
      const container = containers.find((item) => item.id === id)
      if (!container) throw new Error("not_found")
      return structuredClone(container)
    }),
    memberships: vi.fn(async (id) =>
      structuredClone(
        containers.filter((item) => item.workspace_ids?.includes(id))
      )
    ),
    context: vi.fn(async (id) => ({
      workspace_id: id,
      tools: ["project_context"],
      rules: 4,
    })),
    codeGraphStatus: vi.fn(),
    codeGraphAction: vi.fn(),
    mutate,
  }
  return { client, mutate }
}

let navigateInTest: NavigateFunction
function LocationMarker() {
  const location = useLocation()
  const navigate = useNavigate()
  useEffect(() => {
    navigateInTest = navigate
  }, [navigate])
  return <output data-testid="workspace-route">{location.pathname}</output>
}

function setup({
  initial = "/workspaces",
  phase = "connected",
  client = createClient().client,
}: {
  initial?: string
  phase?: "connected" | "disconnected"
  client?: WorkspaceManagementClient
} = {}) {
  const user = userEvent.setup()
  render(
    <MemoryRouter initialEntries={[initial]}>
      <LocationMarker />
      <Routes>
        <Route
          path="/workspaces/*"
          element={
            <DesktopWorkspaceManagement
              phase={phase}
              binding={{
                targetId: "target_one",
                generation: 5,
                runId: "run_a",
              }}
              client={client}
            />
          }
        />
      </Routes>
    </MemoryRouter>
  )
  return { user, client, mutate: client.mutate }
}

describe("Desktop workspace management", () => {
  it("fills the page with flexible resource panels without viewport height caps", async () => {
    setup({ initial: "/workspaces/ws_alpha" })
    await screen.findByText("Legacy workspace IDs")
    const page = document.querySelector("[data-workspace-management]")
    const columns = page?.querySelector("[data-workspace-management-columns]")
    const list = page?.querySelector("[data-workspace-list]")
    const inspector = page?.querySelector("[data-workspace-inspector]")
    const inspectorHeader = inspector?.querySelector(
      "[data-slot=card-header]"
    ) as HTMLElement

    expect(page).toHaveClass("h-full", "min-h-0")
    expect(columns).toHaveClass("flex-1", "items-stretch")
    expect(list).toHaveClass("h-full", "min-h-0")
    expect(inspector).toHaveClass("h-full", "min-h-0")
    expect(
      within(inspectorHeader).getByRole("button", { name: "Workspace actions" })
    ).toBeInTheDocument()
    expect(list?.className).not.toContain("100dvh")
    expect(inspector?.className).not.toContain("max-h-")
  })

  it("does not claim access was granted when Go rejects the operator mutation", async () => {
    const { client, mutate } = createClient()
    mutate.mockRejectedValueOnce(new Error("permission_denied"))
    const { user } = setup({ client, initial: "/workspaces/ws_alpha" })
    await screen.findByText("Legacy workspace IDs")
    await user.click(screen.getByRole("tab", { name: "Access" }))
    await user.click(screen.getByRole("button", { name: "Allow directory" }))
    await user.type(
      screen.getByRole("textbox", { name: "Directory path" }),
      "/restricted"
    )
    await user.click(screen.getByRole("button", { name: "Allow directory" }))
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "workspace.access.add",
        { ID: "ws_alpha", Path: "/restricted" },
        false
      )
    )
    expect(screen.queryByText("/restricted")).not.toBeInTheDocument()
    expect(
      screen.getByRole("dialog", { name: "Allow directory" })
    ).toBeInTheDocument()
  })
  it("drops delayed workspace verification after switching the inspected resource", async () => {
    const { client, mutate } = createClient()
    let complete!: (value: Workspace) => void
    vi.mocked(client.show).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve
        })
    )
    const { user } = setup({ client, initial: "/workspaces/ws_alpha" })
    await screen.findByText("Legacy workspace IDs")
    await user.click(screen.getByRole("button", { name: "Workspace actions" }))
    await user.click(screen.getByRole("menuitem", { name: "Unregister" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Unregister",
      })
    )
    await waitFor(() => expect(client.show).toHaveBeenCalledWith("ws_alpha"))
    await act(async () => {
      navigateInTest("/workspaces/ws_beta")
    })
    await act(async () => {
      complete({ ...initialWorkspaces[0] })
    })
    expect(screen.getByTestId("workspace-route")).toHaveTextContent(
      "/workspaces/ws_beta"
    )
    expect(mutate).not.toHaveBeenCalled()
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })
  it("requires explicit review before a conflict-resolution relocation", async () => {
    const { user, mutate } = setup({ initial: "/workspaces/ws_alpha" })
    await screen.findByText("Legacy workspace IDs")
    await user.click(screen.getByRole("button", { name: "Workspace actions" }))
    await user.click(screen.getByRole("menuitem", { name: "Relocate" }))
    const path = screen.getByRole("textbox", { name: "New workspace path" })
    await user.clear(path)
    await user.type(path, "/projects/merged")
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Duplicate workspace state" }),
      "merge"
    )
    expect(
      screen.getByRole("button", { name: "Relocate workspace" })
    ).toBeDisabled()
    await user.click(
      screen.getByRole("checkbox", {
        name: "Confirm workspace state conflict resolution",
      })
    )
    await user.click(screen.getByRole("button", { name: "Relocate workspace" }))
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "workspace.relocate",
        {
          workspace_id: "ws_alpha",
          path: "/projects/merged",
          resolution: "merge",
        },
        false
      )
    )
  })

  it("fails closed when a resource disappeared before a destructive confirmation", async () => {
    const { client, mutate } = createClient()
    vi.mocked(client.show).mockRejectedValueOnce(new Error("not_found"))
    const { user } = setup({ client, initial: "/workspaces/ws_alpha" })
    await screen.findByText("Legacy workspace IDs")
    await user.click(screen.getByRole("button", { name: "Workspace actions" }))
    await user.click(screen.getByRole("menuitem", { name: "Unregister" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Unregister",
      })
    )
    await waitFor(() => expect(client.show).toHaveBeenCalledWith("ws_alpha"))
    expect(mutate).not.toHaveBeenCalled()
    expect(screen.getByTestId("workspace-route")).toHaveTextContent(
      "/workspaces/ws_alpha"
    )
  })

  it("unregisters the selected workspace only after explicit dialog confirmation", async () => {
    const { user, mutate } = setup({ initial: "/workspaces/ws_alpha" })
    await screen.findByText("Legacy workspace IDs")
    await user.click(screen.getByRole("button", { name: "Workspace actions" }))
    await user.click(screen.getByRole("menuitem", { name: "Unregister" }))
    const dialog = screen.getByRole("alertdialog")
    expect(mutate).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole("button", { name: "Unregister" }))
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "workspace.unregister",
        { ID: "ws_alpha" },
        false
      )
    )
    expect(screen.getByTestId("workspace-route")).toHaveTextContent(
      "/workspaces"
    )
  })

  it("rejects a membership change when Go reports a newer container membership", async () => {
    const { client, mutate } = createClient()
    vi.mocked(client.showContainer).mockResolvedValueOnce({
      id: "container_one",
      name: "Engineering",
      workspace_ids: ["ws_alpha", "ws_beta"],
    })
    const { user } = setup({
      client,
      initial: "/workspaces/containers/container_one",
    })
    await user.click(await screen.findByRole("tab", { name: "Members" }))
    const detail = document.querySelector(
      "[data-workspace-inspector]"
    ) as HTMLElement
    const beta = within(detail)
      .getByText("ws_beta")
      .closest("div.rounded-md") as HTMLElement
    await user.click(within(beta).getByRole("button", { name: "Add" }))
    await waitFor(() =>
      expect(client.showContainer).toHaveBeenCalledWith("container_one")
    )
    expect(mutate).not.toHaveBeenCalled()
  })
  it("shows context transfer progress and cancels an ongoing download", async () => {
    const { client } = createClient()
    let complete: ((value: unknown) => void) | undefined
    vi.mocked(client.context).mockImplementation((_workspaceId, onProgress) => {
      onProgress?.(12, 48)
      return new Promise((resolve) => {
        complete = resolve
      })
    })
    const { user } = setup({ client })
    await user.click(
      await screen.findByRole("button", { name: "Inspect workspace ws_alpha" })
    )
    await user.click(screen.getByRole("tab", { name: "Context" }))
    await user.click(screen.getByRole("button", { name: "Build context" }))
    expect(screen.getByText("Receiving context · 25%")).toBeInTheDocument()
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "25"
    )
    const signal = vi.mocked(client.context).mock.calls[0][2]
    expect(signal?.aborted).toBe(false)
    await user.click(screen.getByRole("button", { name: "Cancel transfer" }))
    expect(signal?.aborted).toBe(true)
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
    await act(async () => {
      complete?.({
        workspace_id: "ws_alpha",
        instructions_text: "stale after cancel",
      })
    })
    expect(document.querySelector("[data-workspace-context]")).toBeNull()
    expect(screen.getByRole("button", { name: "Build context" })).toBeEnabled()
  })

  it("discards a context snapshot if the inspected workspace changes while downloading", async () => {
    const { client } = createClient()
    let finishContext: ((value: unknown) => void) | undefined
    vi.mocked(client.context).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishContext = resolve
        })
    )
    const { user } = setup({ client })
    await user.click(
      await screen.findByRole("button", { name: "Inspect workspace ws_alpha" })
    )
    await user.click(screen.getByRole("tab", { name: "Context" }))
    await user.click(screen.getByRole("button", { name: "Build context" }))
    await user.click(
      screen.getByRole("button", { name: "Inspect workspace ws_beta" })
    )
    await act(async () => {
      finishContext?.({ workspace_id: "ws_alpha", instructions_text: "stale" })
    })
    expect(screen.getByTestId("workspace-route")).toHaveTextContent(
      "/workspaces/ws_beta"
    )
    expect(document.querySelector("[data-workspace-context]")).toBeNull()
  })
  it("opens a workspace child route with overview, access, containers and context", async () => {
    const { user, client } = setup()
    expect(
      await screen.findByRole("button", { name: "Inspect workspace ws_alpha" })
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Inspect workspace ws_alpha" })
    )
    expect(screen.getByTestId("workspace-route")).toHaveTextContent(
      "/workspaces/ws_alpha"
    )
    const detail = document.querySelector(
      "[data-workspace-inspector]"
    ) as HTMLElement
    expect(within(detail).getByText("legacy_alpha")).toBeInTheDocument()
    await user.click(within(detail).getByRole("tab", { name: "Access" }))
    expect(within(detail).getByText("/shared/data")).toBeInTheDocument()
    await user.click(within(detail).getByRole("tab", { name: "Containers" }))
    expect(within(detail).getByText("Engineering")).toBeInTheDocument()
    await user.click(within(detail).getByRole("tab", { name: "Context" }))
    await user.click(
      within(detail).getByRole("button", { name: "Build context" })
    )
    expect(
      await within(detail).findByRole("tab", { name: "Tree" })
    ).toBeInTheDocument()
    await user.click(within(detail).getByRole("tab", { name: "Raw" }))
    expect(within(detail).getByRole("code")).toHaveTextContent(
      '"workspace_id": "ws_alpha"'
    )
    expect(client.context).toHaveBeenCalledWith(
      "ws_alpha",
      expect.any(Function),
      expect.any(AbortSignal),
      expect.objectContaining({
        IncludeGit: true,
        IncludeMemory: true,
        IncludeSkills: true,
      })
    )
    await user.click(
      within(detail).getByRole("button", { name: "Close workspace inspector" })
    )
    expect(screen.getByTestId("workspace-route")).toHaveTextContent(
      "/workspaces"
    )
    expect(document.querySelector("[data-workspace-inspector]")).toBeNull()
  })

  it("registers a new workspace and refreshes the canonical registry", async () => {
    const { user, client, mutate } = setup()
    await screen.findByRole("button", { name: "Inspect workspace ws_alpha" })
    await user.click(screen.getByRole("button", { name: /^Register$/ }))
    await user.type(
      screen.getByRole("textbox", { name: "Workspace path" }),
      "/projects/new"
    )
    await user.click(screen.getByRole("button", { name: "Register workspace" }))
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "workspace.register",
        { Path: "/projects/new" },
        false
      )
    )
    expect(
      await screen.findByRole("button", {
        name: "Inspect workspace ws_registered",
      })
    ).toBeInTheDocument()
    expect(client.list).toHaveBeenCalledTimes(2)
  })

  it("relocates workspace using the canonical ID, keeps detail route and updates access roots", async () => {
    const { user, mutate } = setup({ initial: "/workspaces/ws_alpha" })
    const detail = await screen.findByTestId("workspace-route")
    expect(detail).toHaveTextContent("/workspaces/ws_alpha")
    await user.click(screen.getByRole("button", { name: "Workspace actions" }))
    await user.click(screen.getByRole("menuitem", { name: "Relocate" }))
    const pathInput = screen.getByRole("textbox", {
      name: "New workspace path",
    })
    await user.clear(pathInput)
    await user.type(pathInput, "/projects/moved")
    await user.click(screen.getByRole("button", { name: "Relocate workspace" }))
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "workspace.relocate",
        { workspace_id: "ws_alpha", path: "/projects/moved" },
        false
      )
    )
    await waitFor(() =>
      expect(screen.getByTestId("workspace-route")).toHaveTextContent(
        "/workspaces/ws_moved"
      )
    )
    await user.click(screen.getByRole("tab", { name: "Access" }))
    await user.click(screen.getByRole("button", { name: "Allow directory" }))
    await user.type(
      screen.getByRole("textbox", { name: "Directory path" }),
      "/other/root"
    )
    await user.click(screen.getByRole("button", { name: "Allow directory" }))
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "workspace.access.add",
        { ID: "ws_moved", Path: "/other/root" },
        false
      )
    )
    expect(await screen.findByText("/other/root")).toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Revoke access /other/root" })
    )
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "workspace.access.remove",
        { ID: "ws_moved", Path: "/other/root" },
        false
      )
    )
  })

  it("distinguishes unregister from purge and requires typed ID before purging", async () => {
    const { user, mutate } = setup({ initial: "/workspaces/ws_alpha" })
    expect(await screen.findByText("Legacy workspace IDs")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Workspace actions" }))
    await user.click(screen.getByRole("menuitem", { name: "Purge state" }))
    expect(
      screen.getByRole("button", { name: "Purge local state" })
    ).toBeDisabled()
    await user.type(
      screen.getByRole("textbox", { name: "Confirm workspace ID" }),
      "wrong"
    )
    expect(
      screen.getByRole("button", { name: "Purge local state" })
    ).toBeDisabled()
    await user.clear(
      screen.getByRole("textbox", { name: "Confirm workspace ID" })
    )
    await user.type(
      screen.getByRole("textbox", { name: "Confirm workspace ID" }),
      "ws_alpha"
    )
    await user.click(screen.getByRole("button", { name: "Purge local state" }))
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "workspace.purge",
        { Target: "ws_alpha", Confirm: true },
        true
      )
    )
    expect(screen.getByTestId("workspace-route")).toHaveTextContent(
      "/workspaces"
    )
  })

  it("creates, renames and deletes containers without touching registered workspaces", async () => {
    const { user, mutate } = setup({ initial: "/workspaces/containers" })
    expect(
      await screen.findByRole("button", {
        name: "Inspect container container_one",
      })
    ).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "New container" }))
    await user.type(
      screen.getByRole("textbox", { name: "Container name" }),
      "Platform"
    )
    await user.click(screen.getByRole("button", { name: "Create container" }))
    expect(
      await screen.findByRole("button", {
        name: "Inspect container container_new",
      })
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Inspect container container_new" })
    )
    await user.click(screen.getByRole("button", { name: "Container actions" }))
    await user.click(screen.getByRole("menuitem", { name: "Rename" }))
    const field = screen.getByRole("textbox", { name: "Container name" })
    await user.clear(field)
    await user.type(field, "Platform Core")
    await user.click(screen.getByRole("button", { name: "Rename container" }))
    await waitFor(() =>
      expect(
        screen.getAllByText("Platform Core").length
      ).toBeGreaterThanOrEqual(1)
    )
    await user.click(screen.getByRole("button", { name: "Container actions" }))
    await user.click(screen.getByRole("menuitem", { name: "Delete" }))
    await user.click(screen.getByRole("button", { name: "Delete container" }))
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "workspace.container.delete",
        { ID: "container_new" },
        true
      )
    )
    expect(
      await screen.findByRole("button", {
        name: "Inspect container container_one",
      })
    ).toBeInTheDocument()
    expect(screen.getByTestId("workspace-route")).toHaveTextContent(
      "/workspaces/containers"
    )
  })

  it("assigns and removes members from both container and workspace views", async () => {
    const { user, mutate } = setup({
      initial: "/workspaces/containers/container_one",
    })
    await user.click(await screen.findByRole("tab", { name: "Members" }))
    const members = document.querySelector(
      "[data-workspace-inspector]"
    ) as HTMLElement
    const betaRow = within(members)
      .getByText("ws_beta")
      .closest("div.rounded-md")!
    await user.click(
      within(betaRow as HTMLElement).getByRole("button", { name: "Add" })
    )
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "workspace.container.add",
        { ContainerID: "container_one", WorkspaceIDs: ["ws_beta"] },
        false
      )
    )
    await user.click(
      within(betaRow as HTMLElement).getByRole("button", { name: "Remove" })
    )
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith(
        "workspace.container.remove",
        { ContainerID: "container_one", WorkspaceIDs: ["ws_beta"] },
        false
      )
    )
  })

  it("does not issue queries or enable mutations while disconnected", async () => {
    const { client } = setup({ phase: "disconnected" })
    expect(await screen.findByText("No workspaces yet")).toBeInTheDocument()
    expect(client.list).not.toHaveBeenCalled()
    expect(client.containers).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: /^Register$/ })).toBeDisabled()
  })
})
