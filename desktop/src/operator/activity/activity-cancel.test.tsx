import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopOperatorState } from "@/native/operator"
import { invokeDesktopRuntimeOperation } from "@/native/operator"
import type { DesktopConnectionSnapshot } from "@/native/runtime"

import { ActivityEventDetail } from "./event-detail"
import { ActivityEventExplorer } from "./event-explorer"
import { DesktopActivityPage } from "./index"
import type { ActivityEvent } from "./model"
import type { ActivityRecord } from "./records"

vi.mock("@/native/operator", async (load) => ({
  ...(await load<typeof import("@/native/operator")>()),
  invokeDesktopRuntimeOperation: vi.fn(),
}))

const running: ActivityEvent = {
  version: 1,
  sequence: 1,
  time: "2026-10-25T07:00:00Z",
  run_id: "runtime.tool_calls",
  level: "info",
  kind: "tool_call",
  event: "tool.started",
  phase: "start",
  status: "running",
  tool: "run_command",
  message: "Running a command",
  call_id: "call_one",
  workspace_id: "ws_one",
}

const record = (latest: ActivityEvent = running): ActivityRecord => ({
  key: "call:runtime.tool_calls:call_one",
  first: running,
  latest,
  steps: [running, ...(latest === running ? [] : [latest])],
})

const eligibleDetail = {
  call_id: "call_one",
  workspace_id: "ws_one",
  phase: "start",
  status: "running",
  request: { method: "tools/call" },
  cancel_eligible: true,
}

function inspector({
  latest = running,
  readCallDetail = vi.fn().mockResolvedValue(eligibleDetail),
  cancelCall = vi.fn().mockResolvedValue({
    call_id: "call_one",
    state: "cancellation_requested",
    accepted: true,
  }),
}: {
  latest?: ActivityEvent
  readCallDetail?: (callId: string, workspaceId: string) => Promise<unknown>
  cancelCall?: (callId: string, workspaceId: string) => Promise<unknown>
} = {}) {
  return (
    <ActivityEventDetail
      record={record(latest)}
      surface="tools"
      onClose={() => {}}
      readCallDetail={readCallDetail}
      cancelCall={cancelCall}
    />
  )
}

describe("Activity detail tool-call cancellation", () => {
  it("requires explicit backend eligibility and an operator confirmation", async () => {
    const user = userEvent.setup()
    const readCallDetail = vi.fn().mockResolvedValue(eligibleDetail)
    const cancelCall = vi.fn().mockResolvedValue({
      call_id: "call_one",
      state: "cancellation_requested",
      accepted: true,
    })
    render(inspector({ readCallDetail, cancelCall }))

    await user.click(
      await screen.findByRole("button", { name: "Cancel tool call" })
    )
    const dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveTextContent("call_one")
    expect(dialog).toHaveTextContent("ws_one")
    expect(cancelCall).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    expect(cancelCall).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: "Cancel tool call" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel tool call",
      })
    )
    await waitFor(() =>
      expect(cancelCall).toHaveBeenCalledExactlyOnceWith("call_one", "ws_one")
    )
    expect(
      await screen.findByText(/Cancellation requested\. Waiting for runtime/)
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Cancel tool call" })
    ).toBeNull()
    await waitFor(() => expect(readCallDetail).toHaveBeenCalledTimes(2))
    expect(document.body).not.toHaveTextContent("Call cancelled")
  })

  it("shows pending state and never sends duplicate cancellation requests", async () => {
    const user = userEvent.setup()
    let resolveCancellation!: (value: unknown) => void
    const cancelCall = vi.fn().mockImplementation(
      () =>
        new Promise<unknown>((resolve) => {
          resolveCancellation = resolve
        })
    )
    render(inspector({ cancelCall }))
    await user.click(
      await screen.findByRole("button", { name: "Cancel tool call" })
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel tool call",
      })
    )
    expect(screen.getByText("Requesting cancellation…")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Cancel tool call" })
    ).toBeNull()
    expect(cancelCall).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveCancellation({
        call_id: "call_one",
        state: "cancellation_requested",
        accepted: true,
      })
    })
  })

  it.each([
    {
      name: "missing eligibility flag",
      detail: { ...eligibleDetail, cancel_eligible: undefined },
    },
    {
      name: "explicitly ineligible",
      detail: { ...eligibleDetail, cancel_eligible: false },
    },
    {
      name: "invalid eligibility type",
      detail: { ...eligibleDetail, cancel_eligible: "true" },
    },
    {
      name: "canonical completed state",
      detail: { ...eligibleDetail, phase: "finish", status: "completed" },
    },
    {
      name: "canonical response already available",
      detail: { ...eligibleDetail, response: { ok: true } },
    },
  ])("does not offer cancellation with $name", async ({ detail }) => {
    const readCallDetail = vi.fn().mockResolvedValue(detail)
    const cancelCall = vi.fn()
    render(inspector({ readCallDetail, cancelCall }))
    await waitFor(() => expect(readCallDetail).toHaveBeenCalledTimes(1))
    expect(
      screen.queryByRole("button", { name: "Cancel tool call" })
    ).toBeNull()
    expect(cancelCall).not.toHaveBeenCalled()
  })

  it("does not offer cancellation for a finished stream even if canonical detail is eligible", async () => {
    const cancelCall = vi.fn()
    render(
      inspector({
        latest: {
          ...running,
          sequence: 2,
          phase: "finish",
          event: "tool.completed",
          status: "ok",
        },
        cancelCall,
      })
    )
    expect(
      screen.queryByRole("button", { name: "Cancel tool call" })
    ).toBeNull()
    expect(cancelCall).not.toHaveBeenCalled()
  })

  it("reports rejected cancellation and refreshes the runtime detail", async () => {
    const user = userEvent.setup()
    const readCallDetail = vi.fn().mockResolvedValue(eligibleDetail)
    const cancelCall = vi.fn().mockResolvedValue({
      call_id: "call_one",
      state: "already_finished",
      accepted: false,
    })
    render(inspector({ readCallDetail, cancelCall }))
    await user.click(
      await screen.findByRole("button", { name: "Cancel tool call" })
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel tool call",
      })
    )
    expect(
      await screen.findByText(
        /Cancellation not accepted \(runtime state: already_finished\)/
      )
    ).toBeInTheDocument()
    await waitFor(() => expect(readCallDetail).toHaveBeenCalledTimes(2))
  })

  it("surfaces failures without pretending the call was cancelled", async () => {
    const user = userEvent.setup()
    const readCallDetail = vi.fn().mockResolvedValue(eligibleDetail)
    const cancelCall = vi
      .fn()
      .mockRejectedValue(new Error("Operator access denied"))
    render(inspector({ readCallDetail, cancelCall }))
    await user.click(
      await screen.findByRole("button", { name: "Cancel tool call" })
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel tool call",
      })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Operator access denied"
    )
    await waitFor(() => expect(readCallDetail).toHaveBeenCalledTimes(2))
    expect(document.body).not.toHaveTextContent("Call cancelled")
  })

  it("rejects a cancellation reply for a different call", async () => {
    const user = userEvent.setup()
    const cancelCall = vi.fn().mockResolvedValue({
      call_id: "call_other",
      state: "cancelled",
      accepted: true,
    })
    render(inspector({ cancelCall }))
    await user.click(
      await screen.findByRole("button", { name: "Cancel tool call" })
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel tool call",
      })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Invalid cancellation response"
    )
  })

  it("invalidates an open confirmation when the runtime binding changes", async () => {
    const user = userEvent.setup()
    const cancelCall = vi.fn()
    const props = {
      events: [running],
      visibleLimit: 10,
      loading: false,
      canLoadMore: false,
      onLoadMore: () => {},
      selectedKey: record().key,
      onSelect: () => {},
      surface: "tools" as const,
      cancelCall,
    }
    const view = render(
      <ActivityEventExplorer
        {...props}
        runtimeBindingKey="target_a:run_a"
        readCallDetail={vi.fn().mockResolvedValue(eligibleDetail)}
      />
    )
    await user.click(
      await screen.findByRole("button", { name: "Cancel tool call" })
    )
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    view.rerender(
      <ActivityEventExplorer
        {...props}
        runtimeBindingKey="target_a:run_b"
        readCallDetail={vi.fn().mockImplementation(() => new Promise(() => {}))}
      />
    )
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(
      screen.queryByRole("button", { name: "Cancel tool call" })
    ).toBeNull()
    expect(cancelCall).not.toHaveBeenCalled()
  })
})

const connected: DesktopConnectionSnapshot = {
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
  connection_generation: 2,
  connected: true,
  streams: {
    "runtime.tool_calls": {
      events: [{ ...running }],
      latest_sequence: 1,
      gap_count: 0,
      synchronized: true,
      resync_required: false,
      last_gap_reason: "",
    },
  },
}

describe("Activity cancel runtime binding", () => {
  beforeEach(() => {
    vi.mocked(invokeDesktopRuntimeOperation).mockReset()
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation((operation) => {
      if (operation === "workspace.list")
        return Promise.resolve([{ id: "ws_one", path: "/projects/one" }])
      if (operation === "activity.view") return Promise.resolve(eligibleDetail)
      if (operation === "activity.cancel")
        return Promise.resolve({
          call_id: "call_one",
          state: "cancellation_requested",
          accepted: true,
        })
      return Promise.resolve({})
    })
  })

  it("binds activity.cancel to the selected target, generation, run and event workspace", async () => {
    const user = userEvent.setup()
    render(
      <DesktopActivityPage
        targetId="target_a"
        switchGeneration={2}
        connection={connected}
        workspaceId="ws_one"
        activeTab="tools"
        query={vi.fn().mockResolvedValue({ events: [] })}
        readOperator={vi.fn().mockResolvedValue(operator)}
      />
    )
    await user.click(
      await screen.findByRole("button", { name: "Open event tool.started" })
    )
    await user.click(
      await screen.findByRole("button", { name: "Cancel tool call" })
    )
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalledWith(
      "activity.cancel",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel tool call",
      })
    )
    await waitFor(() =>
      expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
        "activity.cancel",
        { call_id: "call_one", workspace_id: "ws_one" },
        true,
        "target_a",
        2,
        "run_a"
      )
    )
  })
})
