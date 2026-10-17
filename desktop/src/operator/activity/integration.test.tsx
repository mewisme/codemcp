import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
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
