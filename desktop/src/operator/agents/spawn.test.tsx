import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { spawnOperatorAgent } from "../client"
import { AgentSpawn } from "./spawn"

vi.mock("../client", async (original) => ({
  ...(await original<typeof import("../client")>()),
  spawnOperatorAgent: vi.fn(),
}))
vi.mock("sonner", () => ({ toast: { error: vi.fn(), message: vi.fn() } }))

const props = {
  active: true,
  targetId: "target_a",
  generation: 7,
  runId: "run_current",
  workspaceId: "ws_one",
}

describe("Go managed-agent spawning", () => {
  beforeEach(() => vi.mocked(spawnOperatorAgent).mockReset())

  it("requires an explicit prompt and uses the scoped Go runtime identity", async () => {
    const user = userEvent.setup()
    const refresh = vi.fn()
    vi.mocked(spawnOperatorAgent).mockResolvedValue({
      id: "agent_new",
      workspace_id: "ws_one",
      state: "starting",
    } as Awaited<ReturnType<typeof spawnOperatorAgent>>)
    render(<AgentSpawn {...props} onCreated={refresh} />)
    await user.click(screen.getByRole("button", { name: "Spawn agent" }))
    const dialog = screen.getByRole("dialog", { name: "Spawn managed agent" })
    expect(
      within(dialog).getByRole("textbox", { name: "Agent workspace ID" })
    ).toHaveValue("ws_one")
    expect(
      within(dialog).getByRole("textbox", { name: "Agent workspace ID" })
    ).toBeDisabled()
    expect(
      within(dialog).getByRole("button", { name: "Confirm spawn" })
    ).toBeDisabled()
    await user.type(
      within(dialog).getByRole("textbox", { name: "Agent prompt" }),
      "Check state"
    )
    await user.click(
      within(dialog).getByRole("button", { name: "Confirm spawn" })
    )
    await waitFor(() =>
      expect(spawnOperatorAgent).toHaveBeenCalledWith(
        "target_a",
        {
          workspaceId: "ws_one",
          prompt: "Check state",
          backend: "",
          model: "",
        },
        { generation: 7, runId: "run_current" }
      )
    )
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("disables spawning until Go run and generation are bound", () => {
    render(
      <AgentSpawn
        active
        targetId="target_a"
        workspaceId="ws_one"
        onCreated={vi.fn()}
      />
    )
    expect(screen.getByRole("button", { name: "Spawn agent" })).toBeDisabled()
  })
})
