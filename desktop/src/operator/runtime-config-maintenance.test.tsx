import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  initializeRuntimeConfig,
  resetRuntimeConfig,
} from "@/native/protected"
import { readRuntimeTargets, type RuntimeTargetView } from "@/native/runtime"

import { RuntimeConfigMaintenance } from "./runtime-config-maintenance"

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock("@/native/runtime", () => ({ readRuntimeTargets: vi.fn() }))
vi.mock("@/native/protected", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/native/protected")>()),
  initializeRuntimeConfig: vi.fn(),
  resetRuntimeConfig: vi.fn(),
}))

const reset = vi.mocked(resetRuntimeConfig)
const initialize = vi.mocked(initializeRuntimeConfig)
const targets = vi.mocked(readRuntimeTargets)

const target = {
  target_id: "target_a",
  binary_installed: true,
  configured: true,
  running: false,
  ownership_conflict: false,
  state: "stopped",
} as RuntimeTargetView

beforeEach(() => {
  reset.mockReset()
  initialize.mockReset()
  targets.mockReset()
  targets.mockResolvedValue({
    targets: [target],
    switch_generation: 9,
  } as never)
})

describe("runtime configuration maintenance", () => {
  it("explains a missing executable as a prerequisite and offers no change", () => {
    render(
      <RuntimeConfigMaintenance
        target={{ ...target, binary_installed: false }}
        busy={false}
        onRefresh={vi.fn()}
      />
    )
    expect(screen.getByText(/verified CodeMCP executable is required/)).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: /Reset configuration/ })
    ).toBeDisabled()
  })

  it("resets only after the exact phrase, bound to the freshly inspected target", async () => {
    reset.mockResolvedValue({ target_id: "target_a", configured: false, state: "missing" })
    const refresh = vi.fn()
    const user = userEvent.setup()
    render(<RuntimeConfigMaintenance target={target} busy={false} onRefresh={refresh} />)
    await user.click(screen.getByRole("button", { name: /Reset configuration/ }))
    const confirm = screen.getByRole("button", { name: "Delete configuration" })
    expect(confirm).toBeDisabled()
    await user.type(screen.getByLabelText("Confirmation phrase"), "delete configuration")
    expect(confirm).toBeDisabled()
    await user.clear(screen.getByLabelText("Confirmation phrase"))
    await user.type(screen.getByLabelText("Confirmation phrase"), "DELETE CONFIGURATION")
    await user.click(confirm)
    await waitFor(() => expect(reset).toHaveBeenCalledTimes(1))
    expect(reset).toHaveBeenCalledWith(
      { targetId: "target_a", generation: 9, state: "stopped", runId: undefined },
      "DELETE CONFIGURATION"
    )
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })

  it("refuses to act when the inspected target changed since it was rendered", async () => {
    targets.mockResolvedValue({
      targets: [{ ...target, state: "ready" }],
      switch_generation: 9,
    } as never)
    const user = userEvent.setup()
    render(<RuntimeConfigMaintenance target={target} busy={false} onRefresh={vi.fn()} />)
    await user.click(screen.getByRole("button", { name: /Reinitialize and rotate token/ }))
    await user.type(screen.getByLabelText("Confirmation phrase"), "REINITIALIZE CONFIGURATION")
    await user.click(screen.getByRole("button", { name: "Reinitialize" }))
    await waitFor(() => expect(targets).toHaveBeenCalled())
    expect(initialize).not.toHaveBeenCalled()
  })

  it("initializes an unconfigured target without a phrase", async () => {
    initialize.mockResolvedValue({
      target_id: "target_a",
      configured: true,
      state: "stopped",
      runtime_sync_pending: false,
      token_delivered: true,
    })
    const unconfigured = { ...target, configured: false, state: "missing" } as RuntimeTargetView
    targets.mockResolvedValue({ targets: [unconfigured], switch_generation: 9 } as never)
    const user = userEvent.setup()
    render(<RuntimeConfigMaintenance target={unconfigured} busy={false} onRefresh={vi.fn()} />)
    await user.click(screen.getByRole("button", { name: /Initialize configuration/ }))
    await user.click(screen.getByRole("button", { name: "Initialize" }))
    await waitFor(() => expect(initialize).toHaveBeenCalledTimes(1))
    expect(initialize.mock.calls[0][1]).toEqual({ force: false, confirmation: undefined })
  })
})
