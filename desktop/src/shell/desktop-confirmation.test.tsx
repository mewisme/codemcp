import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { DesktopConfirmation } from "./desktop-confirmation"

describe("shared Desktop confirmation", () => {
  it("renders the same trusted AlertDialog and dispatches confirm without a native overlay", async () => {
    const user = userEvent.setup()
    const confirm = vi.fn()
    const close = vi.fn()
    render(
      <DesktopConfirmation
        open
        onOpenChange={close}
        title="Quit CodeMCP Desktop?"
        description="The runtime remains running."
        cancelLabel="Stay"
        confirmLabel="Quit"
        destructive
        onConfirm={confirm}
      />
    )
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Quit" }))
    expect(confirm).toHaveBeenCalledOnce()
  })

  it("keeps cancel and disabled states in the same React dialog", async () => {
    const user = userEvent.setup()
    const close = vi.fn()
    const confirm = vi.fn()
    const { rerender } = render(
      <DesktopConfirmation
        open
        onOpenChange={close}
        title="Quit CodeMCP Desktop?"
        description="Go runtime stays running."
        confirmLabel="Quit"
        disabled
        onConfirm={confirm}
      />
    )
    expect(screen.getByRole("button", { name: "Quit" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled()
    expect(confirm).not.toHaveBeenCalled()
    rerender(
      <DesktopConfirmation
        open
        onOpenChange={close}
        title="Quit CodeMCP Desktop?"
        description="Go runtime stays running."
        confirmLabel="Quit"
        onConfirm={confirm}
      />
    )
    expect(screen.getByRole("button", { name: "Quit" })).toBeEnabled()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    expect(close).toHaveBeenCalledWith(false)
  })
})
