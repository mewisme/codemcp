import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom"
import { describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import type { DesktopOperatorState } from "@/native/operator"
import type { DesktopConnectionSnapshot } from "@/native/runtime"
import { DesktopTitlebarSlotContext } from "@/shell/titlebar-slots"

import { DesktopActivityRoute } from "./route"

const journal = [
  {
    version: 1,
    run_id: "run_a",
    sequence: 17,
    time: "2026-10-09T02:25:00Z",
    event: "tool.call.completed",
    kind: "success",
    level: "info",
    message: "Tool completed in runtime journal.",
  },
  {
    version: 1,
    run_id: "run_a",
    sequence: 16,
    time: "2026-10-09T02:24:00Z",
    event: "tool.call.started",
    kind: "info",
    level: "info",
    message: "Tool started in runtime journal.",
  },
  {
    version: 1,
    run_id: "run_a",
    sequence: 15,
    time: "2026-10-09T02:23:00Z",
    event: "agent.created",
    kind: "agent",
    level: "info",
    workspace_id: "work_a",
    tool: "agent_create",
    message: "Created a managed agent.",
  },
  {
    version: 1,
    run_id: "run_a",
    sequence: 14,
    time: "2026-10-09T02:21:00Z",
    event: "tool.failed",
    kind: "tool",
    level: "error",
    message: "Failed to call canonical operation.",
    error: "Runtime unavailable",
    fields: [
      { key: "result_type", value: "failure" },
      { key: "api_key", value: "SECRET_NOT_FOR_DESKTOP" },
      { key: "call_id", value: "hidden_call", visibility: "debug" },
    ],
  },
]
const connection: DesktopConnectionSnapshot = {
  phase: "connected",
  target_id: "target_a",
  run_id: "run_a",
  control_connected: true,
  stream_connected: true,
  reconnect_attempt: 0,
  runtime_replacements: 0,
}
const operator: DesktopOperatorState = {
  target_id: "target_a",
  run_id: "run_a",
  connection_generation: 1,
  connected: true,
  streams: {
    "runtime.activity": {
      events: [
        {
          sequence: 4,
          call_id: "call_17",
          time: "2026-10-09T02:14:00Z",
          kind: "tool_call",
          phase: "start",
          status: "running",
          method: "tools/call",
          tool: "project_context",
          workspace_id: "work_a",
        },
        {
          sequence: 5,
          call_id: "call_17",
          time: "2026-10-09T02:15:00Z",
          kind: "tool_call",
          phase: "finish",
          status: "ok",
          method: "tools/call",
          tool: "project_context",
          workspace_id: "work_a",
        },
        {
          sequence: 6,
          time: "2026-10-09T02:16:00Z",
          kind: "session",
          phase: "opened",
          message: "Session attached",
          workspace_id: "work_a",
        },
      ],
      latest_sequence: 6,
      gap_count: 0,
      synchronized: true,
      resync_required: false,
      last_gap_reason: "",
    },
    "runtime.tool_calls": {
      events: [
        {
          call_id: "call_17",
          sequence: 8,
          phase: "start",
          time: "2026-10-09T02:19:00Z",
          event: "tool.started",
          status: "running",
          workspace_id: "work_a",
          message: "Tool invocation started.",
          tool: "project_context",
        },
        {
          call_id: "call_17",
          sequence: 9,
          phase: "finish",
          time: "2026-10-09T02:20:00Z",
          event: "tool.completed",
          status: "ok",
          duration_ms: 50,
          workspace_id: "work_a",
          message: "Tool returned successfully.",
          tool: "project_context",
        },
      ],
      latest_sequence: 9,
      gap_count: 0,
      synchronized: true,
      resync_required: false,
      last_gap_reason: "",
    },
    "runtime.executions": {
      events: [
        {
          sequence: 10,
          timestamp: "2026-10-09T02:21:00Z",
          execution_id: "exec_01",
          type: "execution.started",
          status: "running",
          workspace_id: "work_a",
        },
        {
          sequence: 11,
          timestamp: "2026-10-09T02:22:00Z",
          execution_id: "exec_01",
          type: "execution.completed",
          status: "ok",
          workspace_id: "work_a",
        },
      ],
      latest_sequence: 11,
      gap_count: 0,
      synchronized: true,
      resync_required: false,
      last_gap_reason: "",
    },
  },
}

function LocationStatus() {
  const location = useLocation()
  const navigate = useNavigate()
  return (
    <div>
      <output data-testid="route">{location.pathname + location.search}</output>
      <button onClick={() => navigate(-1)}>Browser back</button>
      <button onClick={() => navigate(1)}>Browser forward</button>
    </div>
  )
}

function setup(
  initial = "/activity",
  detailFailure = false,
  shellActions?: { node: HTMLDivElement; layout: "header" | "titlebar" }
) {
  const query = vi.fn().mockResolvedValue({ events: journal, has_more: false })
  const readOperator = vi.fn().mockResolvedValue(operator)
  const readCallDetail = vi.fn().mockResolvedValue({
    request: {
      tool: "project_context",
      arguments: {
        workspace_id: "work_a",
        include_memory: true,
        options: { limit: 100, filters: ["runtime", "tools"] },
      },
      credential: "<redacted>",
    },
    response: {
      accepted: true,
      content: [{ type: "text", text: "Canonical runtime response" }],
      output: { status: "complete", counts: [1, 2, 3] },
    },
    diagnostic: { redacted: true },
  })
  if (detailFailure) {
    readCallDetail.mockRejectedValue(new Error("Unsupported capability"))
  }
  render(
    <DesktopTitlebarSlotContext.Provider
      value={{
        left: null,
        pageActions:
          shellActions?.layout === "titlebar" ? shellActions.node : null,
        headerPageActions:
          shellActions?.layout === "header" ? shellActions.node : null,
        pageLeading: null,
        right: null,
      }}
    >
      <TooltipProvider>
        <MemoryRouter initialEntries={[initial]}>
          <LocationStatus />
          <Routes>
            <Route
              path="/activity/*"
              element={
                <DesktopActivityRoute
                  targetId="target_a"
                  switchGeneration={1}
                  connection={connection}
                  query={query}
                  readOperator={readOperator}
                  readCallDetail={readCallDetail}
                />
              }
            />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    </DesktopTitlebarSlotContext.Provider>
  )
  return { query, readOperator, readCallDetail }
}

describe("Desktop Activity event explorer", () => {
  it.each(["titlebar", "header"] as const)(
    "keeps a single active tab action group in the %s shell slot",
    async (layout) => {
      const user = userEvent.setup()
      const node = document.createElement("div")
      document.body.appendChild(node)
      try {
        setup("/activity?tab=executions", false, { node, layout })
        const actionGroup = () =>
          node.querySelector("[data-desktop-page-actions]")
        expect(actionGroup()).toHaveAttribute(
          "data-desktop-page-actions-layout",
          layout
        )
        expect(
          node.querySelectorAll("[data-desktop-page-actions]")
        ).toHaveLength(1)
        expect(
          within(node).getByRole("button", { name: "Refresh executions" })
        ).toBeInTheDocument()
        expect(
          within(node).queryByRole("button", { name: "Refresh activity" })
        ).toBeNull()
        await user.click(screen.getByRole("tab", { name: "Completions" }))
        expect(
          within(node).getByRole("button", { name: "Current / Doctor" })
        ).toBeInTheDocument()
        expect(
          node.querySelectorAll("[data-desktop-page-actions]")
        ).toHaveLength(1)
        await user.click(screen.getByRole("tab", { name: "Processes" }))
        expect(
          within(node).getByRole("button", { name: "Refresh processes" })
        ).toBeInTheDocument()
        expect(
          within(node).queryByRole("button", { name: "Current / Doctor" })
        ).toBeNull()
        await user.click(screen.getByRole("tab", { name: "Activity" }))
        expect(
          within(node).getByRole("button", { name: "Refresh activity" })
        ).toBeInTheDocument()
        expect(
          within(node).queryByRole("button", { name: "Refresh processes" })
        ).toBeNull()
        expect(
          node.querySelectorAll("[data-desktop-page-actions]")
        ).toHaveLength(1)
      } finally {
        node.remove()
      }
    }
  )
  it.each(["executions", "completions"] as const)(
    "keeps the %s event list filling the page when the Go records section is empty",
    async (tab) => {
      setup(`/activity?tab=${tab}`)
      const records = await screen.findByRole("region", {
        name: `${tab} Go records`,
      })
      expect(records).toHaveClass("shrink-0")
      expect(records.querySelector("[data-activity-domain-panes]")).toBeNull()
      expect(document.querySelector("[data-activity-explorer]")).toHaveClass(
        "flex-1",
        "min-h-0"
      )
    }
  )

  it("resolves a direct Processes deep link without resetting to Runtime", async () => {
    setup("/activity?tab=processes")
    expect(screen.getByRole("tab", { name: "Processes" })).toHaveAttribute(
      "data-state",
      "active"
    )
    expect(screen.getByTestId("route")).toHaveTextContent(
      "/activity?tab=processes"
    )
    expect(
      await screen.findByText(
        /Select a registered workspace and connected runtime/
      )
    ).toBeInTheDocument()
  })
  it("filters journal entries, opens a real child URL and supports browser history without reloading logs", async () => {
    const user = userEvent.setup()
    const { query } = setup()
    expect(
      await screen.findByRole("button", { name: "Open event agent.created" })
    ).toBeInTheDocument()
    expect(screen.getByRole("tab", { name: "Runtime" })).toBeInTheDocument()
    expect(document.querySelector("[data-activity-event-detail]")).toBeNull()
    expect(document.querySelector("[data-activity-inspector-empty]")).toBeNull()
    expect(
      screen.queryByRole("button", { name: "Open event tool.call.completed" })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Open event tool.call.started" })
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Open event agent.created" })
    ).toBe(document.querySelectorAll("[data-activity-event-scroll] button")[0])
    const scroll = document.querySelector("[data-activity-event-scroll]")
    expect(scroll).toHaveAttribute("data-slot", "scroll-area")
    expect(document.querySelector("[data-activity-event-list]")).toHaveClass(
      "min-h-0",
      "flex-col"
    )
    expect(document.querySelector("[data-activity-explorer]")).toHaveClass(
      "flex-1",
      "min-h-0"
    )
    expect(
      screen.getByRole("region", { name: "Desktop activity" })
    ).toHaveClass("h-full", "overflow-hidden", "@container/activity")

    await user.type(
      screen.getByRole("textbox", { name: "Search event logs" }),
      "failed"
    )
    expect(
      screen.getByRole("button", { name: "Open event tool.failed" })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Open event agent.created" })
    ).not.toBeInTheDocument()
    await user.clear(screen.getByRole("textbox", { name: "Search event logs" }))
    await user.click(
      screen.getByRole("button", { name: "Open event tool.failed" })
    )
    expect(screen.getByTestId("route")).toHaveTextContent(
      "/activity/events/run_a%3A14"
    )
    const detail = document.querySelector(
      "[data-activity-event-detail]"
    ) as HTMLElement
    expect(detail).toHaveClass("min-h-0", "overflow-hidden")
    expect(detail).toHaveAttribute("data-desktop-inspector-pane")
    expect(detail.querySelector('[data-slot="scroll-area"]')).not.toBeNull()
    expect(within(detail).getByText("Runtime unavailable")).toBeInTheDocument()
    expect(detail).toHaveTextContent("result_type")
    expect(detail).toHaveTextContent("failure")
    expect(within(detail).queryByText("SECRET_NOT_FOR_DESKTOP")).toBeNull()
    expect(document.querySelector("[data-activity-event-list]")).toHaveClass(
      "hidden",
      "@min-[56rem]/activity:flex"
    )
    await user.click(screen.getByRole("button", { name: "Browser back" }))
    expect(screen.getByTestId("route")).toHaveTextContent("/activity")
    await user.click(screen.getByRole("button", { name: "Browser forward" }))
    expect(screen.getByTestId("route")).toHaveTextContent(
      "/activity/events/run_a%3A14"
    )
    expect(query).toHaveBeenCalledTimes(1)
    await user.click(
      screen.getByRole("button", { name: "Close event inspector" })
    )
    expect(screen.getByTestId("route")).toHaveTextContent("/activity")
    expect(document.querySelector("[data-activity-event-detail]")).toBeNull()
  })

  it("uses the same event inspector for canonical stream tabs and keeps the selected tab in the URL", async () => {
    const user = userEvent.setup()
    const { readCallDetail } = setup()
    await screen.findByRole("button", { name: "Open event agent.created" })
    await user.click(screen.getByRole("tab", { name: "Tool calls" }))
    await waitFor(() =>
      expect(screen.getByTestId("route")).toHaveTextContent(
        "/activity?tab=tools"
      )
    )
    expect(
      await screen.findByRole("button", { name: "Open event tool.completed" })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Open event tool.started" })
    ).not.toBeInTheDocument()
    expect(
      document.querySelector("[data-activity-event-list]")
    ).toHaveTextContent("1 entries")
    await user.click(
      screen.getByRole("button", { name: "Open event tool.completed" })
    )
    expect(screen.getByTestId("route")).toHaveTextContent(
      "/activity/events/call%3Aruntime.tool_calls%3Acall_17?tab=tools"
    )
    const detail = document.querySelector(
      "[data-activity-event-detail]"
    ) as HTMLElement
    expect(
      within(detail).getAllByText("project_context").length
    ).toBeGreaterThanOrEqual(2)
    expect(within(detail).getByText("call_17")).toBeInTheDocument()
    const timeline = detail.querySelector(
      "[data-activity-lifecycle]"
    ) as HTMLElement
    expect(timeline).toHaveTextContent("running")
    expect(timeline).toHaveTextContent("ok")
    expect(within(timeline).getByText("tool.started")).toBeInTheDocument()
    expect(within(timeline).getByText("tool.completed")).toBeInTheDocument()
    expect(within(detail).getByText("50 ms")).toBeInTheDocument()
    expect(
      await within(detail).findByText("Canonical tool-call detail")
    ).toBeInTheDocument()
    expect(
      await within(detail).findByText("Sensitive values redacted")
    ).toBeInTheDocument()
    expect(within(detail).getAllByText('"accepted":').length).toBeGreaterThan(0)
    expect(readCallDetail).toHaveBeenCalledWith("call_17")
    await user.click(
      screen.getByRole("button", { name: "Close event inspector" })
    )
    expect(document.querySelector("[data-activity-event-detail]")).toBeNull()
    expect(screen.getByTestId("route")).toHaveTextContent("/activity?tab=tools")
    await user.click(screen.getByRole("tab", { name: "Runtime" }))
    expect(screen.getByTestId("route")).toHaveTextContent("/activity")
  })

  it("shows a recoverable empty detail state for links to expired entries", async () => {
    const user = userEvent.setup()
    setup("/activity/events/missing%3A100")
    expect(await screen.findByText("Event unavailable")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Back to event logs" }))
    expect(screen.getByTestId("route")).toHaveTextContent("/activity")
  })

  it("collapses running and completed execution updates into one selectable row", async () => {
    const user = userEvent.setup()
    setup("/activity?tab=executions")
    const row = await screen.findByRole("button", {
      name: "Open event execution.completed",
    })
    expect(row).toHaveTextContent("ok")
    expect(
      document.querySelector("[data-activity-event-list]")
    ).toHaveTextContent("1 entries")
    expect(
      screen.queryByRole("button", { name: "Open event execution.started" })
    ).toBeNull()
    await user.click(row)
    expect(screen.getByTestId("route")).toHaveTextContent(
      "/activity/events/execution%3Aruntime.executions%3Aexec_01?tab=executions"
    )
    const detail = document.querySelector(
      "[data-activity-event-detail]"
    ) as HTMLElement
    expect(
      within(detail).getAllByText("exec_01").length
    ).toBeGreaterThanOrEqual(1)
    expect(within(detail).getByText("execution.started")).toBeInTheDocument()
    expect(
      within(
        detail.querySelector("[data-activity-lifecycle]") as HTMLElement
      ).getByText("execution.completed")
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Close event inspector" })
    )
    expect(document.querySelector("[data-activity-event-detail]")).toBeNull()
  })

  it("keeps the grouped timeline usable when canonical tool detail is unavailable", async () => {
    const user = userEvent.setup()
    setup("/activity?tab=tools", true)
    const row = await screen.findByRole("button", {
      name: "Open event tool.completed",
    })
    await user.click(row)
    expect(
      await screen.findByText(
        "Additional canonical diagnostics are unavailable."
      )
    ).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Raw JSON" }))
    expect(
      screen.getByText("Request / response unavailable")
    ).toBeInTheDocument()
    expect(document.querySelector('[data-json-mode="tree"]')).toBeNull()
    await user.click(screen.getByRole("tab", { name: "Event metadata" }))
    await user.click(screen.getByRole("tab", { name: "Raw" }))
    expect(document.querySelector('[data-json-mode="raw"]')).toHaveTextContent(
      '"call_id": "call_17"'
    )
    await user.click(screen.getByRole("tab", { name: "Overview" }))
    expect(screen.getByText("tool.started")).toBeInTheDocument()
    expect(
      within(
        document.querySelector("[data-activity-event-detail]") as HTMLElement
      ).getByText("50 ms")
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Close event inspector" })
    )
    expect(document.querySelector("[data-activity-event-detail]")).toBeNull()
  })

  it("uses separate event granularity and semantics for Runtime, Activity and Tool Calls", async () => {
    const user = userEvent.setup()
    const { readCallDetail } = setup("/activity?tab=activity")
    const explorer = document.querySelector(
      "[data-activity-explorer]"
    ) as HTMLElement
    await waitFor(() => {
      expect(
        screen.getAllByRole("button", { name: "Open event tool_call" })
      ).toHaveLength(2)
    })
    expect(explorer).toHaveAttribute("data-activity-surface", "activity")
    expect(explorer).toHaveTextContent("3 entries")
    expect(
      within(explorer).getAllByRole("button", { name: "Open event tool_call" })
    ).toHaveLength(2)
    expect(explorer).toHaveTextContent("session")
    expect(explorer).toHaveTextContent("tools/call")
    await user.click(
      within(explorer).getAllByRole("button", {
        name: "Open event tool_call",
      })[0]
    )
    expect(
      document.querySelector("[data-activity-detail-surface=activity]")
    ).toBeTruthy()
    await waitFor(() => expect(readCallDetail).toHaveBeenCalledWith("call_17"))
    await user.click(screen.getByRole("tab", { name: "Raw JSON" }))
    await user.click(screen.getByRole("tab", { name: "Raw" }))
    expect(document.querySelector('[data-json-mode="raw"]')).toHaveTextContent(
      '"workspace_id": "work_a"'
    )
    expect(document.querySelector('[data-json-mode="raw"]')).toHaveTextContent(
      '"Canonical runtime response"'
    )
    await user.click(screen.getByRole("tab", { name: "Tool calls" }))
    expect(
      await screen.findByRole("button", { name: "Open event tool.completed" })
    ).toBeInTheDocument()
    const toolExplorer = document.querySelector(
      "[data-activity-explorer]"
    ) as HTMLElement
    expect(toolExplorer).toHaveAttribute("data-activity-surface", "tools")
    expect(toolExplorer).toHaveTextContent("1 entries")
    expect(toolExplorer).toHaveTextContent("call_17")
    await user.click(screen.getByRole("tab", { name: "Runtime" }))
    expect(
      await screen.findByRole("button", { name: "Open event agent.created" })
    ).toBeInTheDocument()
    const runtimeExplorer = document.querySelector(
      "[data-activity-explorer]"
    ) as HTMLElement
    expect(runtimeExplorer).toHaveAttribute("data-activity-surface", "runtime")
    expect(runtimeExplorer).toHaveTextContent("Canonical server journal")
    expect(runtimeExplorer).not.toHaveTextContent("tools/call")
  })

  it("shows read-only JSON tree and source with safe journal projection and redacted diagnostics", async () => {
    const user = userEvent.setup()
    const { readCallDetail } = setup("/activity?tab=tools")
    await user.click(
      await screen.findByRole("button", { name: "Open event tool.completed" })
    )
    const inspector = document.querySelector(
      "[data-activity-event-detail]"
    ) as HTMLElement
    expect(
      within(inspector).getByRole("tablist", { name: "Event inspector views" })
    ).toBeInTheDocument()
    await user.click(within(inspector).getByRole("tab", { name: "Raw JSON" }))
    await waitFor(() =>
      expect(inspector.querySelector('[data-json-mode="tree"]')).toBeTruthy()
    )
    expect(inspector.querySelector('[data-json-mode="raw"]')).toBeNull()
    expect(
      await within(inspector).findByText(
        "Canonical request arguments and response (redacted and bounded by the runtime)."
      )
    ).toBeInTheDocument()
    await user.click(within(inspector).getByRole("tab", { name: "Raw" }))
    expect(inspector.querySelector('[data-json-mode="tree"]')).toBeNull()
    const source = inspector.querySelector(
      '[data-json-mode="raw"]'
    ) as HTMLElement
    expect(source).toHaveTextContent('"arguments":')
    expect(source).toHaveTextContent('"workspace_id": "work_a"')
    expect(source).toHaveTextContent('"include_memory": true')
    expect(source).toHaveTextContent('"filters":')
    expect(source).toHaveTextContent('"request":')
    expect(source).toHaveTextContent('"response":')
    expect(source).toHaveTextContent('"Canonical runtime response"')
    expect(source).toHaveTextContent('"counts":')
    expect(source).toHaveTextContent('"credential": "<redacted>"')
    expect(source).toHaveTextContent('"accepted": true')
    expect(source).not.toHaveTextContent('"lifecycle":')
    expect(readCallDetail).toHaveBeenCalledTimes(1)
    await user.click(
      within(inspector).getByRole("tab", { name: "Event metadata" })
    )
    expect(source).toHaveTextContent('"call_id": "call_17"')
    expect(source).toHaveTextContent('"lifecycle":')
    await user.click(
      within(inspector).getByRole("tab", { name: "Request / Response" })
    )
    expect(source).not.toHaveTextContent('"lifecycle":')
    await user.click(within(inspector).getByRole("tab", { name: "Overview" }))
    expect(
      within(inspector).getByText("Execution timeline")
    ).toBeInTheDocument()
  })

  it("never prints unknown journal fields even in Raw JSON Source", async () => {
    const user = userEvent.setup()
    setup()
    await user.click(
      await screen.findByRole("button", { name: "Open event tool.failed" })
    )
    const inspector = document.querySelector(
      "[data-activity-event-detail]"
    ) as HTMLElement
    await user.click(within(inspector).getByRole("tab", { name: "Raw JSON" }))
    await user.click(within(inspector).getByRole("tab", { name: "Raw" }))
    const raw = inspector.querySelector('[data-json-mode="raw"]') as HTMLElement
    expect(raw).toHaveTextContent('"result_type"')
    expect(raw).not.toHaveTextContent("SECRET_NOT_FOR_DESKTOP")
    expect(raw).not.toHaveTextContent("api_key")
    expect(raw).not.toHaveTextContent("hidden_call")
  })
})
