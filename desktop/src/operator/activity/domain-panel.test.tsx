import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { TooltipProvider } from "@/components/ui/tooltip"
import { DesktopTitlebarSlotContext } from "@/shell/titlebar-slots"

import {
  clearFinishedProcess,
  type DomainBinding,
  inspectCompletionHealth,
  inspectDomainFeed,
  listDomain,
  viewDomain,
} from "./domain-client"
import { ActivityDomainPanel } from "./domain-panel"

vi.mock("./domain-client", async (original) => ({
  ...(await original<typeof import("./domain-client")>()),
  listDomain: vi.fn(),
  viewDomain: vi.fn(),
  clearFinishedProcess: vi.fn(),
  inspectCompletionHealth: vi.fn(),
  inspectDomainFeed: vi.fn(),
}))

const binding: DomainBinding = {
  targetId: "target_a",
  generation: 4,
  runId: "run_a",
  workspaceId: "ws_a",
  connected: true,
}
const execution = {
  id: "exec_one",
  workspace_id: "ws_a",
  tool: "run_command",
  status: "success",
  started_at: "2026-10-17T00:00:00Z",
}
const process = {
  id: "proc_one",
  execution_id: "exec_one",
  pid: 12,
  command: "echo hi",
  cwd: "/repo",
  started_at: "2026-10-17T00:00:00Z",
  running: false,
}

describe("Go execution/process/completion Activity panels", () => {
  beforeEach(() => {
    vi.mocked(listDomain).mockReset().mockResolvedValue([])
    vi.mocked(viewDomain).mockReset()
    vi.mocked(clearFinishedProcess)
      .mockReset()
      .mockResolvedValue({ deleted: true })
    vi.mocked(inspectCompletionHealth).mockReset()
    vi.mocked(inspectDomainFeed).mockReset()
  })

  it.each([
    ["executions", ["Refresh executions", "Inspect Go feed snapshot"]],
    ["processes", ["Refresh processes"]],
    [
      "completions",
      ["Refresh completions", "Inspect Go feed snapshot", "Current / Doctor"],
    ],
  ] as const)(
    "places %s actions in the shell header without creating a card header",
    (type, labels) => {
      const slot = document.createElement("div")
      document.body.appendChild(slot)
      try {
        const view = render(
          <DesktopTitlebarSlotContext.Provider
            value={{
              left: null,
              pageActions: null,
              headerPageActions: slot,
              pageLeading: null,
              right: null,
            }}
          >
            <ActivityDomainPanel
              type={type}
              binding={binding}
              compactWhenEmpty
            />
          </DesktopTitlebarSlotContext.Provider>
        )
        const region = screen.getByRole("region", {
          name: `${type} Go records`,
        })
        expect(region.querySelector("[data-slot=card-header]")).toBeNull()
        expect(region.querySelector("[data-desktop-page-actions]")).toBeNull()
        const actions = slot.querySelector("[data-desktop-page-actions]")
        expect(actions).toHaveAttribute(
          "data-desktop-page-actions-layout",
          "header"
        )
        expect(actions?.querySelectorAll("button")).toHaveLength(labels.length)
        for (const label of labels) {
          const button = within(slot).getByRole("button", { name: label })
          expect(button).toHaveAttribute("title", label)
          expect(button).toHaveAttribute("data-size", "sm")
          expect(button).toHaveTextContent(label)
        }
        view.unmount()
      } finally {
        slot.remove()
      }
    }
  )

  it("runs completion actions in compact titlebar mode and removes them when unmounted", async () => {
    const user = userEvent.setup()
    const slot = document.createElement("div")
    document.body.appendChild(slot)
    vi.mocked(inspectDomainFeed).mockResolvedValue({
      latest_sequence: 9,
      records: [],
    })
    try {
      const view = render(
        <DesktopTitlebarSlotContext.Provider
          value={{
            left: null,
            pageActions: slot,
            pageLeading: null,
            right: null,
          }}
        >
          <TooltipProvider>
            <ActivityDomainPanel
              type="completions"
              binding={binding}
              compactWhenEmpty
            />
          </TooltipProvider>
        </DesktopTitlebarSlotContext.Provider>
      )
      const actions = slot.querySelector("[data-desktop-page-actions]")
      expect(actions).toHaveAttribute(
        "data-desktop-page-actions-layout",
        "titlebar"
      )
      expect(
        slot.querySelectorAll("[data-desktop-page-actions-separator]")
      ).toHaveLength(1)
      for (const label of [
        "Refresh completions",
        "Inspect Go feed snapshot",
        "Current / Doctor",
      ]) {
        const button = within(slot).getByRole("button", { name: label })
        expect(button).toHaveAttribute("data-size", "icon-sm")
        expect(
          button.querySelector("[data-desktop-action-label]")
        ).toBeInTheDocument()
      }
      await waitFor(() => expect(listDomain).toHaveBeenCalled())
      await user.click(
        within(slot).getByRole("button", { name: "Inspect Go feed snapshot" })
      )
      await waitFor(() => expect(inspectDomainFeed).toHaveBeenCalled())
      expect(
        await screen.findByText(/Feed snapshot · sequence 9/)
      ).toBeInTheDocument()
      view.unmount()
      expect(slot).toBeEmptyDOMElement()
    } finally {
      slot.remove()
    }
  })

  it("requires selected workspace/run before dispatching queries", () => {
    render(
      <ActivityDomainPanel
        type="executions"
        binding={{ ...binding, workspaceId: "", runId: "", connected: false }}
      />
    )
    expect(
      screen.getByRole("button", { name: "Refresh executions" })
    ).toBeDisabled()
    expect(
      screen.getByText(/Select a registered workspace/)
    ).toBeInTheDocument()
    expect(listDomain).not.toHaveBeenCalled()
  })

  it.each(["executions", "completions"] as const)(
    "does not reserve empty height above the %s event stream",
    async (type) => {
      render(
        <ActivityDomainPanel type={type} binding={binding} compactWhenEmpty />
      )
      await waitFor(() => expect(listDomain).toHaveBeenCalled())
      const domain = screen.getByRole("region", { name: `${type} Go records` })
      expect(domain).toHaveClass("shrink-0")
      expect(domain).not.toHaveClass("flex-1")
      expect(domain.querySelector("[data-activity-domain-panes]")).toBeNull()
    }
  )

  it("keeps the independent pane layout when retained records become available", async () => {
    vi.mocked(listDomain).mockResolvedValue([execution])
    render(
      <ActivityDomainPanel
        type="executions"
        binding={binding}
        compactWhenEmpty
      />
    )
    await screen.findByRole("button", { name: "Inspect execution exec_one" })
    const domain = screen.getByRole("region", { name: "executions Go records" })
    expect(domain).toHaveClass("flex-1")
    expect(
      domain.querySelector("[data-activity-domain-scroll]")
    ).toHaveAttribute("data-slot", "scroll-area")
  })

  it("shows Go execution details and bounded stdout independently of runtime event stream", async () => {
    const user = userEvent.setup()
    vi.mocked(listDomain).mockResolvedValue([execution])
    vi.mocked(viewDomain).mockResolvedValue({
      execution,
      stdout: "result",
      stderr: "",
      latest_sequence: 5,
    })
    render(<ActivityDomainPanel type="executions" binding={binding} />)
    expect(
      await screen.findByRole("button", { name: "Inspect execution exec_one" })
    ).toBeEnabled()
    const domain = screen.getByRole("region", { name: "executions Go records" })
    expect(domain).toHaveClass("flex-1", "min-h-0")
    expect(domain.querySelector("[data-activity-domain-scroll]")).toHaveClass(
      "flex-1",
      "min-h-0"
    )
    await user.click(
      screen.getByRole("button", { name: "Inspect execution exec_one" })
    )
    await waitFor(() =>
      expect(viewDomain).toHaveBeenCalledWith(binding, "executions", "exec_one")
    )
    expect(domain.querySelector("[data-activity-domain-panes]")).toHaveClass(
      "overflow-hidden",
      "grid-rows-[minmax(0,1fr)]"
    )
    expect(domain.querySelector("[data-activity-domain-list]")).toHaveClass(
      "min-h-0",
      "overflow-hidden"
    )
    expect(
      domain.querySelector("[data-activity-domain-inspector-scroll]")
    ).toHaveAttribute("data-slot", "scroll-area")
    expect(screen.getByText("result")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Close Go inspector" }))
    expect(domain.querySelector("[data-domain-detail]")).toBeNull()
  })

  it("explicitly confirms a finished-process cleanup and reloads Go state", async () => {
    const user = userEvent.setup()
    vi.mocked(listDomain).mockResolvedValue([process])
    vi.mocked(viewDomain).mockResolvedValue(process)
    render(<ActivityDomainPanel type="processes" binding={binding} />)
    await user.click(
      await screen.findByRole("button", { name: "Inspect process proc_one" })
    )
    await screen.findByRole("button", { name: "Clear finished" })
    await user.click(screen.getByRole("button", { name: "Clear finished" }))
    const dialog = screen.getByRole("alertdialog")
    expect(clearFinishedProcess).not.toHaveBeenCalled()
    await user.click(
      within(dialog).getByRole("button", { name: "Clear finished process" })
    )
    await waitFor(() =>
      expect(clearFinishedProcess).toHaveBeenCalledWith(binding, process)
    )
    expect(listDomain).toHaveBeenCalledTimes(2)
  })

  it("keeps feed snapshots distinct from completion doctor/current", async () => {
    const user = userEvent.setup()
    vi.mocked(inspectDomainFeed).mockResolvedValue({
      latest_sequence: 23,
      records: [],
    })
    vi.mocked(inspectCompletionHealth).mockResolvedValue({
      doctor: { status: "healthy" },
      current: null,
    })
    render(<ActivityDomainPanel type="completions" binding={binding} />)
    await user.click(
      screen.getByRole("button", { name: "Inspect Go feed snapshot" })
    )
    expect(
      await screen.findByText(/Feed snapshot · sequence 23/)
    ).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Current / Doctor" }))
    expect(
      await screen.findByText("Completion current and doctor snapshot")
    ).toBeInTheDocument()
  })

  it("does not retain records from a replaced runtime after delayed Go fetch", async () => {
    let finish!: (value: (typeof execution)[]) => void
    vi.mocked(listDomain)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve as typeof finish
          })
      )
      .mockResolvedValueOnce([])
    const view = render(
      <ActivityDomainPanel type="executions" binding={binding} />
    )
    await waitFor(() => expect(listDomain).toHaveBeenCalledTimes(1))
    view.rerender(
      <ActivityDomainPanel
        type="executions"
        binding={{ ...binding, runId: "run_new" }}
      />
    )
    await act(async () => finish([execution]))
    await waitFor(() => expect(listDomain).toHaveBeenCalledTimes(2))
    expect(
      screen.queryByRole("button", { name: "Inspect execution exec_one" })
    ).not.toBeInTheDocument()
  })
})
