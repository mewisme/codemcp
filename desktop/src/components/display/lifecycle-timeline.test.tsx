import { render, screen, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { LifecycleTimeline } from "./lifecycle-timeline"

describe("LifecycleTimeline", () => {
  it("renders sequential read-only events with explicit backend states", () => {
    render(
      <LifecycleTimeline
        label="Runtime events"
        compact
        steps={[
          {
            id: "ok",
            title: "Validated",
            state: "completed",
            time: "08:10",
            dateTime: "2026-10-16T08:10:00Z",
          },
          { id: "skip", title: "Optional", state: "skipped" },
          {
            id: "active",
            title: "Building",
            state: "active",
            description: "Compiling Go",
          },
          { id: "failure", title: "Failed request", state: "failed" },
          { id: "pending", title: "Verify", state: "pending" },
        ]}
      />
    )
    const timeline = screen.getByRole("list", { name: "Runtime events" })
    expect(within(timeline).getAllByRole("listitem")).toHaveLength(5)
    expect(
      within(timeline).getByText("Building").closest('[role="listitem"]')
    ).toHaveAttribute("aria-current", "step")
    expect(
      within(timeline).getByText("Failed request").closest('[role="listitem"]')
    ).toHaveAttribute("data-lifecycle-state", "failed")
    expect(
      within(timeline).getByText("Optional").closest('[role="listitem"]')
    ).toHaveAttribute("data-lifecycle-state", "skipped")
    expect(
      within(timeline).getByText("Verify").closest('[role="listitem"]')
    ).not.toHaveAttribute("data-completed")
    expect(within(timeline).getByText("08:10").closest("time")).toHaveAttribute(
      "datetime",
      "2026-10-16T08:10:00Z"
    )
    expect(within(timeline).queryByRole("tab")).toBeNull()
  })
})
