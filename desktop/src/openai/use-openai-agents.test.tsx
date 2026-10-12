import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  type DesktopOpenAIState,
  invokeDesktopRuntimeOperation,
} from "@/native"

import { useOpenAIAgents } from "./use-openai-agents"

vi.mock("@/native", () => ({
  invokeDesktopRuntimeOperation: vi.fn().mockResolvedValue(undefined),
}))

const agent = {
  id: "agent_live",
  workspace_id: "workspace_one",
  backend: "chatgpt-web",
  depth: 1,
  state: "working",
  turn: 1,
  revision: 1,
}
const surface = {
  surface_id: "surface_live",
  owner: "managed_agent" as const,
  agent_id: agent.id,
  workspace_id: agent.workspace_id,
  state: "acquired" as const,
}
function state(runId = "run_one", generation = 1): DesktopOpenAIState {
  return {
    target_id: "target_one",
    run_id: runId,
    connection_generation: generation,
    synchronized: true,
    agents: [{ ...agent }],
    surfaces: [{ ...surface }],
  }
}

describe("OpenAI agent presentation ownership", () => {
  beforeEach(() => vi.mocked(invokeDesktopRuntimeOperation).mockClear())

  it("resets hidden and dismissed tabs for a replacement runtime without cancelling Go agents", async () => {
    const refresh = vi.fn()
    const view = renderHook(
      ({ data }) =>
        useOpenAIAgents({
          data,
          targetId: "target_one",
          connected: true,
          refresh,
        }),
      { initialProps: { data: state() } }
    )
    await waitFor(() => expect(view.result.current.children).toHaveLength(1))
    act(() => {
      view.result.current.setHidden([agent.id])
      view.result.current.setDismissedTabs([agent.id])
    })
    expect(view.result.current.children).toHaveLength(0)
    view.rerender({ data: state("run_two", 2) })
    await waitFor(() => {
      expect(view.result.current.hidden).toEqual([])
      expect(view.result.current.dismissedTabs).toEqual([])
      expect(view.result.current.children).toHaveLength(1)
    })
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()
    view.unmount()
  })

  it("refuses to cancel stale sessions, but routes current cancellation through Go", async () => {
    const refresh = vi.fn()
    const view = renderHook(
      ({ data }) =>
        useOpenAIAgents({
          data,
          targetId: "target_one",
          connected: true,
          refresh,
        }),
      { initialProps: { data: { ...state(), target_id: "stale_target" } } }
    )
    await act(async () => view.result.current.cancelAgent(agent.id))
    expect(view.result.current.actionError).toMatch(/Runtime session changed/)
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()

    view.rerender({ data: state("current_run", 4) })
    await act(async () => view.result.current.cancelAgent(agent.id))
    expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
      "managed-agent.cancel",
      { agent_id: agent.id },
      false,
      "target_one",
      4,
      "current_run"
    )
    expect(refresh).toHaveBeenCalledTimes(1)
    view.unmount()
  })
})
