import { beforeEach, describe, expect, it, vi } from "vitest"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@/native", () => ({
  invokeDesktopRuntimeOperation: invoke,
}))

import {
  cancelOperatorAgent,
  getApprovalExplainStatus,
  listOperatorAgents,
  listOperatorRequests,
  resolveOperatorRequest,
  revokeOperatorGrant,
  sendOperatorAgent,
  spawnOperatorAgent,
  triggerApprovalExplanation,
  viewApprovalExplanation,
  waitOperatorAgent,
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

  it("binds managed-agent spawn and bounded revision wait without inventing retries", async () => {
    invoke.mockResolvedValue({
      id: "agent_new",
      workspace_id: "ws_one",
      state: "starting",
    })
    await spawnOperatorAgent(
      "target_a",
      {
        workspaceId: "ws_one",
        prompt: " Review files ",
        backend: "codex",
      },
      binding
    )
    expect(invoke).toHaveBeenLastCalledWith(
      "managed-agent.spawn",
      {
        workspace_id: "ws_one",
        prompt: "Review files",
        backend: "codex",
      },
      false,
      "target_a",
      7,
      "run_current"
    )
    await waitOperatorAgent("target_a", "agent_new", 4, binding)
    expect(invoke).toHaveBeenLastCalledWith(
      "managed-agent.wait",
      {
        agent_id: "agent_new",
        after_revision: 4,
        timeout_ms: 1000,
      },
      false,
      "target_a",
      7,
      "run_current"
    )
    expect(() =>
      spawnOperatorAgent("target_a", { workspaceId: "", prompt: "hi" }, binding)
    ).toThrow("registered workspace")
    expect(() =>
      spawnOperatorAgent(
        "target_a",
        { workspaceId: "ws_one", prompt: "x".repeat(65537) },
        binding
      )
    ).toThrow("65536 bytes")
    expect(() =>
      waitOperatorAgent("target_a", "agent_new", -1, binding)
    ).toThrow("valid agent ID")
    expect(invoke).toHaveBeenCalledTimes(2)
  })

  it("preserves reviewer-bound explanation status, view, trigger and explicit grant approval", async () => {
    invoke.mockResolvedValue({})
    await getApprovalExplainStatus("target_a", binding)
    await viewApprovalExplanation("target_a", "approval_one", binding)
    await triggerApprovalExplanation("target_a", "approval_one", true, binding)
    await resolveOperatorRequest(
      "target_a",
      "approval_one",
      "approve",
      "",
      binding,
      true
    )
    expect(invoke.mock.calls).toEqual([
      ["request.explain.status", {}, false, "target_a", 7, "run_current"],
      [
        "request.explanation.view",
        { id: "approval_one" },
        false,
        "target_a",
        7,
        "run_current",
      ],
      [
        "request.explain",
        { id: "approval_one", retry: true },
        true,
        "target_a",
        7,
        "run_current",
      ],
      [
        "request.approve",
        { ID: "approval_one", Reason: "", AllowSimilar: true },
        true,
        "target_a",
        7,
        "run_current",
      ],
    ])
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
