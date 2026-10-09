import { beforeEach, describe, expect, it, vi } from "vitest"
import { invokeDesktopRuntimeOperation } from "@/desktop/native"
import {
  createWorkspaceManagementClient,
  workspaceMutationInput,
} from "./client"

vi.mock("@/desktop/native", () => ({
  invokeDesktopRuntimeOperation: vi.fn(),
}))

describe("Workspace management canonical operation client", () => {
  beforeEach(() => {
    vi.mocked(invokeDesktopRuntimeOperation).mockReset()
    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValue([])
  })

  it("binds reads, context preview and mutations to the current runtime identity", async () => {
    const client = createWorkspaceManagementClient({
      targetId: "runtime_target",
      generation: 8,
      runId: "run_14",
    })
    await client.list()
    await client.containers()
    await client.context("workspace_a")
    await client.mutate("workspace.register", { Path: "/projects/a" })
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      1,
      "workspace.list",
      undefined,
      false,
      "runtime_target",
      8,
      "run_14"
    )
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      2,
      "workspace.container.list",
      undefined,
      false,
      "runtime_target",
      8,
      "run_14"
    )
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      3,
      "project.context.read",
      { WorkspaceID: "workspace_a", Options: {} },
      false,
      "runtime_target",
      8,
      "run_14"
    )
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      4,
      "workspace.register",
      { Path: "/projects/a" },
      false,
      "runtime_target",
      8,
      "run_14"
    )
  })

  it.each([
    [
      "register",
      "",
      "/project/new",
      "workspace.register",
      { Path: "/project/new" },
      false,
    ],
    [
      "relocate",
      "ws_a",
      "/new/root",
      "workspace.relocate",
      { workspace_id: "ws_a", path: "/new/root" },
      false,
    ],
    [
      "access-add",
      "ws_a",
      "/additional",
      "workspace.access.add",
      { ID: "ws_a", Path: "/additional" },
      false,
    ],
    [
      "access-remove",
      "ws_a",
      "/additional",
      "workspace.access.remove",
      { ID: "ws_a", Path: "/additional" },
      false,
    ],
    ["unregister", "ws_a", "", "workspace.unregister", { ID: "ws_a" }, false],
    [
      "purge",
      "ws_a",
      "",
      "workspace.purge",
      { Target: "ws_a", Confirm: true },
      true,
    ],
    [
      "container-create",
      "",
      "Developers",
      "workspace.container.create",
      { Name: "Developers" },
      false,
    ],
    [
      "container-rename",
      "group_a",
      "Engineers",
      "workspace.container.rename",
      { ID: "group_a", Name: "Engineers" },
      false,
    ],
    [
      "container-delete",
      "group_a",
      "",
      "workspace.container.delete",
      { ID: "group_a" },
      true,
    ],
    [
      "container-add",
      "group_a",
      "ws_a",
      "workspace.container.add",
      { ContainerID: "group_a", WorkspaceIDs: ["ws_a"] },
      false,
    ],
    [
      "container-remove",
      "group_a",
      "ws_a",
      "workspace.container.remove",
      { ContainerID: "group_a", WorkspaceIDs: ["ws_a"] },
      false,
    ],
  ] as const)(
    "%s maps to Go canonical operation and input",
    (action, id, value, operation, input, confirmed) => {
      expect(workspaceMutationInput(action, id, value)).toEqual({
        operation,
        input,
        confirmed,
      })
    }
  )
})
