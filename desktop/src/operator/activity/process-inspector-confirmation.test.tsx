import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { clearFinishedProcess, listDomain, viewDomain } from "./domain-client"
import { ActivityDomainPanel } from "./domain-panel"

vi.mock("./domain-client", async (original) => ({
  ...(await original<typeof import("./domain-client")>()),
  clearFinishedProcess: vi.fn(),
  listDomain: vi.fn(),
  viewDomain: vi.fn(),
}))

const binding = {
  targetId: "target_local",
  generation: 3,
  runId: "run_local",
  workspaceId: "ws_local",
  connected: true,
}

const finished = {
  id: "process_finished",
  execution_id: "execution_local",
  pid: 0,
  command: "fixture process",
  cwd: "/fixture",
  started_at: "2026-10-18T00:00:00Z",
  running: false,
}

describe("typed Activity process inspector cleanup", () => {
  beforeEach(() => {
    vi.mocked(listDomain).mockReset().mockResolvedValue([finished])
    vi.mocked(viewDomain).mockReset().mockResolvedValue(finished)
    vi.mocked(clearFinishedProcess)
      .mockReset()
      .mockResolvedValue({ deleted: true })
  })

  it("keeps the Go inspector scoped and requires destructive confirmation", async () => {
    const user = userEvent.setup()
    render(<ActivityDomainPanel type="processes" binding={binding} />)

    await user.click(
      await screen.findByRole("button", {
        name: "Inspect process process_finished",
      })
    )
    await waitFor(() =>
      expect(viewDomain).toHaveBeenCalledWith(
        binding,
        "processes",
        "process_finished"
      )
    )
    const inspector = screen.getByRole("region", {
      name: "processes Go records",
    })
    expect(inspector.querySelector("[data-activity-domain-list]")).toHaveClass(
      "overflow-hidden"
    )
    expect(
      inspector.querySelector("[data-activity-domain-inspector-scroll]")
    ).toHaveAttribute("data-slot", "scroll-area")

    await user.click(screen.getByRole("button", { name: "Clear finished" }))
    const dialog = screen.getByRole("alertdialog")
    expect(dialog).toHaveTextContent("process_finished")
    expect(clearFinishedProcess).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))
    expect(clearFinishedProcess).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: "Clear finished" }))
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Clear finished process",
      })
    )
    await waitFor(() =>
      expect(clearFinishedProcess).toHaveBeenCalledWith(binding, finished)
    )
  })

  it("never offers destructive cleanup on a running process", async () => {
    vi.mocked(listDomain).mockResolvedValue([{ ...finished, running: true }])
    vi.mocked(viewDomain).mockResolvedValue({ ...finished, running: true })
    render(<ActivityDomainPanel type="processes" binding={binding} />)
    await userEvent.setup().click(
      await screen.findByRole("button", {
        name: "Inspect process process_finished",
      })
    )
    expect(screen.queryByRole("button", { name: "Clear finished" })).toBeNull()
    expect(clearFinishedProcess).not.toHaveBeenCalled()
  })
})
