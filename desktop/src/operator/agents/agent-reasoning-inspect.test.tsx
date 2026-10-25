import { fireEvent,render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import * as client from "../client"
import { AgentReasoningInspect } from "./agent-reasoning-inspect"

vi.mock("../client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client")>()
  return { ...actual, readOperatorAgentReasoning: vi.fn() }
})

const agentId = "agent_1111111111111111"
const props = {
  agentId,
  targetId: "target_a",
  generation: 3,
  runId: "run_a",
  active: true,
}

describe("agent reasoning Inspector private channel", () => {
  afterEach(() => vi.resetAllMocks())

  it("reads an explicit bound response, renders it separately and stops at terminal", async () => {
    vi.mocked(client.readOperatorAgentReasoning).mockResolvedValue({
      entries: [
        {
          agent_id: agentId,
          attempt_generation: 2,
          turn: 1,
          sequence: 1,
          source: "chatgpt-web",
          content: "Inspecting tool results",
          time: "2026-10-25T00:00:00Z",
        },
      ],
      latest_sequence: 1,
      oldest_sequence: 1,
      history_complete: true,
      terminal: true,
    })
    render(<AgentReasoningInspect {...props} />)
    await waitFor(() =>
      expect(screen.getByText("Inspecting tool results")).toBeInTheDocument()
    )
    expect(client.readOperatorAgentReasoning).toHaveBeenCalledWith(
      "target_a",
      agentId,
      0,
      { generation: 3, runId: "run_a" },
      1500
    )
    expect(client.readOperatorAgentReasoning).toHaveBeenCalledTimes(1)
  })

  it("discards late reasoning after target binding changes", async () => {
    let resolveFirst:
      ((value: client.OperatorReasoningPage) => void) | undefined
    vi.mocked(client.readOperatorAgentReasoning).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        })
    )
    vi.mocked(client.readOperatorAgentReasoning).mockResolvedValue({
      entries: [],
      latest_sequence: 0,
      history_complete: true,
      terminal: true,
    })
    const { rerender } = render(<AgentReasoningInspect {...props} />)
    rerender(<AgentReasoningInspect {...props} active={false} runId="run_b" />)
    resolveFirst?.({
      entries: [
        {
          agent_id: agentId,
          attempt_generation: 1,
          turn: 1,
          sequence: 1,
          source: "agent_reasoning",
          content: "Previous run private text",
          time: "2026-10-25T00:00:00Z",
        },
      ],
      latest_sequence: 1,
      history_complete: true,
      terminal: true,
    })
    expect(
      screen.queryByText("Previous run private text")
    ).not.toBeInTheDocument()
    expect(screen.getByText("Runtime disconnected.")).toBeInTheDocument()
  })

  it("signals lost retention and allows explicit retry after errors", async () => {
    vi.mocked(client.readOperatorAgentReasoning)
      .mockRejectedValueOnce(new Error("runtime unavailable"))
      .mockResolvedValueOnce({
        entries: [],
        latest_sequence: 65,
        oldest_sequence: 5,
        history_complete: false,
        terminal: true,
      })
    render(<AgentReasoningInspect {...props} />)
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("runtime unavailable")
    )
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }))
    await waitFor(() =>
      expect(screen.getByText(/Older reasoning responses/)).toBeInTheDocument()
    )
  })
  it("interleaves tool calls and links by exact call identity to Activity logs", async () => {
    vi.mocked(client.readOperatorAgentReasoning).mockResolvedValue({
      entries: [
        {
          agent_id: agentId,
          attempt_generation: 1,
          turn: 1,
          sequence: 1,
          source: "agent_reasoning",
          content: "Checking the implementation",
          time: "2026-10-25T00:00:00Z",
        },
        {
          agent_id: agentId,
          attempt_generation: 1,
          turn: 1,
          sequence: 2,
          source: "tool_call",
          content: "",
          tool: "run_command",
          call_id: "call_abc123",
          workspace_id: "ws_test",
          time: "2026-10-25T00:00:01Z",
        },
        {
          agent_id: agentId,
          attempt_generation: 1,
          turn: 1,
          sequence: 3,
          source: "agent_reasoning",
          content: "Tests completed",
          time: "2026-10-25T00:00:02Z",
        },
      ],
      latest_sequence: 3,
      oldest_sequence: 1,
      history_complete: true,
      terminal: true,
    })
    render(<AgentReasoningInspect {...props} />)
    const toolLink = await screen.findByRole("link", {
      name: "View run_command call in Activity logs",
    })
    expect(toolLink).toHaveAttribute(
      "href",
      "#/activity/events/call%3Aruntime.tool_calls%3Acall_abc123?tab=tools&tool=run_command&workspace_id=ws_test"
    )
    expect(screen.getByText("Checking the implementation")).toBeInTheDocument()
    expect(screen.getByText("Tests completed")).toBeInTheDocument()
    expect(document.querySelectorAll("article")).toHaveLength(3)
  })
})
