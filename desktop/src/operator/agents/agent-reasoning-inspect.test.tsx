import { render, screen, waitFor, fireEvent } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import * as client from "../client"
import { AgentReasoningInspect } from "./agent-reasoning-inspect"

vi.mock("../client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client")>()
  return { ...actual, readOperatorAgentReasoning: vi.fn() }
})

const agentId = "agent_1111111111111111"
const props = {
  agentId, targetId: "target_a", generation: 3, runId: "run_a", active: true,
}

describe("agent reasoning Inspector private channel", () => {
  afterEach(() => vi.resetAllMocks())

  it("reads an explicit bound response, renders it separately and stops at terminal", async () => {
    vi.mocked(client.readOperatorAgentReasoning).mockResolvedValue({
      entries: [{
        agent_id: agentId, attempt_generation: 2, turn: 1, sequence: 1,
        source: "chatgpt-web", content: "Inspecting tool results",
        time: "2026-10-25T00:00:00Z",
      }],
      latest_sequence: 1, oldest_sequence: 1, history_complete: true, terminal: true,
    })
    render(<AgentReasoningInspect {...props} />)
    await waitFor(() => expect(screen.getByText("Inspecting tool results")).toBeInTheDocument())
    expect(client.readOperatorAgentReasoning).toHaveBeenCalledWith(
      "target_a", agentId, 0, { generation: 3, runId: "run_a" }, 1500
    )
    expect(client.readOperatorAgentReasoning).toHaveBeenCalledTimes(1)
  })

  it("discards late reasoning after target binding changes", async () => {
    let resolveFirst: ((value: client.OperatorReasoningPage) => void) | undefined
    vi.mocked(client.readOperatorAgentReasoning).mockImplementationOnce(() => (
      new Promise((resolve) => { resolveFirst = resolve })
    ))
    vi.mocked(client.readOperatorAgentReasoning).mockResolvedValue({
      entries: [], latest_sequence: 0, history_complete: true, terminal: true,
    })
    const { rerender } = render(<AgentReasoningInspect {...props} />)
    rerender(<AgentReasoningInspect {...props} active={false} runId="run_b" />)
    resolveFirst?.({
      entries: [{
        agent_id: agentId, attempt_generation: 1, turn: 1, sequence: 1,
        source: "agent_reasoning", content: "Previous run private text",
        time: "2026-10-25T00:00:00Z",
      }],
      latest_sequence: 1, history_complete: true, terminal: true,
    })
    expect(screen.queryByText("Previous run private text")).not.toBeInTheDocument()
    expect(screen.getByText("Runtime disconnected.")).toBeInTheDocument()
  })

  it("signals lost retention and allows explicit retry after errors", async () => {
    vi.mocked(client.readOperatorAgentReasoning)
      .mockRejectedValueOnce(new Error("runtime unavailable"))
      .mockResolvedValueOnce({
        entries: [], latest_sequence: 65, oldest_sequence: 5,
        history_complete: false, terminal: true,
      })
    render(<AgentReasoningInspect {...props} />)
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("runtime unavailable"))
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }))
    await waitFor(() => expect(screen.getByText(/Older reasoning responses/)).toBeInTheDocument())
  })
})
