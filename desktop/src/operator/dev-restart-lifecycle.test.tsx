import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { DesktopDevRestartStatus } from "@/native/dev-restart"

import {
  DesktopDevRestartIndicator,
  DesktopDevRestartLifecycle,
} from "./dev-restart-lifecycle"
import { useDesktopDevRestartStatus } from "./use-dev-restart-status"

vi.mock("./use-dev-restart-status", () => ({
  useDesktopDevRestartStatus: vi.fn(),
}))

function status(value: DesktopDevRestartStatus, observedAt = 0) {
  vi.mocked(useDesktopDevRestartStatus).mockReturnValue({
    status: value,
    observedAt,
    refresh: vi.fn(),
  })
}

describe("Native development restart lifecycle", () => {
  beforeEach(() => vi.resetAllMocks())

  it("renders the active rebuild stage and bounded activity without a Go session", async () => {
    status({
      phase: "building_runtime",
      target_id: "wsl-dev",
      message: "Building Go runtime",
      logs: ["Validating WSL development target", "Building embedded frontend"],
    })
    render(<DesktopDevRestartLifecycle targetId="wsl-dev" />)
    expect(
      screen.getByText("Rebuild Go runtime").closest('[role="listitem"]')
    ).toHaveAttribute("aria-current", "step")
    expect(screen.getByText("Validate dev target")).toBeInTheDocument()
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /View restart activity/ }))
    expect(
      screen.getByText(/Validating WSL development target/)
    ).toBeInTheDocument()
  })

  it("preserves the native lifecycle when switching to another runtime target", () => {
    status({ phase: "restarting", target_id: "old-target" })
    render(<DesktopDevRestartLifecycle targetId="new-target" />)
    expect(screen.getByText(/another runtime target/)).toHaveTextContent(
      "old-target"
    )
    expect(
      screen.getByText("Restart managed service").closest('[role="listitem"]')
    ).toHaveAttribute("aria-current", "step")
  })

  it("shows native errors and makes the global indicator open the runtime page", async () => {
    status({ phase: "failed", target_id: "wsl-dev", error: "build failed" })
    render(
      <>
        <DesktopDevRestartLifecycle targetId="wsl-dev" />
        <DesktopDevRestartIndicator onOpenRuntime={vi.fn()} />
      </>
    )
    expect(screen.getByRole("alert")).toHaveTextContent("build failed")
    expect(
      screen.getByRole("button", {
        name: /Development restart: Restart failed/,
      })
    ).toBeInTheDocument()
  })

  it("does not announce completion before the new run becomes ready", () => {
    status({ phase: "waiting_ready", target_id: "wsl-dev" })
    render(<DesktopDevRestartLifecycle targetId="wsl-dev" />)
    expect(
      screen.getByText("Verify runtime readiness").closest('[role="listitem"]')
    ).toHaveAttribute("aria-current", "step")
    expect(screen.queryByText("Ready")).not.toBeInTheDocument()
  })
})
