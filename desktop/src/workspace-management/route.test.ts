import { describe, expect, it } from "vitest"

import type { Workspace } from "@/lib/runtime-domain"

import type { WorkspaceContainer } from "./client"
import { readRoute, resourcePath } from "./route"
import { selectWorkspaceResources } from "./selectors"

describe("Workspace route and selection", () => {
  const workspaces: Workspace[] = [
    { id: "ws:alpha", path: "/home/shared/Alpha Project", available: true },
    { id: "ws:beta", path: "/home/shared/Beta", available: false },
  ]
  const containers: WorkspaceContainer[] = [
    { id: "group/east", name: "Engineering", workspace_ids: ["ws:alpha"] },
  ]

  it("round-trips encoded IDs and preserves independent workspace and container routes", () => {
    expect(readRoute(resourcePath("workspaces", "ws:alpha"))).toEqual({
      kind: "workspaces",
      id: "ws:alpha",
    })
    expect(readRoute(resourcePath("containers", "group/east"))).toEqual({
      kind: "containers",
      id: "group/east",
    })
    expect(readRoute(resourcePath("workspaces"))).toEqual({
      kind: "workspaces",
      id: null,
    })
    expect(readRoute(resourcePath("containers"))).toEqual({
      kind: "containers",
      id: null,
    })
  })

  it("keeps selection independent from case-insensitive search results", () => {
    const rows = selectWorkspaceResources(
      "workspaces",
      "ws:alpha",
      workspaces,
      containers,
      "beTA"
    )
    expect(rows.selectedWorkspace?.id).toBe("ws:alpha")
    expect(rows.selectedContainer).toBeNull()
    expect(rows.filtered.map((item) => item.id)).toEqual(["ws:beta"])
    const container = selectWorkspaceResources(
      "containers",
      "group/east",
      workspaces,
      containers,
      "engineering"
    )
    expect(container.selectedWorkspace).toBeNull()
    expect(container.selectedContainer?.id).toBe("group/east")
    expect(container.filtered.map((item) => item.id)).toEqual(["group/east"])
    expect(
      selectWorkspaceResources(
        "workspaces",
        "missing",
        workspaces,
        containers,
        ""
      ).chosen
    ).toBeNull()
  })
})
