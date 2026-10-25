import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopOperatorState } from "@/native/operator"
import { invokeDesktopRuntimeOperation } from "@/native/operator"
import type { DesktopConnectionSnapshot } from "@/native/runtime"

import { DesktopActivityPage } from "./index"
import { StreamItems } from "./stream-items"

vi.mock("@/native/operator", async (load) => ({
  ...(await load<typeof import("@/native/operator")>()),
  invokeDesktopRuntimeOperation: vi.fn(),
}))

const connected: DesktopConnectionSnapshot = {
  phase: "connected",
  target_id: "target_a",
  run_id: "run_a",
  control_connected: true,
  stream_connected: true,
  reconnect_attempt: 0,
  runtime_replacements: 0,
}
const event = (workspace_id: string, call_id: string, sequence: number) => ({
  sequence,
  time: "2026-10-18T07:00:00Z",
  workspace_id,
  call_id,
  kind: "tool_call",
  event: "tool.completed",
  phase: "finish",
  status: "ok",
  tool: "project_context",
  message: "completed",
})
const operator = (
  events: ReturnType<typeof event>[]
): DesktopOperatorState => ({
  target_id: "target_a",
  run_id: "run_a",
  connection_generation: 2,
  connected: true,
  streams: {
    "runtime.tool_calls": {
      events,
      latest_sequence: events.length,
      gap_count: 0,
      synchronized: true,
      resync_required: false,
      last_gap_reason: "",
    },
  },
})
const history = vi.fn().mockResolvedValue({ events: [] })

function activityPage(
  readOperator: () => Promise<DesktopOperatorState>,
  overrides: {
    targetId?: string
    workspaceId?: string
    connection?: DesktopConnectionSnapshot
  } = {}
) {
  return (
    <DesktopActivityPage
      targetId={overrides.targetId ?? "target_a"}
      switchGeneration={2}
      workspaceId={
        "workspaceId" in overrides ? overrides.workspaceId : "ws_owned"
      }
      connection={overrides.connection ?? connected}
      activeTab="tools"
      query={history}
      readOperator={readOperator}
    />
  )
}

describe("Desktop Activity authenticated typed reads", () => {
  beforeEach(() => {
    history.mockClear()
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockReset()
      .mockImplementation((operation) =>
        operation === "workspace.list"
          ? Promise.resolve([
              { id: "ws_owned", path: "/projects/owned" },
              { id: "ws_foreign", path: "/projects/foreign" },
            ])
          : Promise.resolve({})
      )
  })

  it("renders an empty tool stream without querying activity.view", async () => {
    render(activityPage(vi.fn().mockResolvedValue(operator([]))))
    expect(await screen.findByText("No recorded events")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Open event/ })).toBeNull()
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalledWith(
      "activity.view",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
  })

  it("filters foreign workspace events and reads selected canonical call detail with runtime binding", async () => {
    const user = userEvent.setup()
    const readOperator = vi
      .fn()
      .mockResolvedValue(
        operator([
          event("ws_foreign", "call_foreign", 1),
          event("ws_owned", "call_owned", 2),
        ])
      )
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation((operation) =>
      operation === "workspace.list"
        ? Promise.resolve([{ id: "ws_owned", path: "/projects/owned" }])
        : Promise.resolve({
            event: event("ws_owned", "call_owned", 2),
            request: { method: "tools/call" },
            response: { accepted: true },
            diagnostic: { redacted: true },
          })
    )
    render(activityPage(readOperator))
    const row = await screen.findByRole("button", {
      name: "Open event tool.completed",
    })
    expect(
      document.querySelector("[data-activity-event-list]")
    ).toHaveTextContent("1 entries")
    await user.click(row)
    const inspector = document.querySelector(
      "[data-activity-event-detail]"
    ) as HTMLElement
    expect(within(inspector).getByText("call_owned")).toBeInTheDocument()
    await waitFor(() =>
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "activity.view",
        { call_id: "call_owned", workspace_id: "ws_owned" },
        false,
        "target_a",
        2,
        "run_a"
      )
    )
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalledWith(
      "activity.view",
      { call_id: "call_foreign", workspace_id: "ws_owned" },
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
    expect(
      await within(inspector).findByText("Canonical tool-call detail")
    ).toBeInTheDocument()
  })

  it("reads global-stream tool detail using the selected event workspace without page scope", async () => {
    const user = userEvent.setup()
    const readOperator = vi
      .fn()
      .mockResolvedValue(
        operator([
          event("ws_foreign", "call_foreign", 1),
          event("ws_owned", "call_owned", 2),
        ])
      )
    render(activityPage(readOperator, { workspaceId: undefined }))
    const rows = await screen.findAllByRole("button", {
      name: "Open event tool.completed",
    })
    expect(rows).toHaveLength(2)
    await user.click(rows[0])
    await waitFor(() =>
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "activity.view",
        { call_id: "call_owned", workspace_id: "ws_owned" },
        false,
        "target_a",
        2,
        "run_a"
      )
    )
  })

  it("rejects an unregistered requested scope without sending it to runtime", async () => {
    const readOperator = vi
      .fn()
      .mockResolvedValue(operator([event("ws_owned", "call_owned", 1)]))
    render(activityPage(readOperator, { workspaceId: "ws_unregistered" }))
    expect(
      await screen.findByText(/Workspace not registered on this runtime/)
    ).toBeInTheDocument()
    expect(history).not.toHaveBeenCalledWith(
      expect.objectContaining({ workspace: "ws_unregistered" }),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
    expect(
      screen.queryByRole("button", { name: "Open event tool.completed" })
    ).toBeNull()
  })

  it("discards a late detail from a replaced run instead of displaying its payload", async () => {
    const user = userEvent.setup()
    let resolveOld!: (value: unknown) => void
    const pending = new Promise<unknown>((resolve) => {
      resolveOld = resolve
    })
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation((operation) =>
      operation === "workspace.list"
        ? Promise.resolve([{ id: "ws_owned", path: "/projects/owned" }])
        : pending
    )
    const oldRead = vi
      .fn()
      .mockResolvedValue(operator([event("ws_owned", "call_old", 1)]))
    const view = render(activityPage(oldRead))
    await user.click(
      await screen.findByRole("button", { name: "Open event tool.completed" })
    )
    await waitFor(() =>
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "activity.view",
        { call_id: "call_old", workspace_id: "ws_owned" },
        false,
        "target_a",
        2,
        "run_a"
      )
    )
    const newConnection = { ...connected, run_id: "run_new" }
    view.rerender(
      activityPage(
        vi.fn().mockResolvedValue({
          ...operator([]),
          run_id: "run_new",
        }),
        { connection: newConnection }
      )
    )
    await act(async () => {
      resolveOld({ response: { secret: "LATE_OLD_RUN_PAYLOAD" } })
      await pending
    })
    expect(screen.queryByText("LATE_OLD_RUN_PAYLOAD")).not.toBeInTheDocument()
    expect(document.body).not.toHaveTextContent("LATE_OLD_RUN_PAYLOAD")
  })

  it("does not read detail without a connected target/run", async () => {
    render(
      activityPage(
        vi
          .fn()
          .mockResolvedValue(operator([event("ws_owned", "call_owned", 1)])),
        {
          connection: {
            ...connected,
            phase: "disconnected",
            control_connected: false,
          },
        }
      )
    )
    expect(await screen.findByText("No recorded events")).toBeInTheDocument()
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()
  })

  it("builds missing stream messages from public tool lifecycle fields only", async () => {
    const state = operator([])
    state.streams["runtime.tool_calls"].events = [
      {
        ...event("ws_owned", "call_start", 1),
        event: "tool.started",
        phase: "start",
        message: undefined,
        request: { secret: "PRIVATE_STREAM_ARGUMENTS" },
      },
      {
        ...event("ws_owned", "call_finish", 2),
        phase: "finish",
        status: "error",
        message: undefined,
        response: { secret: "PRIVATE_STREAM_RESPONSE" },
      },
    ]
    render(
      <StreamItems
        stream={state.streams["runtime.tool_calls"]}
        streamName="runtime.activity"
        surface="activity"
        workspaceId="ws_owned"
        selectedKey={null}
        onSelect={() => {}}
        readCallDetail={vi.fn()}
      />
    )
    expect(screen.getByText("Loading project context")).toBeInTheDocument()
    expect(screen.getByText("Could not load project context")).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent("PRIVATE_STREAM_ARGUMENTS")
    expect(document.body).not.toHaveTextContent("PRIVATE_STREAM_RESPONSE")
  })
})
