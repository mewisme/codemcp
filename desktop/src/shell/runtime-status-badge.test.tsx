import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import type { StatusBadgeTone } from "@/components/display/status-badge-tone"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import type { DesktopShellPhase } from "@/runtime/runtime-shell"

import { DesktopRuntimeStatusBadge } from "./runtime-status-badge"

const phases: Array<[DesktopShellPhase, StatusBadgeTone]> = [
  ["discovering", "active"],
  ["connecting", "active"],
  ["reconnecting", "active"],
  ["connected", "success"],
  ["degraded", "warn"],
  ["disconnected", "error"],
]

describe("DesktopRuntimeStatusBadge", () => {
  it.each(phases)(
    "renders %s using the shared %s badge and opens Runtime",
    async (phase, tone) => {
      const onClick = vi.fn()
      render(
        <DesktopRuntimeStatusBadge phase={phase} compact onClick={onClick} />
      )

      const label = phase[0].toUpperCase() + phase.slice(1)
      const badge = screen.getByRole("button", {
        name: `Runtime status: ${label}`,
      })
      expect(badge).toHaveAttribute("data-slot", "badge")
      expect(badge).toHaveAttribute("data-status-tone", tone)
      expect(badge).toHaveAttribute("data-variant", "outline")
      expect(badge).toHaveClass("h-5", "cursor-pointer", "gap-1")
      expect(badge.querySelector("button")).toBeNull()
      expect(badge.querySelector("svg")).toBeInTheDocument()

      await userEvent.setup().click(badge)
      expect(onClick).toHaveBeenCalledOnce()
    }
  )

  it.each([true, false])(
    "preserves Radix tooltip, native button and keyboard access in compact=%s",
    async (compact) => {
      const onClick = vi.fn()
      render(
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <DesktopRuntimeStatusBadge
                phase="connected"
                compact={compact}
                onClick={onClick}
              />
            </TooltipTrigger>
            <TooltipContent>View runtime details · Connected</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )

      const badge = screen.getByRole("button", {
        name: "Runtime status: Connected",
      })
      expect(badge).toHaveAttribute("data-status-tone", "success")
      expect(badge).toHaveClass("h-5", compact ? "gap-1" : "gap-1.5")
      await userEvent.setup().hover(badge)
      expect(
        await screen.findByText("View runtime details · Connected")
      ).toBeVisible()

      badge.focus()
      await userEvent.setup().keyboard("{Enter}")
      expect(onClick).toHaveBeenCalledOnce()
    }
  )
})
