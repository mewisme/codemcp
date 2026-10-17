import { act, renderHook, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { WorkspaceManagementClient } from "./client"
import { useWorkspaceResources } from "./resources"

function client(
  list: WorkspaceManagementClient["list"],
  containers: WorkspaceManagementClient["containers"] = async () => []
): WorkspaceManagementClient {
  return {
    list,
    containers,
    show: vi.fn(),
    access: vi.fn(),
    showContainer: vi.fn(),
    memberships: vi.fn(),
    context: vi.fn(),
    codeGraphStatus: vi.fn(),
    codeGraphAction: vi.fn(),
    mutate: vi.fn(),
  }
}

describe("Workspace registry source identity and read failures", () => {
  it("clears failed records rather than keeping the previous runtime's grants or membership", async () => {
    const getWorkspaces = vi
      .fn()
      .mockResolvedValueOnce([{ id: "ws_old", path: "/old", available: true }])
      .mockRejectedValueOnce(new Error("permission denied"))
    const getContainers = vi
      .fn()
      .mockResolvedValueOnce([
        { id: "container_old", name: "Old", workspace_ids: ["ws_old"] },
      ])
      .mockRejectedValueOnce(new Error("permission denied"))
    const source = client(getWorkspaces, getContainers)
    const { result } = renderHook(() => useWorkspaceResources(source, true))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.workspaces).toHaveLength(1)
    expect(result.current.containers).toHaveLength(1)
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.workspaces).toEqual([])
    expect(result.current.containers).toEqual([])
    expect(result.current.error).toContain("permission denied")
  })

  it("never displays the old registry after a runtime client replacement or late response", async () => {
    let finish!: (
      value: Awaited<ReturnType<WorkspaceManagementClient["list"]>>
    ) => void
    const oldRead = vi.fn(
      () =>
        new Promise<Awaited<ReturnType<WorkspaceManagementClient["list"]>>>(
          (resolve) => {
            finish = resolve
          }
        )
    )
    const old = client(oldRead)
    const newer = client(async () => [
      { id: "ws_new", path: "/new", available: true },
    ])
    const { result, rerender } = renderHook(
      ({ current }) => useWorkspaceResources(current, true),
      { initialProps: { current: old } }
    )
    await waitFor(() => expect(oldRead).toHaveBeenCalledOnce())
    rerender({ current: newer })
    expect(result.current.workspaces).toEqual([])
    await act(async () => {
      finish([{ id: "ws_old", path: "/old", available: true }])
    })
    await waitFor(() =>
      expect(result.current.workspaces.map((item) => item.id)).toEqual([
        "ws_new",
      ])
    )
    expect(result.current.workspaces.some((item) => item.id === "ws_old")).toBe(
      false
    )
  })

  it("does not expose stale registered workspaces after disconnect", async () => {
    const source = client(async () => [
      { id: "ws_old", path: "/old", available: true },
    ])
    const { result, rerender } = renderHook(
      ({ connected }) => useWorkspaceResources(source, connected),
      { initialProps: { connected: true } }
    )
    await waitFor(() => expect(result.current.workspaces).toHaveLength(1))
    rerender({ connected: false })
    expect(result.current.workspaces).toEqual([])
    expect(result.current.containers).toEqual([])
  })
})
