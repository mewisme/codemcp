import { beforeEach, describe, expect, it, vi } from "vitest"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@/native", () => ({ invokeDesktopRuntimeOperation: invoke }))

import { readOperatorAgentReasoning } from "./client"

const id = "agent_1111111111111111"
const binding = { generation: 3, runId: "run_a" }

describe("reasoning response operator read contract", () => {
  beforeEach(() => invoke.mockReset())

  it("binds exact current runtime and validates owner-scoped entries", async () => {
    invoke.mockResolvedValue({
      entries: [{
        agent_id: id, source: "chatgpt-web", content: "visible thinking",
        turn: 1, attempt_generation: 1, sequence: 5, time: "2026-10-25T00:00:00Z",
      }],
      latest_sequence: 5, oldest_sequence: 5, history_complete: true, terminal: false,
    })
    const page = await readOperatorAgentReasoning("target_a", id, 4, binding, 1500)
    expect(page.entries[0].content).toBe("visible thinking")
    expect(invoke).toHaveBeenCalledWith(
      "managed-agent.reasoning",
      { agent_id: id, after_sequence: 4, timeout_ms: 1500 },
      false, "target_a", 3, "run_a"
    )
  })

  it("rejects foreign agent content and invalid cursors", async () => {
    invoke.mockResolvedValue({
      entries: [{
        agent_id: "agent_2222222222222222", source: "chatgpt-web", content: "foreign",
        turn: 1, attempt_generation: 1, sequence: 1, time: "2026-10-25T00:00:00Z",
      }],
      latest_sequence: 1, history_complete: true, terminal: false,
    })
    await expect(readOperatorAgentReasoning("target_a", id, 0, binding)).rejects.toThrow("Invalid canonical reasoning response")
    await expect(readOperatorAgentReasoning("target_a", id, -1, binding)).rejects.toThrow("Invalid managed-agent reasoning request")
    await expect(readOperatorAgentReasoning("target_a", id, 0, binding, 12000)).rejects.toThrow("Invalid managed-agent reasoning request")
    expect(invoke).toHaveBeenCalledTimes(1)
  })
})
