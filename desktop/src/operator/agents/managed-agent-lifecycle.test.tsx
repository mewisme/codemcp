import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { OperatorAgent } from "../client"
import * as operatorClient from "../client"
import { DesktopAgentsPage } from "./index"

vi.mock("../client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client")>()
  return {
    ...actual,
    listOperatorAgents: vi.fn(),
    getOperatorAgent: vi.fn(),
    waitOperatorAgent: vi.fn(),
    sendOperatorAgent: vi.fn(),
    cancelOperatorAgent: vi.fn(),
    spawnOperatorAgent: vi.fn(),
  }
})

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
  },
}))

const identity = {
  targetId: "target_a",
  generation: 7,
  runId: "run_current",
  connected: true,
  workspaceId: "ws_registered",
}

const idle: OperatorAgent = {
  id: "agent_1111111111111111",
  workspace_id: "ws_registered",
  backend: "desktop-offline",
  state: "idle",
  revision: 4,
  attempt_generation: 1,
  depth: 0,
  turn: 1,
}

describe("managed-agent Desktop lifecycle state fencing", () => {
  beforeEach(() => {
    vi.mocked(operatorClient.listOperatorAgents).mockReset()
    vi.mocked(operatorClient.getOperatorAgent).mockReset()
    vi.mocked(operatorClient.waitOperatorAgent).mockReset()
    vi.mocked(operatorClient.sendOperatorAgent).mockReset()
    vi.mocked(operatorClient.cancelOperatorAgent).mockReset()
    vi.mocked(operatorClient.spawnOperatorAgent).mockReset()
  })

  it("reads canonical detail, waits on an observed revision, and sends only an idle follow-up", async () => {
    vi.mocked(operatorClient.getOperatorAgent).mockResolvedValue({ ...idle })
    vi.mocked(operatorClient.waitOperatorAgent).mockResolvedValue({
      ...idle,
      revision: 5,
    })
    vi.mocked(operatorClient.sendOperatorAgent).mockResolvedValue(undefined)
    render(<DesktopAgentsPage {...identity} agents={[idle]} />)
    fireEvent.click(
      screen.getByRole("button", { name: `Inspect agent ${idle.id}` })
    )
    await waitFor(() =>
      expect(operatorClient.getOperatorAgent).toHaveBeenCalled()
    )
    expect(operatorClient.getOperatorAgent).toHaveBeenCalledWith(
      identity.targetId,
      idle.id,
      {
        generation: identity.generation,
        runId: identity.runId,
      }
    )
    fireEvent.click(
      screen.getByRole("button", { name: "Wait for next revision" })
    )
    await waitFor(() =>
      expect(operatorClient.waitOperatorAgent).toHaveBeenCalledWith(
        identity.targetId,
        idle.id,
        idle.revision,
        { generation: identity.generation, runId: identity.runId }
      )
    )
    fireEvent.change(
      screen.getByRole("textbox", { name: "Agent follow-up message" }),
      {
        target: { value: "continue after review" },
      }
    )
    fireEvent.click(screen.getByRole("button", { name: "Send" }))
    await waitFor(() =>
      expect(operatorClient.sendOperatorAgent).toHaveBeenCalledWith(
        identity.targetId,
        idle.id,
        "continue after review",
        { generation: identity.generation, runId: identity.runId }
      )
    )
  })

  it("does not let a previously selected cancellation cross runtime generation", () => {
    const working = { ...idle, state: "working" }
    const { rerender } = render(
      <DesktopAgentsPage {...identity} agents={[working]} />
    )
    fireEvent.click(
      screen.getByRole("button", { name: `Cancel agent ${working.id}` })
    )
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    expect(operatorClient.cancelOperatorAgent).not.toHaveBeenCalled()
    rerender(
      <DesktopAgentsPage
        {...identity}
        generation={8}
        runId="run_replaced"
        agents={[working]}
      />
    )
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(operatorClient.cancelOperatorAgent).not.toHaveBeenCalled()
  })

  it("requires deliberate confirmation and refuses follow-up on a terminal snapshot", async () => {
    const completed = { ...idle, state: "completed" }
    vi.mocked(operatorClient.getOperatorAgent).mockResolvedValue(completed)
    vi.mocked(operatorClient.cancelOperatorAgent).mockResolvedValue(undefined)
    render(
      <DesktopAgentsPage
        {...identity}
        agents={[{ ...completed, state: "working" }]}
      />
    )
    fireEvent.click(
      screen.getByRole("button", { name: `Inspect agent ${idle.id}` })
    )
    await waitFor(() =>
      expect(operatorClient.getOperatorAgent).toHaveBeenCalled()
    )
    expect(
      screen.queryByRole("textbox", { name: "Agent follow-up message" })
    ).not.toBeInTheDocument()
    expect(operatorClient.sendOperatorAgent).not.toHaveBeenCalled()
    fireEvent.click(
      screen.getByRole("button", { name: `Cancel agent ${idle.id}` })
    )
    expect(operatorClient.cancelOperatorAgent).not.toHaveBeenCalled()
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel agent",
      })
    )
    await waitFor(() =>
      expect(operatorClient.cancelOperatorAgent).toHaveBeenCalledWith(
        identity.targetId,
        idle.id,
        { generation: identity.generation, runId: identity.runId }
      )
    )
  })
})
