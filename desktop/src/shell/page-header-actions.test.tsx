import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Plus, TerminalSquare } from "lucide-react"
import { describe, expect, it } from "vitest"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { TooltipProvider } from "@/components/ui/tooltip"

import {
  DesktopPageActionButton,
  DesktopPageActionTooltip,
  DesktopPageHeaderActions,
} from "./page-header-actions"
import { DesktopTitlebarSlotContext } from "./titlebar-slots"

describe("Desktop page action button presentation", () => {
  it("preserves labeled sizes and outline variant in the separate page header", () => {
    render(
      <DesktopPageHeaderActions>
        <DesktopPageActionButton
          size="sm"
          variant="outline"
          aria-label="Create workspace"
        >
          <Plus />
          <span>Create workspace</span>
        </DesktopPageActionButton>
      </DesktopPageHeaderActions>
    )

    const button = screen.getByRole("button", { name: "Create workspace" })
    expect(button).toHaveAttribute("data-size", "sm")
    expect(button).toHaveAttribute("data-variant", "outline")
    expect(button.closest("[data-desktop-page-actions]")).toHaveAttribute(
      "data-desktop-page-actions-layout",
      "header"
    )
  })

  it("uses a real icon-sm variant with ghost styling for neutral titlebar actions", async () => {
    const slot = document.createElement("div")
    document.body.appendChild(slot)
    try {
      const user = userEvent.setup()
      render(
        <DesktopTitlebarSlotContext.Provider
          value={{ left: null, pageActions: slot, right: null }}
        >
          <TooltipProvider>
            <DesktopPageHeaderActions>
              <DropdownMenu>
                <DesktopPageActionTooltip label="Choose prompt workspace">
                  <DropdownMenuTrigger asChild>
                    <DesktopPageActionButton
                      size="sm"
                      variant="outline"
                      aria-label="Choose prompt workspace"
                    >
                      <TerminalSquare />
                      <span data-desktop-action-label>Prompts</span>
                    </DesktopPageActionButton>
                  </DropdownMenuTrigger>
                </DesktopPageActionTooltip>
                <DropdownMenuContent>
                  <DropdownMenuItem>Global prompts</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <DesktopPageActionTooltip label="Register workspace">
                <DesktopPageActionButton
                  size="sm"
                  aria-label="Register workspace"
                >
                  <Plus />
                  <span data-desktop-action-label>Register</span>
                </DesktopPageActionButton>
              </DesktopPageActionTooltip>
            </DesktopPageHeaderActions>
          </TooltipProvider>
        </DesktopTitlebarSlotContext.Provider>
      )

      const prompt = screen.getByRole("button", {
        name: "Choose prompt workspace",
      })
      expect(prompt).toHaveAttribute("data-size", "icon-sm")
      expect(prompt).toHaveAttribute("data-variant", "ghost")
      expect(prompt).toHaveClass("size-7")
      expect(prompt.closest("[data-desktop-page-actions]")).toHaveAttribute(
        "data-desktop-page-actions-layout",
        "titlebar"
      )
      const register = screen.getByRole("button", {
        name: "Register workspace",
      })
      expect(register).toHaveAttribute("data-size", "icon-sm")
      expect(register).toHaveAttribute("data-variant", "default")
      expect(register).toHaveClass("size-7")

      await user.click(prompt)
      expect(
        await screen.findByRole("menuitem", { name: "Global prompts" })
      ).toBeVisible()
    } finally {
      slot.remove()
    }
  })
})
