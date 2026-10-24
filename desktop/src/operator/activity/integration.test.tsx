import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, useLocation } from "react-router-dom"
import { toast } from "sonner"
import { describe, expect, it, vi } from "vitest"
vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    dismiss: vi.fn(),
  },
}))
import type {
  DesktopOperatorState,
  DesktopOperatorStream,
} from "@/native/operator"
import type { DesktopConnectionSnapshot } from "@/native/runtime"

import { DesktopActivityPage } from "./index"
import { DesktopActivityRoute } from "./route"

Element.prototype.hasPointerCapture = () => false
Element.prototype.setPointerCapture = () => {}
Element.prototype.releasePointerCapture = () => {}
Element.prototype.scrollIntoView = () => {}

vi.mock("@/workspace-management/client", () => ({
  createWorkspaceManagementClient: () => ({
    list: async () => [
      { id: "ws_alpha", path: "/projects/alpha" },
      { id: "ws_beta", path: "/projects/beta" },
    ],
  }),
}))
function connection(target: string, run: string): DesktopConnectionSnapshot {
  return {
    phase: "connected",
    target_id: target,
    run_id: run,
    control_connected: true,
    stream_connected: true,
    reconnect_attempt: 0,
    runtime_replacements: 0,
  }
}

function operator(
  stream: Partial<DesktopOperatorStream>,
  target = "target_a",
  run = "run_a"
): DesktopOperatorState {
  return {
    target_id: target,
    run_id: run,
    connection_generation: target === "target_a" ? 1 : 2,
    connected: true,
    streams: {
      "runtime.events": {
        events: [],
        latest_sequence: 3,
        gap_count: 1,
        synchronized: false,
        resync_required: true,
        last_gap_reason: "overflow",
        ...stream,
      },
    },
  }
}

describe("Desktop Activity live recovery", () => {
  it("hides cached runtime events immediately when the requested workspace is no longer registered", async () => {
    const query = vi.fn().mockResolvedValue({
      events: [
        {
          version: 1,
          sequence: 1,
          time: "2026-10-18T07:00:00Z",
          workspace_id: "ws_alpha",
          event: "runtime.recorded",
          kind: "info",
          level: "info",
          message: "alpha-only record",
        },
      ],
    })
    const readOperator = vi
      .fn()
      .mockResolvedValue(
        operator({ synchronized: true, resync_required: false })
      )
    const renderPage = (workspaceId: string) => (
      <DesktopActivityPage
        targetId="target_a"
        switchGeneration={1}
        connection={connection("target_a", "run_a")}
        workspaceId={workspaceId}
        query={query}
        readOperator={readOperator}
      />
    )
    const view = render(renderPage("ws_alpha"))
    expect(await screen.findByText("alpha-only record")).toBeInTheDocument()
    view.rerender(renderPage("ws_unregistered"))
    expect(screen.queryByText("alpha-only record")).not.toBeInTheDocument()
    expect(query).not.toHaveBeenCalledWith(
      expect.objectContaining({ workspace: "ws_unregistered" }),
      expect.anything(),
      expect.anything(),
      expect.anything()
    )
  })

  it("selects a registered workspace and persists its route scope across tabs and event selection", async () => {
    const user = userEvent.setup()
    const query = vi.fn().mockResolvedValue({ events: [] })
    const readOperator = vi
      .fn()
      .mockResolvedValue(
        operator({ synchronized: true, resync_required: false })
      )
    function RoutedActivity() {
      const location = useLocation()
      return (
        <>
          <output data-testid="activity-location">
            {location.pathname + location.search}
          </output>
          <DesktopActivityRoute
            targetId="target_a"
            switchGeneration={1}
            workspaceId={
              new URLSearchParams(location.search).get("workspace_id") ??
              undefined
            }
            connection={connection("target_a", "run_a")}
            query={query}
            readOperator={readOperator}
          />
        </>
      )
    }
    render(
      <MemoryRouter initialEntries={["/activity"]}>
        <RoutedActivity />
      </MemoryRouter>
    )
    const selector = await screen.findByRole("combobox", {
      name: "Activity workspace scope",
    })
    await user.click(selector)
    await user.click(screen.getByRole("option", { name: "/projects/beta" }))
    await waitFor(() =>
      expect(screen.getByTestId("activity-location")).toHaveTextContent(
        "/activity?workspace_id=ws_beta"
      )
    )
    await waitFor(() =>
      expect(query).toHaveBeenCalledWith(
        { limit: 100, workspace: "ws_beta" },
        "target_a",
        1,
        "run_a"
      )
    )
    await user.click(screen.getByRole("tab", { name: "Processes" }))
    expect(screen.getByTestId("activity-location")).toHaveTextContent(
      "/activity?workspace_id=ws_beta&tab=processes"
    )
    expect(
      screen.getByRole("region", { name: "processes Go records" })
    ).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Executions" }))
    expect(
      screen.getByRole("region", { name: "executions Go records" })
    ).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Completions" }))
    expect(
      screen.getByRole("region", { name: "completions Go records" })
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole("combobox", { name: "Activity workspace scope" })
    )
    await user.click(screen.getByRole("option", { name: "All workspaces" }))
    expect(screen.getByTestId("activity-location")).toHaveTextContent(
      "/activity?tab=completions"
    )
    expect(
      screen.getByRole("region", { name: "completions Go records" })
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Select a registered workspace to inspect completions/)
    ).toBeInTheDocument()
  })

  it("passes canonical Go journal filters to logs.query, resets cursor and shows omission", async () => {
    const user = userEvent.setup()
    const query = vi.fn().mockResolvedValue({
      events: [],
      has_more: false,
      oversized_omitted: 3,
    })
    render(
      <DesktopActivityPage
        targetId="target_a"
        switchGeneration={1}
        connection={connection("target_a", "run_a")}
        query={query}
        readOperator={vi
          .fn()
          .mockResolvedValue(
            operator({ synchronized: true, resync_required: false })
          )}
      />
    )
    await waitFor(() =>
      expect(query).toHaveBeenCalledWith({ limit: 100 }, "target_a", 1, "run_a")
    )
    expect(
      await screen.findByText(/3 oversized log entries omitted/)
    ).toBeInTheDocument()
    await user.type(
      screen.getByRole("textbox", { name: "Search canonical Go logs" }),
      "error"
    )
    await waitFor(() =>
      expect(query).toHaveBeenCalledWith(
        { limit: 100, grep: "error" },
        "target_a",
        1,
        "run_a"
      )
    )
    await user.type(
      screen.getByRole("textbox", { name: "Filter log source on Go" }),
      "runtime"
    )
    await waitFor(() =>
      expect(query).toHaveBeenCalledWith(
        { limit: 100, grep: "error", source: "runtime" },
        "target_a",
        1,
        "run_a"
      )
    )
    expect(query.mock.calls.every(([input]) => !input.cursor)).toBe(true)
  })
  it("shows synthetic overflow and clears the toast only after journal and snapshot reconciliation", async () => {
    const overflow = operator({})
    const recovered = operator({ synchronized: true, resync_required: false })
    const readOperator = vi
      .fn()
      .mockResolvedValueOnce(overflow)
      .mockResolvedValue(recovered)
    const query = vi.fn().mockResolvedValue({ events: [] })

    render(
      <DesktopActivityPage
        targetId="target_a"
        switchGeneration={1}
        connection={connection("target_a", "run_a")}
        query={query}
        readOperator={readOperator}
      />
    )

    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        expect.stringMatching(
          /Stream overflow: waiting for an authoritative resync/
        ),
        expect.objectContaining({ id: "desktop-activity-gap" })
      )
    )
    await waitFor(
      () => {
        expect(readOperator).toHaveBeenCalledTimes(2)
        expect(toast.dismiss).toHaveBeenCalledWith("desktop-activity-gap")
      },
      { timeout: 4500 }
    )
    // A historical gap count remains one after successful resync, but must not
    // trigger the warning again on the next normal polling iteration.
    await waitFor(() => expect(readOperator).toHaveBeenCalledTimes(3), {
      timeout: 4500,
    })
    expect(screen.queryByText("Stream recovery")).not.toBeInTheDocument()
    expect(query).toHaveBeenCalledWith({ limit: 100 }, "target_a", 1, "run_a")
  }, 6500)

  it("discards an in-flight journal response from the previous runtime after a switch", async () => {
    let resolveOld!: (value: unknown) => void
    const oldRequest = new Promise<unknown>((resolve) => {
      resolveOld = resolve
    })
    const query = vi.fn((_input: unknown, targetId?: string) =>
      targetId === "target_a"
        ? oldRequest
        : Promise.resolve({
            events: [
              {
                version: 1,
                sequence: 4,
                time: "2026-10-08T00:00:00Z",
                event: "new.runtime",
                kind: "info",
                level: "info",
                message: "new runtime",
              },
            ],
          })
    )
    const readOperator = vi.fn().mockResolvedValue(
      operator(
        {
          synchronized: true,
          resync_required: false,
        },
        "target_b",
        "run_b"
      )
    )
    const view = render(
      <DesktopActivityPage
        targetId="target_a"
        switchGeneration={1}
        connection={connection("target_a", "run_a")}
        query={query}
        readOperator={readOperator}
      />
    )
    await waitFor(() =>
      expect(query).toHaveBeenCalledWith({ limit: 100 }, "target_a", 1, "run_a")
    )
    view.rerender(
      <DesktopActivityPage
        targetId="target_b"
        switchGeneration={2}
        connection={connection("target_b", "run_b")}
        query={query}
        readOperator={readOperator}
      />
    )
    expect(await screen.findByText("new runtime")).toBeInTheDocument()
    await act(async () => {
      resolveOld({
        events: [
          {
            version: 1,
            sequence: 1,
            time: "2026-10-07T00:00:00Z",
            event: "old.runtime",
            kind: "info",
            level: "info",
            message: "stale runtime",
          },
        ],
      })
      await oldRequest
    })
    expect(screen.queryByText("stale runtime")).not.toBeInTheDocument()
  })
})
