import { render, screen } from "@testing-library/react"
import { CircleCheck } from "lucide-react"
import { describe, expect, it } from "vitest"

import {
  StatusBadge,
  type StatusBadgeTone,
} from "@/components/display/status-badge"

describe("StatusBadge", () => {
  it.each([
    ["success", "border-emerald-500/30", "text-emerald-700"],
    ["error", "border-destructive/30", "text-destructive"],
    ["warn", "border-amber-500/30", "text-amber-700"],
    ["info", "border-sky-500/30", "text-sky-700"],
    ["debug", "border-violet-500/30", "text-violet-700"],
    ["active", "border-cyan-500/30", "text-cyan-700"],
    ["neutral", "border-border", "text-muted-foreground"],
  ] as const)(
    "renders %s with the corresponding semantic colors",
    (tone, borderClass, textClass) => {
      render(<StatusBadge tone={tone as StatusBadgeTone}>{tone}</StatusBadge>)
      const badge = screen.getByText(tone)
      expect(badge).toHaveAttribute("data-slot", "badge")
      expect(badge).toHaveAttribute("data-status-tone", tone)
      expect(badge).toHaveClass(borderClass, textClass, "h-5")
    }
  )

  it("preserves custom layout classes, attributes and an inline icon", () => {
    render(
      <StatusBadge tone="success" className="gap-1.5" title="Ready">
        <CircleCheck data-icon="inline-start" />
        Connected
      </StatusBadge>
    )
    const badge = screen.getByText("Connected")
    expect(badge).toHaveAttribute("title", "Ready")
    expect(badge).toHaveClass("gap-1.5")
    expect(badge.querySelector("svg")).toHaveAttribute(
      "data-icon",
      "inline-start"
    )
  })
})
