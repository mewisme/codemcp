import { act, render, screen, waitFor, within } from "@testing-library/react"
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

import { ActivityEventDetail } from "./event-detail"
import type { ActivityEvent } from "./model"
import type { ActivityRecord } from "./records"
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
  it("opens canonical call detail from a deep link after the stream record is evicted", async () => {
    const { readCallDetail } = setup(
      "/activity/events/call%3Aruntime.tool_calls%3Acall_archived?tab=tools&tool=run_command&workspace_id=work_a"
    )
    await waitFor(() =>
      expect(readCallDetail).toHaveBeenCalledWith("call_archived", "work_a")
    )
    expect(screen.getByRole("tab", { name: "Tool calls" })).toHaveAttribute(
      "data-state",
      "active"
    )
  })

  it("opens an existing tool call by its canonical Activity record key", async () => {
    const { readCallDetail } = setup(
      "/activity/events/call%3Aruntime.tool_calls%3Acall_17?tab=tools&tool=project_context&workspace_id=work_a"
    )
    await waitFor(() =>
      expect(readCallDetail).toHaveBeenCalledWith("call_17", "work_a")
    )
    expect(screen.getByRole("tab", { name: "Tool calls" })).toHaveAttribute(
      "data-state",
      "active"
    )
    expect(screen.getByTestId("route")).toHaveTextContent(
      "call%3Aruntime.tool_calls%3Acall_17"
    )
  })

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
    ).toBe(document.querySelectorAll("[data-activity-row-kind]")[0])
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
    expect(readCallDetail).toHaveBeenCalledWith("call_17", "work_a")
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
    expect(row.closest("tr")).toHaveTextContent("ok")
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
        "Canonical call detail is unavailable from the current runtime."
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
    expect(within(explorer).getByRole("button", { name: "Sort by Type" })).toBeInTheDocument()
    expect(within(explorer).getByRole("button", { name: "Sort by Status" })).toBeInTheDocument()
    expect(
      within(explorer).getAllByRole("button", { name: "Open event tool_call" })
    ).toHaveLength(2)
    expect(explorer).toHaveTextContent("session")
    expect(explorer).toHaveTextContent("project_context")
    await user.click(
      within(explorer).getAllByRole("button", {
        name: "Open event tool_call",
      })[0]
    )
    expect(
      document.querySelector("[data-activity-detail-surface=activity]")
    ).toBeTruthy()
    await waitFor(() =>
      expect(readCallDetail).toHaveBeenCalledWith("call_17", "work_a")
    )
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
    expect(toolExplorer).toHaveTextContent("project_context")
    expect(toolExplorer).not.toHaveTextContent("call_17")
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

function toolDetailRecord(
  workspace_id?: string,
  phase: "start" | "finish" = "finish"
): ActivityRecord {
  const latest: ActivityEvent = {
    version: 1,
    sequence: phase === "start" ? 1 : 2,
    time: "2026-10-18T07:00:00Z",
    kind: "tool_call",
    event: phase === "start" ? "tool.started" : "tool.completed",
    phase,
    status: phase === "start" ? "running" : "ok",
    level: "info",
    message: phase === "start" ? "Tool started" : "Tool finished",
    call_id: "call_scoped",
    workspace_id,
  }
  return { key: "call:call_scoped", first: latest, latest, steps: [latest] }
}

function renderToolDetail(
  readCallDetail: (callId: string, workspaceId: string) => Promise<unknown>,
  workspaceId?: string
) {
  return render(
    <ActivityEventDetail
      record={toolDetailRecord(workspaceId)}
      surface="tools"
      onClose={() => {}}
      readCallDetail={readCallDetail}
    />
  )
}

describe("Desktop Activity canonical detail inspector", () => {
  it("renders failed tool diagnostics from the canonical error.result envelope", async () => {
    const read = vi.fn().mockResolvedValue({
      call_id: "call_scoped",
      status: "error",
      phase: "finish",
      request: { arguments: { operation: "inspect" } },
      error: {
        classification: "error",
        message: "untrusted private details",
        result: {
          isError: true,
          content: [{ type: "text", text: "sensitive internal command" }],
          structuredContent: {
            error: {
              code: "protected_state_access",
              reason_code: "protected_state_path_token",
              guard: "workspace.shell.protected_state",
              message: "Access to protected state denied.",
              approvable: false,
              retryable: false,
              recovery: {
                action: "use_supported_tool",
                suggestion: "Use a dedicated CodeMCP tool.",
              },
              private_key: "hidden-extra",
            },
          },
        },
      },
    })
    renderToolDetail(read, "ws_event")
    const panel = await screen.findByRole("region", {
      name: "Tool guard diagnostics",
    })
    expect(panel).toHaveTextContent("protected_state_path_token")
    expect(panel).toHaveTextContent("Use a dedicated CodeMCP tool.")
    expect(screen.getByText("Request arguments")).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent("hidden-extra")
    expect(document.body).not.toHaveTextContent("sensitive internal command")
    expect(document.body).not.toHaveTextContent("untrusted private details")
  })

  it("renders allowlisted guard diagnostics after request without exposing extra fields", async () => {
    const read = vi.fn().mockResolvedValue({
      call_id: "call_scoped",
      request: { arguments: { operation: "inspect" } },
      response: {
        isError: true,
        content: [{ type: "text", text: "Denied" }],
        structuredContent: {
          error: {
            code: "CONTROL_PLANE_DENIED",
            reason_code: "MCP_SHELL_GUARD",
            guard: "control-plane",
            message: "Protected operation",
            approvable: false,
            retryable: true,
            recovery: {
              action: "use operator API",
              suggestion: "Request scoped access",
              secret: "hidden-extra",
            },
            private_key: "hidden-extra",
          },
        },
      },
    })
    renderToolDetail(read, "ws_event")
    const panel = await screen.findByRole("region", {
      name: "Tool guard diagnostics",
    })
    expect(panel).toHaveTextContent("CONTROL_PLANE_DENIED")
    expect(panel).toHaveTextContent("MCP_SHELL_GUARD")
    expect(panel).toHaveTextContent("control-plane")
    expect(panel).toHaveTextContent("Protected operation")
    expect(panel).toHaveTextContent("use operator API")
    expect(panel).toHaveTextContent("Request scoped access")
    expect(panel).toHaveTextContent("RetryableYes")
    expect(panel).not.toHaveTextContent("hidden-extra")
    expect(document.body).not.toHaveTextContent("hidden-extra")
    expect(screen.getByText("Request arguments")).toBeInTheDocument()
  })

  it("does not mistake unstructured failed results for safe guard diagnostics", async () => {
    renderToolDetail(
      vi.fn().mockResolvedValue({
        response: {
          isError: true,
          content: [{ type: "text", text: "failure" }],
        },
      }),
      "ws_event"
    )
    await screen.findByText("Response")
    expect(
      screen.queryByRole("region", { name: "Tool guard diagnostics" })
    ).toBeNull()
  })

  it("shows start-only request immediately and response only after the finish update", async () => {
    const user = userEvent.setup()
    const request = {
      tool: "project_context",
      arguments: { workspace_id: "ws_event", option: "VISIBLE_ARGUMENT" },
      credential: "<redacted>",
    }
    let resolveFinish!: (value: unknown) => void
    const finish = new Promise<unknown>((resolve) => {
      resolveFinish = resolve
    })
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        call_id: "call_scoped",
        request,
        phase: "start",
        status: "running",
        diagnostic: { redacted: true },
      })
      .mockReturnValueOnce(finish)
    const props = {
      surface: "tools" as const,
      onClose: () => {},
      readCallDetail: read,
    }
    const view = render(
      <ActivityEventDetail
        {...props}
        record={toolDetailRecord("ws_event", "start")}
      />
    )
    expect(await screen.findByText('"option":')).toBeInTheDocument()
    expect(screen.getByText("Sensitive values redacted")).toBeInTheDocument()
    expect(
      screen.getByText(/Waiting for response. The tool call is still running/)
    ).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('"response":')

    await user.click(screen.getByRole("tab", { name: "Raw JSON" }))
    await user.click(screen.getByRole("tab", { name: "Raw" }))
    const raw = document.querySelector('[data-json-mode="raw"]') as HTMLElement
    expect(raw).toHaveTextContent('"arguments":')
    expect(raw).toHaveTextContent('"VISIBLE_ARGUMENT"')
    expect(raw).toHaveTextContent('"credential": "<redacted>"')
    expect(raw).not.toHaveTextContent('"response":')
    expect(screen.getByText(/Waiting for response/)).toBeInTheDocument()

    view.rerender(
      <ActivityEventDetail
        {...props}
        record={toolDetailRecord("ws_event", "finish")}
      />
    )
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    expect(raw).toHaveTextContent('"VISIBLE_ARGUMENT"')
    expect(raw).not.toHaveTextContent('"response":')
    expect(screen.queryByText(/Waiting for response/)).toBeNull()

    resolveFinish({
      call_id: "call_scoped",
      request,
      response: { accepted: true },
      diagnostic: { redacted: true },
    })
    await waitFor(() => expect(raw).toHaveTextContent('"response":'))
    expect(raw).toHaveTextContent('"accepted": true')
    await user.click(screen.getByRole("tab", { name: "Overview" }))
    expect(screen.getByText("Request arguments")).toBeInTheDocument()
    expect(screen.getByText("Response")).toBeInTheDocument()
    expect(screen.queryByText(/Waiting for response/)).toBeNull()
  })

  it("treats missing in-flight payload as pending, not permanently unavailable", async () => {
    const user = userEvent.setup()
    const read = vi.fn().mockResolvedValue({ call_id: "call_scoped" })
    render(
      <ActivityEventDetail
        record={toolDetailRecord("ws_event", "start")}
        surface="tools"
        onClose={() => {}}
        readCallDetail={read}
      />
    )
    expect(
      await screen.findByText("Request arguments have not been recorded yet.")
    ).toBeInTheDocument()
    expect(screen.getByText(/Waiting for response/)).toBeInTheDocument()
    expect(screen.queryByText(/without request arguments/)).toBeNull()
    await user.click(screen.getByRole("tab", { name: "Raw JSON" }))
    expect(screen.getByText(/Waiting for response/)).toBeInTheDocument()
    expect(screen.queryByText("No request / response recorded")).toBeNull()
    expect(screen.queryByText("Request / response unavailable")).toBeNull()
  })

  it("polls a standalone Activity start transition until its canonical response arrives", async () => {
    vi.useFakeTimers()
    try {
      const request = { arguments: { option: "REQUEST_FIRST" } }
      const read = vi
        .fn()
        .mockResolvedValueOnce({
          call_id: "call_scoped",
          workspace_id: "ws_event",
          phase: "start",
          status: "running",
          request,
          diagnostic: { redacted: true },
        })
        .mockResolvedValueOnce({
          call_id: "call_scoped",
          workspace_id: "ws_event",
          phase: "finish",
          status: "ok",
          response: { result: "ARRIVED_LATER" },
        })
      render(
        <ActivityEventDetail
          record={toolDetailRecord("ws_event", "start")}
          surface="activity"
          onClose={() => {}}
          readCallDetail={read}
        />
      )
      await act(async () => {
        await Promise.resolve()
      })
      expect(read).toHaveBeenCalledTimes(1)
      expect(screen.getByText('"option":')).toBeInTheDocument()
      expect(screen.getByText("Sensitive values redacted")).toBeInTheDocument()
      expect(screen.getByText(/Waiting for response/)).toBeInTheDocument()
      expect(document.body).not.toHaveTextContent("ARRIVED_LATER")

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })
      expect(read).toHaveBeenCalledTimes(2)
      expect(screen.getByText('"option":')).toBeInTheDocument()
      expect(screen.getByText('"result":')).toBeInTheDocument()
      expect(document.body).toHaveTextContent("ARRIVED_LATER")
      expect(screen.queryByText(/Waiting for response/)).toBeNull()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000)
      })
      expect(read).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("retains the Activity request through a transient polling failure and recovers", async () => {
    vi.useFakeTimers()
    try {
      const read = vi
        .fn()
        .mockResolvedValueOnce({
          call_id: "call_scoped",
          phase: "start",
          request: { arguments: { keep: "PRESERVED_REQUEST" } },
        })
        .mockRejectedValueOnce(new Error("TRANSIENT_PRIVATE_FAILURE"))
        .mockResolvedValueOnce({
          call_id: "call_scoped",
          phase: "finish",
          status: "failed",
          error: { message: "SAFE_RUNTIME_ERROR" },
        })
      render(
        <ActivityEventDetail
          record={toolDetailRecord("ws_event", "start")}
          surface="activity"
          onClose={() => {}}
          readCallDetail={read}
        />
      )
      await act(async () => {
        await Promise.resolve()
      })
      expect(screen.getByText('"keep":')).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })
      expect(screen.getByText('"keep":')).toBeInTheDocument()
      expect(document.body).toHaveTextContent("PRESERVED_REQUEST")
      expect(screen.getByText(/could not be loaded/)).toBeInTheDocument()
      expect(document.body).not.toHaveTextContent("TRANSIENT_PRIVATE_FAILURE")
      expect(screen.getByText(/Waiting for response/)).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })
      expect(read).toHaveBeenCalledTimes(3)
      expect(screen.getByText('"keep":')).toBeInTheDocument()
      expect(screen.getByText('"message":')).toBeInTheDocument()
      expect(document.body).toHaveTextContent("SAFE_RUNTIME_ERROR")
      expect(screen.queryByText(/Waiting for response/)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("stops polling an Activity start once canonical finish has no response", async () => {
    vi.useFakeTimers()
    try {
      const read = vi.fn().mockResolvedValue({
        call_id: "call_scoped",
        workspace_id: "ws_event",
        phase: "finish",
        status: "ok",
        request: { arguments: { keep: true } },
      })
      render(
        <ActivityEventDetail
          record={toolDetailRecord("ws_event", "start")}
          surface="activity"
          onClose={() => {}}
          readCallDetail={read}
        />
      )
      await act(async () => {
        await Promise.resolve()
      })
      expect(screen.getByText('"keep":')).toBeInTheDocument()
      expect(screen.queryByText(/Waiting for response/)).toBeNull()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000)
      })
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("cancels an Activity poll when the selected run changes", async () => {
    vi.useFakeTimers()
    try {
      const initial = toolDetailRecord("ws_event", "start")
      const event = { ...initial.latest, run_id: "run_old" }
      const oldRecord = {
        ...initial,
        first: event,
        latest: event,
        steps: [event],
      }
      const nextEvent = { ...event, run_id: "run_new" }
      const newRecord = {
        ...initial,
        first: nextEvent,
        latest: nextEvent,
        steps: [nextEvent],
      }
      const read = vi
        .fn()
        .mockResolvedValueOnce({
          phase: "start",
          call_id: "call_scoped",
          request: { arguments: { source: "OLD_RUN" } },
        })
        .mockResolvedValueOnce({
          phase: "finish",
          call_id: "call_scoped",
          request: { arguments: { source: "NEW_RUN" } },
        })
      const props = {
        surface: "activity" as const,
        onClose: () => {},
        readCallDetail: read,
      }
      const view = render(<ActivityEventDetail {...props} record={oldRecord} />)
      await act(async () => {
        await Promise.resolve()
      })
      expect(document.body).toHaveTextContent("OLD_RUN")
      view.rerender(<ActivityEventDetail {...props} record={newRecord} />)
      await act(async () => {
        await Promise.resolve()
      })
      expect(document.body).toHaveTextContent("NEW_RUN")
      expect(document.body).not.toHaveTextContent("OLD_RUN")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000)
      })
      expect(read).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("uses the selected event workspace, never an ambient scope", async () => {
    const read = vi.fn().mockResolvedValue({ response: { accepted: true } })
    renderToolDetail(read, "ws_event")
    await waitFor(() =>
      expect(read).toHaveBeenCalledWith("call_scoped", "ws_event")
    )
    expect(await screen.findByText('"accepted":')).toBeInTheDocument()
  })

  it.each([
    ["workspace_id", "ws_foreign"],
    ["call_id", "call_foreign"],
  ])(
    "rejects foreign canonical %s before displaying payloads",
    async (key, value) => {
      const user = userEvent.setup()
      renderToolDetail(
        vi.fn().mockResolvedValue({
          [key]: value,
          request: { arguments: { private: "FOREIGN_WORKSPACE_SECRET" } },
        }),
        "ws_event"
      )
      expect(
        await screen.findByText(/invalid canonical call detail response/)
      ).toBeInTheDocument()
      expect(document.body).not.toHaveTextContent("FOREIGN_WORKSPACE_SECRET")
      await user.click(screen.getByRole("tab", { name: "Raw JSON" }))
      expect(document.body).not.toHaveTextContent("FOREIGN_WORKSPACE_SECRET")
    }
  )

  it("blocks unscoped reads but retains public event metadata", async () => {
    const user = userEvent.setup()
    const read = vi.fn()
    renderToolDetail(read)
    expect(
      screen.getByText(/This event has no workspace ID/)
    ).toBeInTheDocument()
    expect(read).not.toHaveBeenCalled()
    expect(
      screen.queryByRole("button", { name: "Retry tool-call detail" })
    ).toBeNull()
    await user.click(screen.getByRole("tab", { name: "Raw JSON" }))
    expect(screen.getByText("Workspace scope required")).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Event metadata" }))
    await user.click(screen.getByRole("tab", { name: "Raw" }))
    expect(document.querySelector('[data-json-mode="raw"]')).toHaveTextContent(
      '"call_id": "call_scoped"'
    )
  })

  it.each([
    ["not_found", "The call detail was not found in this workspace"],
    ["unavailable", "Canonical call detail is unavailable"],
    ["rejected", "The canonical call detail could not be loaded"],
  ])(
    "handles %s without exposing the rejection payload",
    async (code, expected) => {
      const rejection = Object.assign(
        new Error("SECRET_INTERNAL_ERROR_PAYLOAD"),
        { code }
      )
      renderToolDetail(vi.fn().mockRejectedValue(rejection), "ws_event")
      expect(await screen.findByText(new RegExp(expected))).toBeInTheDocument()
      expect(document.body).not.toHaveTextContent(
        "SECRET_INTERNAL_ERROR_PAYLOAD"
      )
      expect(
        screen.getByRole("button", { name: "Retry tool-call detail" })
      ).toBeInTheDocument()
    }
  )

  it.each([null, [], {}, { diagnostic: null }])(
    "shows invalid response instead of endless loading for %j",
    async (response) => {
      renderToolDetail(vi.fn().mockResolvedValue(response), "ws_event")
      expect(
        await screen.findByText(/invalid canonical call detail response/)
      ).toBeInTheDocument()
      expect(screen.queryByLabelText("Loading tool-call detail")).toBeNull()
    }
  )

  it("distinguishes a valid call without diagnostics from a failed fetch", async () => {
    renderToolDetail(
      vi.fn().mockResolvedValue({
        call_id: "call_scoped",
        diagnostic: { redacted: true, truncated: true },
      }),
      "ws_event"
    )
    expect(
      await screen.findByText(
        /runtime returned this call without request arguments/
      )
    ).toBeInTheDocument()
    expect(screen.getByText("Sensitive values redacted")).toBeInTheDocument()
    expect(screen.getByText("Response truncated")).toBeInTheDocument()
    expect(
      screen.queryByText(/Canonical call detail is unavailable/)
    ).toBeNull()
  })

  it("retries after rejection and never displays stale detail from a previous scope", async () => {
    const user = userEvent.setup()
    let resolveOld!: (value: unknown) => void
    const pending = new Promise<unknown>((resolve) => {
      resolveOld = resolve
    })
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce({ response: { accepted: true } })
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ response: { scope: "new" } })
    const view = renderToolDetail(read, "ws_event")
    expect(await screen.findByText(/could not be loaded/)).toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Retry tool-call detail" })
    )
    expect(await screen.findByText('"accepted":')).toBeInTheDocument()
    view.rerender(
      <ActivityEventDetail
        record={toolDetailRecord("ws_old")}
        surface="tools"
        onClose={() => {}}
        readCallDetail={read}
      />
    )
    await waitFor(() =>
      expect(read).toHaveBeenCalledWith("call_scoped", "ws_old")
    )
    view.rerender(
      <ActivityEventDetail
        record={toolDetailRecord("ws_new")}
        surface="tools"
        onClose={() => {}}
        readCallDetail={read}
      />
    )
    expect(await screen.findByText('"scope":')).toBeInTheDocument()
    resolveOld({ response: { secret: "LATE_STALE_DETAIL" } })
    await pending
    expect(document.body).not.toHaveTextContent("LATE_STALE_DETAIL")
  })
})
