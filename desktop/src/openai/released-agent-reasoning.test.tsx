import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { DesktopAgentSnapshot } from "@/native/operator"
import * as client from "@/operator/client"

import { ReleasedAgentInspect } from "./released-agent-inspect"

vi.mock("@/operator/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/operator/client")>()
  return {
    ...actual,
    getOperatorAgent: vi.fn(),
    readOperatorAgentReasoning: vi.fn(),
  }
})

const agent: DesktopAgentSnapshot = {
  id: "agent_0123456789abcdef",
  workspace_id: "ws_owner",
  backend: "chatgpt-web",
  depth: 1,
  state: "completed",
  turn: 2,
  revision: 7,
  attempt_generation: 3,
}

const props = {
  agent,
  targetId: "target_primary",
  generation: 4,
  runId: "run_primary",
  connected: true,
}

function reasoningPage(content: string) {
  return {
    entries: [
      {
        agent_id: agent.id,
        attempt_generation: 3,
        turn: 2,
        sequence: 1,
        source: "chatgpt-web" as const,
        content,
        time: "2026-10-25T00:00:00Z",
      },
    ],
    latest_sequence: 1,
    oldest_sequence: 1,
    history_complete: true,
    terminal: true,
  }
}

describe("ReleasedAgentInspect beside Primary Session", () => {
  afterEach(() => vi.resetAllMocks())

  it("shows Result by default and reads retained Reasoning only when selected", async () => {
    vi.mocked(client.getOperatorAgent).mockResolvedValue({
      ...agent,
      result: "Finished agent result",
      result_format: "markdown",
    })
    vi.mocked(client.readOperatorAgentReasoning).mockResolvedValue(
      reasoningPage("Thinking that was captured before completion")
    )

    const user = userEvent.setup()
    render(<ReleasedAgentInspect {...props} />)

    expect(
      screen.getByRole("tablist", { name: "Released agent views" })
    ).toBeInTheDocument()
    expect(screen.getByRole("tab", { name: "Result" })).toHaveAttribute(
      "data-state",
      "active"
    )
    await waitFor(() =>
      expect(screen.getByText("Finished agent result")).toBeInTheDocument()
    )
    expect(client.getOperatorAgent).toHaveBeenCalledWith(
      "target_primary",
      agent.id,
      { generation: 4, runId: "run_primary" }
    )
    expect(client.readOperatorAgentReasoning).not.toHaveBeenCalled()

    await user.click(screen.getByRole("tab", { name: "Reasoning" }))
    expect(screen.getByRole("tab", { name: "Reasoning" })).toHaveAttribute(
      "data-state",
      "active"
    )
    expect(screen.queryByText("Finished agent result")).not.toBeInTheDocument()
    await waitFor(() =>
      expect(
        screen.getByText("Thinking that was captured before completion")
      ).toBeInTheDocument()
    )
    expect(client.readOperatorAgentReasoning).toHaveBeenCalledWith(
      "target_primary",
      agent.id,
      0,
      { generation: 4, runId: "run_primary" },
      1500
    )

    await user.click(screen.getByRole("tab", { name: "Result" }))
    await waitFor(() =>
      expect(screen.getByText("Finished agent result")).toBeInTheDocument()
    )
    expect(
      screen.queryByText("Thinking that was captured before completion")
    ).not.toBeInTheDocument()
  })

  it("does not expose an outdated in-flight reasoning read after changing views", async () => {
    let resolveReasoning:
      ((value: client.OperatorReasoningPage) => void) | undefined
    vi.mocked(client.getOperatorAgent).mockResolvedValue({
      ...agent,
      result: "Safe final result",
      result_format: "text",
    })
    vi.mocked(client.readOperatorAgentReasoning).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReasoning = resolve
        })
    )

    const user = userEvent.setup()
    render(<ReleasedAgentInspect {...props} />)
    await user.click(screen.getByRole("tab", { name: "Reasoning" }))
    await waitFor(() =>
      expect(client.readOperatorAgentReasoning).toHaveBeenCalledTimes(1)
    )
    await user.click(screen.getByRole("tab", { name: "Result" }))

    await act(async () => {
      resolveReasoning?.(reasoningPage("Stale thinking response"))
    })
    expect(
      screen.queryByText("Stale thinking response")
    ).not.toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByText("Safe final result")).toBeInTheDocument()
    )
  })

  it("renders a clear empty history when the completed agent has no reasoning", async () => {
    vi.mocked(client.getOperatorAgent).mockResolvedValue({
      ...agent,
      result: "Finished",
    })
    vi.mocked(client.readOperatorAgentReasoning).mockResolvedValue({
      entries: [],
      latest_sequence: 0,
      history_complete: true,
      terminal: true,
    })

    const user = userEvent.setup()
    render(<ReleasedAgentInspect {...props} />)
    await user.click(screen.getByRole("tab", { name: "Reasoning" }))
    expect(
      await screen.findByText("No reasoning responses or tool calls were captured.")
    ).toBeInTheDocument()
  })

  it("does not retain a previous agent's reasoning when the selection changes", async () => {
    const nextAgent = {
      ...agent,
      id: "agent_fedcba9876543210",
      attempt_generation: 4,
    }
    const nextPage = reasoningPage("Another agent's private reasoning")
    nextPage.entries[0].agent_id = nextAgent.id
    nextPage.entries[0].attempt_generation = 4
    vi.mocked(client.getOperatorAgent).mockResolvedValue({
      ...agent,
      result: "Done",
    })
    vi.mocked(client.readOperatorAgentReasoning)
      .mockResolvedValueOnce(
        reasoningPage("Previous agent's private reasoning")
      )
      .mockResolvedValueOnce(nextPage)

    const user = userEvent.setup()
    const mounted = render(<ReleasedAgentInspect {...props} />)
    await user.click(screen.getByRole("tab", { name: "Reasoning" }))
    expect(
      await screen.findByText("Previous agent's private reasoning")
    ).toBeInTheDocument()

    mounted.rerender(<ReleasedAgentInspect {...props} agent={nextAgent} />)
    expect(
      await screen.findByText("Another agent's private reasoning")
    ).toBeInTheDocument()
    expect(
      screen.queryByText("Previous agent's private reasoning")
    ).not.toBeInTheDocument()
    expect(client.readOperatorAgentReasoning).toHaveBeenLastCalledWith(
      "target_primary",
      nextAgent.id,
      0,
      { generation: 4, runId: "run_primary" },
      1500
    )
  })
})
