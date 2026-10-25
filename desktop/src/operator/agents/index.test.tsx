import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"

import { DesktopTitlebarSlotContext } from "../../shell/titlebar-slots"
import type { OperatorAgent } from "../client"
import * as operatorClient from "../client"
import { DesktopAgentsPage } from "./index"

vi.mock("../client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client")>()
  return {
    ...actual,
    getOperatorAgent: vi.fn(),
    waitOperatorAgent: vi.fn(),
    cancelOperatorAgent: vi.fn(),
    listOperatorAgents: vi.fn(),
    spawnOperatorAgent: vi.fn(),
  }
})

const agent = {
  id: "agent_one",
  workspace_id: "ws_one",
  depth: 0,
  backend: "test",
  state: "idle",
  turn: 1,
  revision: 2,
}

describe("DesktopAgentsPage", () => {
  beforeEach(() => {
    vi.mocked(operatorClient.getOperatorAgent).mockReset()
    vi.mocked(operatorClient.waitOperatorAgent).mockReset()
    vi.mocked(operatorClient.cancelOperatorAgent).mockReset()
    vi.mocked(operatorClient.listOperatorAgents).mockReset()
    vi.mocked(operatorClient.spawnOperatorAgent).mockReset()
  })

  it("keeps one Spawn action in the titlebar when a narrow inspector hides the list", async () => {
    const user = userEvent.setup()
    const titlebar = document.createElement("div")
    document.body.appendChild(titlebar)
    vi.mocked(operatorClient.getOperatorAgent).mockResolvedValue(agent)
    const { unmount } = render(
      <TooltipProvider>
        <DesktopTitlebarSlotContext.Provider
          value={{
            left: null,
            right: null,
            pageLeading: null,
            pageActions: titlebar,
          }}
        >
          <DesktopAgentsPage
            agents={[agent]}
            targetId="runtime_one"
            generation={1}
            runId="run_one"
            connected
            workspaceId="ws_one"
          />
        </DesktopTitlebarSlotContext.Provider>
      </TooltipProvider>
    )
    expect(
      titlebar.querySelectorAll("[data-desktop-page-actions]")
    ).toHaveLength(1)
    expect(
      within(titlebar).getByRole("button", { name: "Spawn agent" })
    ).toBeEnabled()
    await user.click(
      screen.getByRole("button", { name: "Inspect agent agent_one" })
    )
    expect(screen.getByRole("region", { name: "Desktop agents" })).toHaveClass(
      "hidden"
    )
    expect(
      within(titlebar).getAllByRole("button", { name: "Spawn agent" })
    ).toHaveLength(1)
    await user.click(
      within(titlebar).getByRole("button", { name: "Spawn agent" })
    )
    expect(
      screen.getByRole("dialog", { name: "Spawn managed agent" })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("textbox", { name: "Agent workspace ID" })
    ).toHaveValue("ws_one")
    expect(
      screen.getByRole("textbox", { name: "Agent workspace ID" })
    ).toBeDisabled()
    unmount()
    titlebar.remove()
  })

  it("keeps Spawn disabled without a complete runtime binding", () => {
    render(
      <DesktopAgentsPage agents={[agent]} targetId="runtime_one" connected />
    )
    expect(screen.getByRole("button", { name: "Spawn agent" })).toBeDisabled()
  })

  it("filters agent projections by workspace", () => {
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

  it("opens a responsive inline inspector with overview, result and raw JSON", async () => {
    const user = userEvent.setup()
    vi.mocked(operatorClient.getOperatorAgent).mockResolvedValue({
      ...agent,
      result: "Finished the work",
      model: "test-model",
    })
    const { container } = render(
      <DesktopAgentsPage agents={[agent]} targetId="runtime_one" connected />
    )

    expect(
      container.querySelectorAll('[data-desktop-surface="glass"]')
    ).toHaveLength(2)
    expect(
      screen.queryByRole("button", { name: "Details" })
    ).not.toBeInTheDocument()
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect agent agent_one" })
    )
    const panel = await screen.findByRole("complementary", {
      name: "Agent inspect",
    })
    expect(panel).toHaveTextContent("Agent inspect")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(screen.getByRole("region", { name: "Desktop agents" })).toHaveClass(
      "hidden",
      "@min-[56rem]/panes:flex"
    )
    expect(container.querySelector("[data-operator-data-table]")).toHaveClass(
      "flex-1",
      "min-h-0"
    )
    expect(panel).toHaveClass("h-full")
    expect(panel).toHaveAttribute("data-slot", "card")
    expect(
      screen.getByRole("button", { name: "Inspect agent agent_one" })
    ).toHaveAttribute("aria-current", "true")
    expect(await screen.findByText("test-model")).toBeInTheDocument()
    expect(
      screen.getByRole("textbox", { name: "Agent follow-up message" })
    ).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Result" }))
    expect(screen.getByLabelText("Agent result")).toHaveTextContent(
      "Finished the work"
    )
    await user.click(screen.getByRole("tab", { name: "Raw JSON" }))
    expect(screen.getByRole("tab", { name: "Tree" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Close agent inspect" }))
    expect(
      screen.queryByRole("complementary", { name: "Agent inspect" })
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole("region", { name: "Desktop agents" })
    ).not.toHaveClass("hidden")
  })

  it("observes a newer Go attempt revision without spawning another agent or losing focus", async () => {
    const user = userEvent.setup()
    vi.mocked(operatorClient.getOperatorAgent).mockResolvedValue({
      ...agent,
      revision: 2,
      attempt_generation: 1,
      recovery_state: "backoff",
    })
    vi.mocked(operatorClient.waitOperatorAgent).mockResolvedValue({
      ...agent,
      revision: 3,
      attempt_generation: 2,
      recovery_state: "spawning",
    })
    render(
      <DesktopAgentsPage
        agents={[agent]}
        targetId="target_one"
        generation={7}
        runId="run_one"
        connected
      />
    )
    await user.click(
      screen.getByRole("button", { name: "Inspect agent agent_one" })
    )
    expect(await screen.findByText("backoff")).toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Wait for next revision" })
    )
    await waitFor(() =>
      expect(operatorClient.waitOperatorAgent).toHaveBeenCalledWith(
        "target_one",
        "agent_one",
        2,
        { generation: 7, runId: "run_one" }
      )
    )
    expect(await screen.findByText("spawning")).toBeInTheDocument()
    expect(
      screen.getByRole("complementary", { name: "Agent inspect" })
    ).toHaveTextContent("agent_one")
  })

  it.each([
    { format: "markdown", isMarkdown: true },
    { format: "plaintext", isMarkdown: false },
    { format: undefined, isMarkdown: false },
  ])(
    "renders Agent result with canonical format $format in the same shared Inspector",
    async ({ format, isMarkdown }) => {
      const user = userEvent.setup()
      vi.mocked(operatorClient.getOperatorAgent).mockResolvedValue({
        ...agent,
        state: "completed",
        result: "# Canonical result\n\n**unchanged text**",
        ...(format === undefined ? {} : { result_format: format }),
      })
      render(
        <DesktopAgentsPage
          agents={[{ ...agent, state: "completed" }]}
          targetId="runtime_one"
          generation={3}
          runId="run_three"
          connected
        />
      )
      await user.click(
        screen.getByRole("button", { name: "Inspect agent agent_one" })
      )
      await waitFor(() =>
        expect(operatorClient.getOperatorAgent).toHaveBeenCalledWith(
          "runtime_one",
          "agent_one",
          { generation: 3, runId: "run_three" }
        )
      )
      await user.click(screen.getByRole("tab", { name: "Result" }))
      const result = await screen.findByLabelText("Agent result")
      expect(screen.getByLabelText("Agent result inspect")).toContainElement(
        result
      )
      expect(result).toHaveTextContent("Canonical result")
      if (isMarkdown) {
        expect(
          screen.getByRole("heading", { name: "Canonical result" })
        ).toBeInTheDocument()
        expect(screen.getByText("unchanged text").tagName).toBe("STRONG")
      } else {
        expect(
          screen.queryByRole("heading", { name: "Canonical result" })
        ).toBeNull()
        expect(result).toHaveTextContent("**unchanged text**")
      }
      await user.click(screen.getByRole("tab", { name: "Raw JSON" }))
      expect(screen.getByRole("tab", { name: "Tree" })).toBeInTheDocument()
      expect(operatorClient.getOperatorAgent).toHaveBeenCalledTimes(1)
    }
  )

  it("shows canonical result fetch errors and retries using the existing Go detail read", async () => {
    const user = userEvent.setup()
    vi.mocked(operatorClient.getOperatorAgent)
      .mockRejectedValueOnce(new Error("Runtime detail unavailable"))
      .mockResolvedValueOnce({
        ...agent,
        state: "partial",
        result_format: "markdown",
        result: "# Recovered result",
      })
    render(
      <DesktopAgentsPage agents={[agent]} targetId="runtime_one" connected />
    )
    await user.click(
      screen.getByRole("button", { name: "Inspect agent agent_one" })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Runtime detail unavailable"
    )
    await user.click(screen.getByRole("tab", { name: "Result" }))
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Runtime detail unavailable"
    )
    await user.click(screen.getByRole("button", { name: "Retry result" }))
    expect(
      await screen.findByRole("heading", { name: "Recovered result" })
    ).toBeInTheDocument()
    expect(operatorClient.getOperatorAgent).toHaveBeenCalledTimes(2)
    expect(operatorClient.cancelOperatorAgent).not.toHaveBeenCalled()
    expect(
      screen.queryByRole("textbox", { name: "Agent follow-up message" })
    ).toBeNull()
  })

  it.each([
    { id: "agent_other" },
    { workspace_id: "ws_other" },
    { backend: "unbound" },
    { revision: 0 },
    { attempt_generation: 2 },
  ])("rejects mismatched canonical Go agent details: %j", async (mismatch) => {
    const selected = { ...agent, attempt_generation: 3 }
    vi.mocked(operatorClient.getOperatorAgent).mockResolvedValue({
      ...selected,
      result_format: "markdown",
      result: "# Wrong execution",
      ...mismatch,
    })
    const user = userEvent.setup()
    render(
      <DesktopAgentsPage
        agents={[selected]}
        targetId="runtime_one"
        generation={2}
        runId="run_current"
        connected
      />
    )
    await user.click(
      screen.getByRole("button", { name: "Inspect agent agent_one" })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Agent result no longer matches the selected execution."
    )
    await user.click(screen.getByRole("tab", { name: "Result" }))
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Agent result no longer matches the selected execution."
    )
    expect(
      screen.queryByRole("heading", { name: "Wrong execution" })
    ).toBeNull()
    expect(operatorClient.getOperatorAgent).toHaveBeenCalledTimes(1)
  })

  it("refreshes the selected Result without losing an idle follow-up draft", async () => {
    const user = userEvent.setup()
    vi.mocked(operatorClient.getOperatorAgent)
      .mockResolvedValueOnce({
        ...agent,
        result_format: "markdown",
        result: "# First result",
      })
      .mockResolvedValueOnce({
        ...agent,
        result_format: "markdown",
        result: "# Updated result",
      })
    render(
      <DesktopAgentsPage agents={[agent]} targetId="runtime_one" connected />
    )
    await user.click(
      screen.getByRole("button", { name: "Inspect agent agent_one" })
    )
    const draft = await screen.findByRole("textbox", {
      name: "Agent follow-up message",
    })
    await user.type(draft, "Follow up on the output")
    await user.click(screen.getByRole("tab", { name: "Result" }))
    expect(
      screen.getByRole("heading", { name: "First result" })
    ).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Refresh result" }))
    expect(
      await screen.findByRole("heading", { name: "Updated result" })
    ).toBeInTheDocument()
    expect(draft).toHaveValue("Follow up on the output")
    expect(operatorClient.getOperatorAgent).toHaveBeenCalledTimes(2)
  })

  it("renders compact, keyboard-accessible rows with model and workspace context", () => {
    const agentRows: OperatorAgent[] = [
      { ...agent, model: "gpt-6", parent_id: "agent_parent" },
      { ...agent, id: "agent_failed", state: "failed", error: "Timed out" },
    ]
    render(
      <DesktopAgentsPage agents={agentRows} targetId="runtime_one" connected />
    )
    const first = screen.getByRole("button", {
      name: "Inspect agent agent_one",
    })
    const firstRow = first.closest("tr")!
    expect(firstRow).toHaveTextContent("gpt-6")
    expect(firstRow).toHaveTextContent("ws_one")
    expect(firstRow).toHaveTextContent("Turn 1")
    expect(firstRow).toHaveTextContent("Parent: agent_parent")
    expect(firstRow).toHaveAttribute("tabindex", "0")
    const failed = screen.getByRole("button", {
      name: "Inspect agent agent_failed",
    })
    const failedRow = failed.closest("tr")!
    expect(failedRow).toHaveTextContent("Timed out")
    expect(failedRow.querySelector('[data-slot="badge"]')).toHaveTextContent(
      "failed"
    )
    expect(failedRow.querySelector('[data-slot="badge"]')).toHaveAttribute(
      "data-status-tone",
      "error"
    )
    expect(
      screen.queryByRole("button", { name: /Cancel agent/ })
    ).not.toBeInTheDocument()
  })

  it("filters agents by model using the compact row metadata", () => {
    const agentRows: OperatorAgent[] = [
      { ...agent, model: "gpt-6" },
      { ...agent, id: "agent_other", model: "another-model" },
    ]
    render(<DesktopAgentsPage agents={agentRows} />)
    fireEvent.change(screen.getByRole("textbox", { name: "Filter agents" }), {
      target: { value: "another-model" },
    })
    expect(
      screen.getByRole("button", { name: "Inspect agent agent_other" })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Inspect agent agent_one" })
    ).not.toBeInTheDocument()
  })

  it("shows and searches the captured ChatGPT conversation title", () => {
    render(
      <DesktopAgentsPage
        agents={[
          { ...agent, title: "Investigate Desktop WebView" },
          { ...agent, id: "agent_other", title: "Another task" },
        ]}
      />
    )
    expect(screen.getByText("Investigate Desktop WebView")).toBeInTheDocument()
    fireEvent.change(screen.getByRole("textbox", { name: "Filter agents" }), {
      target: { value: "Investigate Desktop" },
    })
    expect(
      screen.getByRole("button", { name: "Inspect agent agent_one" })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Inspect agent agent_other" })
    ).toBeNull()
  })

  it("offers Cancel only for running agents and keeps its action separate from Inspect", () => {
    render(
      <DesktopAgentsPage
        agents={[{ ...agent, state: "working" }]}
        targetId="runtime_one"
        connected
      />
    )
    fireEvent.click(
      screen.getByRole("button", { name: "Cancel agent agent_one" })
    )
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "Cancel managed agent?"
    )
    expect(operatorClient.getOperatorAgent).not.toHaveBeenCalled()
    expect(
      screen.queryByRole("complementary", { name: "Agent inspect" })
    ).not.toBeInTheDocument()
  })

  it("does not reopen a deep-linked inspector after closing it", async () => {
    vi.mocked(operatorClient.getOperatorAgent).mockResolvedValue(agent)
    const { rerender } = render(
      <DesktopAgentsPage
        agents={[agent]}
        targetId="runtime_one"
        connected
        focusId={agent.id}
      />
    )
    expect(
      await screen.findByRole("complementary", { name: "Agent inspect" })
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Close agent inspect" }))
    rerender(
      <DesktopAgentsPage
        agents={[agent]}
        targetId="runtime_one"
        connected
        focusId={agent.id}
      />
    )
    expect(
      screen.queryByRole("complementary", { name: "Agent inspect" })
    ).not.toBeInTheDocument()
    expect(operatorClient.getOperatorAgent).toHaveBeenCalledTimes(1)
  })

  it("discards an outdated agent detail response after switching selection", async () => {
    let resolveFirst: ((value: Record<string, unknown>) => void) | undefined
    vi.mocked(operatorClient.getOperatorAgent)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockResolvedValueOnce({
        ...agent,
        id: "agent_two",
        model: "second-model",
      })

    render(
      <DesktopAgentsPage
        agents={[agent, { ...agent, id: "agent_two" }]}
        targetId="runtime_one"
        connected
      />
    )
    const buttons = screen.getAllByRole("button", { name: /Inspect agent/ })
    fireEvent.click(buttons[0])
    fireEvent.click(buttons[1])
    expect(await screen.findByText("second-model")).toBeInTheDocument()
    resolveFirst?.({ ...agent, model: "stale-model" })
    expect(screen.queryByText("stale-model")).not.toBeInTheDocument()
  })

  it("discards in-flight list responses after a runtime binding switch", async () => {
    const completeAgent = {
      ...agent,
      title: undefined,
      parent_id: undefined,
      model: undefined,
      created_at: undefined,
      updated_at: undefined,
      error: undefined,
    }
    let resolvePrevious!: (
      rows: Awaited<ReturnType<typeof operatorClient.listOperatorAgents>>
    ) => void
    vi.mocked(operatorClient.listOperatorAgents)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePrevious = resolve
          })
      )
      .mockResolvedValue([{ ...completeAgent, id: "agent_current" }])
    const { rerender } = render(
      <DesktopAgentsPage
        targetId="target_previous"
        generation={1}
        runId="run_previous"
        connected
      />
    )
    await waitFor(() =>
      expect(operatorClient.listOperatorAgents).toHaveBeenCalledTimes(1)
    )
    rerender(
      <DesktopAgentsPage
        targetId="target_current"
        generation={2}
        runId="run_current"
        connected
      />
    )
    expect(screen.queryByText("agent_one")).not.toBeInTheDocument()
    expect(await screen.findByText("agent_current")).toBeInTheDocument()
    await act(async () => {
      resolvePrevious([completeAgent])
    })
    expect(screen.queryByText("agent_one")).not.toBeInTheDocument()
    expect(operatorClient.listOperatorAgents).toHaveBeenLastCalledWith(
      "target_current",
      undefined,
      { generation: 2, runId: "run_current" }
    )
  })

  it("invalidates an in-flight inspector when the runtime run changes", async () => {
    let resolvePrevious!: (detail: Record<string, unknown>) => void
    vi.mocked(operatorClient.getOperatorAgent).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePrevious = resolve
        })
    )
    const { rerender } = render(
      <DesktopAgentsPage
        agents={[agent]}
        targetId="runtime_one"
        generation={1}
        runId="run_one"
        connected
      />
    )
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect agent agent_one" })
    )
    expect(
      screen.getByRole("complementary", { name: "Agent inspect" })
    ).toBeInTheDocument()
    rerender(
      <DesktopAgentsPage
        agents={[agent]}
        targetId="runtime_two"
        generation={2}
        runId="run_two"
        connected
      />
    )
    expect(
      screen.queryByRole("complementary", { name: "Agent inspect" })
    ).not.toBeInTheDocument()
    await act(async () => {
      resolvePrevious({ ...agent, model: "stale-model" })
    })
    expect(screen.queryByText("stale-model")).not.toBeInTheDocument()
  })

  it("submits a cancellation to the bound Go runtime only after confirmation", async () => {
    vi.mocked(operatorClient.cancelOperatorAgent).mockResolvedValue(undefined)
    render(
      <DesktopAgentsPage
        agents={[{ ...agent, state: "working" }]}
        targetId="runtime_one"
        generation={9}
        runId="run_nine"
        connected
      />
    )
    fireEvent.click(
      screen.getByRole("button", { name: "Cancel agent agent_one" })
    )
    expect(operatorClient.cancelOperatorAgent).not.toHaveBeenCalled()
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel agent",
      })
    )
    await waitFor(() =>
      expect(operatorClient.cancelOperatorAgent).toHaveBeenCalledWith(
        "runtime_one",
        "agent_one",
        { generation: 9, runId: "run_nine" }
      )
    )
  })

  it("closes a pending cancellation when the runtime binding is replaced", () => {
    const running = { ...agent, state: "working" }
    const { rerender } = render(
      <DesktopAgentsPage
        agents={[running]}
        targetId="runtime_one"
        generation={1}
        runId="run_one"
        connected
      />
    )
    fireEvent.click(
      screen.getByRole("button", { name: "Cancel agent agent_one" })
    )
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    rerender(
      <DesktopAgentsPage
        agents={[running]}
        targetId="runtime_two"
        generation={2}
        runId="run_two"
        connected
      />
    )
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(operatorClient.cancelOperatorAgent).not.toHaveBeenCalled()
  })

  it("rebinds a deep-linked inspector when the same target starts a new run", async () => {
    vi.mocked(operatorClient.getOperatorAgent).mockResolvedValue(agent)
    const { rerender } = render(
      <DesktopAgentsPage
        agents={[agent]}
        focusId={agent.id}
        targetId="runtime_one"
        generation={1}
        runId="run_one"
        connected
      />
    )
    await waitFor(() =>
      expect(operatorClient.getOperatorAgent).toHaveBeenCalledTimes(1)
    )
    rerender(
      <DesktopAgentsPage
        agents={[agent]}
        focusId={agent.id}
        targetId="runtime_one"
        generation={2}
        runId="run_two"
        connected
      />
    )
    await waitFor(() =>
      expect(operatorClient.getOperatorAgent).toHaveBeenCalledWith(
        "runtime_one",
        "agent_one",
        { generation: 2, runId: "run_two" }
      )
    )
  })

  it.each(["working", "completed", "failed", "cancelled"])(
    "hides follow-up controls when canonical agent state is %s",
    async (state) => {
      vi.mocked(operatorClient.getOperatorAgent).mockResolvedValue({
        ...agent,
        state,
        model: "loaded-model",
      })
      render(
        <DesktopAgentsPage agents={[agent]} targetId="runtime_one" connected />
      )
      fireEvent.click(
        screen.getByRole("button", { name: "Inspect agent agent_one" })
      )
      expect(await screen.findByText("loaded-model")).toBeInTheDocument()
      expect(
        screen.queryByRole("textbox", { name: "Agent follow-up message" })
      ).not.toBeInTheDocument()
      expect(
        screen.queryByRole("button", { name: "Send" })
      ).not.toBeInTheDocument()
      expect(
        screen.getByRole("complementary", { name: "Agent inspect" })
      ).toBeInTheDocument()
    }
  )

  it("does not expose follow-up controls before canonical detail is fetched", async () => {
    let resolveDetail: ((value: Record<string, unknown>) => void) | undefined
    vi.mocked(operatorClient.getOperatorAgent).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDetail = resolve
        })
    )
    render(
      <DesktopAgentsPage agents={[agent]} targetId="runtime_one" connected />
    )
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect agent agent_one" })
    )
    expect(
      screen.queryByRole("textbox", { name: "Agent follow-up message" })
    ).not.toBeInTheDocument()
    resolveDetail?.({ ...agent, model: "loaded-idle-model" })
    expect(await screen.findByText("loaded-idle-model")).toBeInTheDocument()
    expect(
      screen.getByRole("textbox", { name: "Agent follow-up message" })
    ).toBeInTheDocument()
  })
})
