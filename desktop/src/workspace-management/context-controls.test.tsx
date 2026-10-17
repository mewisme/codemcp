import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { WorkspaceContextControls } from "./context-controls"

describe("Go project context preview options and diagnostics", () => {
  it("forwards bounded query/path and inclusion flags without silently enabling rejected options", async () => {
    const user = userEvent.setup()
    const onRead = vi.fn()
    render(
      <WorkspaceContextControls
        value={null}
        loading={false}
        progress={null}
        onRead={onRead}
        onCancel={vi.fn()}
      />
    )
    await user.type(
      screen.getByRole("textbox", { name: "Project context subdirectory" }),
      "src"
    )
    await user.type(
      screen.getByRole("textbox", { name: "Project context memory query" }),
      "security"
    )
    await user.click(screen.getByRole("checkbox", { name: "Include Git" }))
    const max = screen.getByRole("spinbutton", {
      name: "Maximum context instruction bytes",
    })
    await user.clear(max)
    await user.type(max, "2000000")
    expect(screen.getByRole("button", { name: "Build context" })).toBeDisabled()
    await user.clear(max)
    await user.type(max, "32768")
    await user.click(screen.getByRole("button", { name: "Build context" }))
    expect(onRead).toHaveBeenCalledWith(
      expect.objectContaining({
        Path: "src",
        MemoryQuery: "security",
        MaxInstructionBytes: 32768,
        IncludeGit: false,
        IncludeMemory: true,
        IncludeSkills: true,
      })
    )
  })

  it("shows bounded summary and true Go truncation/diagnostic warnings without claiming completeness", () => {
    render(
      <WorkspaceContextControls
        loading={false}
        progress={null}
        onRead={vi.fn()}
        onCancel={vi.fn()}
        value={{
          summary: {
            instruction_bytes: 2048,
            memory_bytes: 700,
            rules: 4,
            skills: 2,
            memory_files: [{ path: "memory.md", truncated: true }],
          },
          instruction_context: {
            instruction_truncated: true,
            instruction_budget: [{ title: "Always-on rules", included: false }],
            integration_diagnostics: [
              { id: "CodeGraph", state: "stale", message: "Index needs sync" },
            ],
          },
        }}
      />
    )
    expect(screen.getByText(/Instructions: 2048 bytes/)).toBeInTheDocument()
    expect(
      screen.getByText(/Memory file truncated: memory.md/)
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Instruction preview was truncated/)
    ).toBeInTheDocument()
    expect(screen.getByText(/CodeGraph: Index needs sync/)).toBeInTheDocument()
    expect(screen.getByText(/Always-on rules: excluded/)).toBeInTheDocument()
  })

  it("exposes indeterminate transfer progress and explicit cancellation", async () => {
    const onCancel = vi.fn()
    render(
      <WorkspaceContextControls
        value={null}
        loading
        progress={25}
        onRead={vi.fn()}
        onCancel={onCancel}
      />
    )
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "25"
    )
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Cancel transfer" }))
    expect(onCancel).toHaveBeenCalledOnce()
    expect(screen.getByRole("button", { name: "Build context" })).toBeDisabled()
  })
})
