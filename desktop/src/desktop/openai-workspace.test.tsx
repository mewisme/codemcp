import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DesktopOpenAIWorkspace } from "./openai-workspace"
import { invokeDesktopRuntimeOperation, readDesktopOpenAIState } from "./native"
import type { DesktopAgentSnapshot, DesktopAgentSurface } from "./native"
import { projectOpenAIChildren } from "./openai-projection"

vi.mock("./native", () => ({
  readDesktopOpenAIState: vi.fn(),
  setDesktopSurfaceBounds: vi.fn().mockResolvedValue(undefined),
  setDesktopSurfaceVisible: vi.fn().mockResolvedValue(undefined),
  focusDesktopSurface: vi.fn().mockResolvedValue(undefined),
  invokeDesktopRuntimeOperation: vi.fn().mockResolvedValue(undefined),
}))

const first: DesktopAgentSnapshot = {
  id: "agent_0123456789abcdef",
  workspace_id: "ws_owner",
  backend: "chatgpt-web",
  depth: 1,
  state: "working",
  turn: 1,
  revision: 2,
}
const second: DesktopAgentSnapshot = {
  ...first,
  id: "agent_fedcba9876543210",
  state: "completed",
  revision: 5,
}
const firstSurface: DesktopAgentSurface = {
  surface_id: "surface_0123456789abcdef",
  owner: "managed_agent",
  agent_id: first.id,
  workspace_id: first.workspace_id,
  state: "acquired",
}

describe("Desktop native OpenAI child binding", () => {
  it("only presents actual managed executions with canonical acquired surfaces", () => {
    expect(projectOpenAIChildren([first, second], [], {}, [])).toEqual([])
    const primary: DesktopAgentSurface = {
      ...firstSurface,
      surface_id: "surface_primary",
      owner: "launcher_primary",
    }
    expect(projectOpenAIChildren([first, second], [primary], {}, [])).toEqual(
      []
    )
    expect(
      projectOpenAIChildren([first, second], [firstSurface], {}, [])
    ).toEqual([
      { agent: first, surfaceId: firstSurface.surface_id, live: true },
    ])
  })

  it("retains terminal agent tabs after native surface release until Manager retention ends", () => {
    const known = { [second.id]: "surface_previous" }
    expect(projectOpenAIChildren([second], [], known, [])).toEqual([
      { agent: second, surfaceId: "surface_previous", live: false },
    ])
    expect(projectOpenAIChildren([], [], known, [])).toEqual([])
    expect(
      projectOpenAIChildren(
        [second],
        [
          {
            ...firstSurface,
            agent_id: second.id,
            surface_id: "surface_previous",
            state: "released",
          },
        ],
        {},
        []
      )
    ).toEqual([{ agent: second, surfaceId: "surface_previous", live: false }])
  })

  it("hiding tabs is presentation-only and never creates or cancels a managed agent", () => {
    expect(
      projectOpenAIChildren([first], [firstSurface], {}, [first.id])
    ).toEqual([])
  })

  it("renders a real child in the resizable fanout and routes Cancel to Go", async () => {
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_a",
      run_id: "run_a",
      connection_generation: 1,
      synchronized: true,
      agents: [first],
      surfaces: [
        {
          surface_id: "surface_primary",
          owner: "launcher_primary",
          agent_id: "",
          workspace_id: "",
          state: "acquired",
        },
        firstSurface,
      ],
    })
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_a"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    await screen.findByText("1 managed agents")
    expect(screen.getByLabelText("Primary ChatGPT surface")).toHaveAttribute(
      "data-native-surface",
      "surface_primary"
    )
    expect(
      screen.getByLabelText("Managed agent " + first.id + " surface")
    ).toHaveAttribute("data-native-surface", firstSurface.surface_id)
    await user.click(
      screen.getByRole("button", { name: "Cancel selected agent" })
    )
    await waitFor(() =>
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "managed-agent.cancel",
        { agent_id: first.id },
        false,
        "target_a",
        1,
        "run_a"
      )
    )
  })

  it("switches two real child WebSurfaces without creating or cancelling executions", async () => {
    const other: DesktopAgentSurface = {
      ...firstSurface,
      surface_id: "surface_fedcba9876543210",
      agent_id: second.id,
    }
    vi.mocked(readDesktopOpenAIState).mockResolvedValue({
      target_id: "target_b",
      run_id: "run_b",
      connection_generation: 2,
      synchronized: true,
      agents: [first, second],
      surfaces: [firstSurface, other],
    })
    vi.mocked(invokeDesktopRuntimeOperation).mockClear()
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <DesktopOpenAIWorkspace
          phase="connected"
          targetId="target_b"
          panels={{ primary: 65, fanout: 35 }}
          collapsed={false}
          obscured={false}
          onPanelsChange={vi.fn()}
          onCollapsedChange={vi.fn()}
        />
      </TooltipProvider>
    )
    await screen.findByText("2 managed agents")
    await user.click(screen.getByRole("tab", { name: /543210/ }))
    expect(screen.getByRole("tab", { name: /543210/ })).toHaveAttribute(
      "aria-selected",
      "true"
    )
    expect(
      await screen.findByLabelText("Managed agent " + second.id + " surface")
    ).toHaveAttribute("data-native-surface", other.surface_id)
    expect(vi.mocked(invokeDesktopRuntimeOperation)).not.toHaveBeenCalled()
  })
})
