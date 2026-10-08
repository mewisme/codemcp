import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { DesktopAgentsPage } from "./index"

describe("DesktopAgentsPage", () => {
  it("filters agent projections by workspace", () => {
    const agent = {
      id: "agent_one",
      workspace_id: "ws_one",
      depth: 0,
      backend: "test",
      state: "running",
      turn: 1,
      revision: 2,
    }
    render(
      <DesktopAgentsPage
        agents={[agent, { ...agent, id: "agent_two", workspace_id: "ws_two" }]}
        workspaceId="ws_one"
      />
    )
    expect(screen.getByText("agent_one")).toBeTruthy()
    expect(screen.queryByText("agent_two")).toBeNull()
  })
  it("renders at most 100 agent rows initially and reveals bounded pages on demand", () => {
    const agents = Array.from({ length: 250 }, (_, index) => ({
      id: `agent_${String(index).padStart(4, "0")}`,
      workspace_id: "ws_one",
      depth: 0,
      backend: "test",
      state: "idle",
      turn: 1,
      revision: 1,
    }))
    render(<DesktopAgentsPage agents={agents} />)
    expect(screen.getByText("agent_0099")).toBeInTheDocument()
    expect(screen.queryByText("agent_0100")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /Show more agents/ }))
    expect(screen.getByText("agent_0199")).toBeInTheDocument()
    expect(screen.queryByText("agent_0200")).not.toBeInTheDocument()
  })
})
