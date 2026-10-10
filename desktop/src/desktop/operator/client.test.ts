import { beforeEach, describe, expect, it, vi } from "vitest"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@/desktop/native", () => ({
  invokeDesktopRuntimeOperation: invoke,
}))

import {
  cancelOperatorAgent,
  listOperatorAgents,
  listOperatorRequests,
  resolveOperatorRequest,
  revokeOperatorGrant,
  sendOperatorAgent,
} from "./client"

describe("Desktop canonical operator target binding", () => {
  const binding = { generation: 7, runId: "run_current" }

  beforeEach(() => invoke.mockReset())

  it("binds agent mutations to the current target and run", async () => {
    invoke.mockResolvedValue({})
    await sendOperatorAgent("target_a", "agent_a", "  continue  ", binding)
    expect(invoke).toHaveBeenCalledWith(
      "managed-agent.send",
      { agent_id: "agent_a", message: "continue" },
      false,
      "target_a",
      7,
      "run_current"
    )
    await cancelOperatorAgent("target_a", "agent_a", binding)
    expect(invoke).toHaveBeenLastCalledWith(
      "managed-agent.cancel",
      { agent_id: "agent_a" },
      false,
      "target_a",
      7,
      "run_current"
    )
    await expect(
      sendOperatorAgent("target_a", "agent_a", " ", binding)
    ).rejects.toThrow("Agent message is required")
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it("keeps reviewer confirmation on the canonical operation", async () => {
    invoke.mockResolvedValue({})
    await resolveOperatorRequest(
      "target_a",
      "request_a",
      "deny",
      "not approved",
      binding
    )
    expect(invoke).toHaveBeenCalledWith(
      "request.deny",
      { ID: "request_a", Reason: "not approved", AllowSimilar: false },
      true,
      "target_a",
      7,
      "run_current"
    )
    await revokeOperatorGrant("target_a", "grant_a", "ws_a", binding)
    expect(invoke).toHaveBeenLastCalledWith(
      "request.grant.revoke",
      { id: "grant_a", workspace_id: "ws_a" },
      true,
      "target_a",
      7,
      "run_current"
    )
  })

  it("rejects malformed or oversized canonical lists rather than projecting them", async () => {
    invoke.mockResolvedValueOnce([
      {
        id: "agent_a",
        workspace_id: "ws_a",
        state: "running",
        title: "Created conversation",
        result: "private response",
      },
    ])
    const agents = await listOperatorAgents("target_a", "ws_a", binding)
    expect(agents).toHaveLength(1)
    expect(agents[0].title).toBe("Created conversation")
    expect(agents[0]).not.toHaveProperty("result")
    expect(invoke).toHaveBeenLastCalledWith(
      "managed-agent.list",
      { workspace_id: "ws_a" },
      false,
      "target_a",
      7,
      "run_current"
    )
    invoke.mockResolvedValueOnce([{ id: "request_a", status: "pending" }])
    await expect(listOperatorRequests("target_a", binding)).rejects.toThrow(
      "Invalid canonical operator row"
    )
    invoke.mockResolvedValueOnce(Array.from({ length: 501 }, () => ({})))
    await expect(
      listOperatorAgents("target_a", "ws_a", binding)
    ).rejects.toThrow("Canonical operator result exceeds the list limit")
  })
})
