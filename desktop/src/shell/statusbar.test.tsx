import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { DesktopRuntimeStatusBarItem, DesktopStatusBar } from "./statusbar"

describe("DesktopStatusBar", () => {
  it("renders full-width, fixed-height chrome with independent left and right slots", () => {
    render(<DesktopStatusBar label="Desktop setup" />)

    const statusBar = screen.getByRole("contentinfo", {
      name: "Desktop status bar",
    })
    expect(statusBar).toHaveAttribute("data-desktop-statusbar")
    expect(statusBar).toHaveClass(
      "h-7",
      "w-full",
      "shrink-0",
      "border-border/70",
      "bg-background/95",
      "text-foreground/80"
    )
    expect(statusBar).not.toHaveAttribute("style")
    expect(statusBar).toHaveTextContent("Desktop setup")
    expect(
      statusBar.querySelector("[data-desktop-statusbar-left]")
    ).toBeTruthy()
    expect(
      statusBar.querySelector("[data-desktop-statusbar-right]")
    ).toBeTruthy()
  })

  it("matches the titlebar background without Canvas surface effects", () => {
    render(<DesktopStatusBar label="Setup" />)

    const statusBar = screen.getByRole("contentinfo", {
      name: "Desktop status bar",
    })
    expect(statusBar).toHaveClass("bg-background/95", "border-border/70")
    expect(statusBar).not.toHaveAttribute("data-canvas-mode")
    expect(statusBar).not.toHaveAttribute("style")
  })

  it.each([
    ["connected", "success"],
    ["disconnected", "error"],
    ["degraded", "warn"],
    ["discovering", "active"],
    ["connecting", "active"],
    ["reconnecting", "active"],
  ] as const)(
    "shows source-bound %s runtime state without implying readiness",
    (phase, tone) => {
      render(
        <DesktopRuntimeStatusBarItem phase={phase} targetName="Windows Host" />
      )

      const item = screen.getByRole("group", {
        name: new RegExp(
          `Runtime ${phase[0].toUpperCase() + phase.slice(1)}.*Windows Host`
        ),
      })
      expect(item).toHaveAttribute("data-runtime-phase", phase)
      expect(item).toHaveTextContent("Windows Host")
      expect(item.querySelector("span[class*=text-]")).toHaveClass(
        tone === "success"
          ? "text-emerald-700"
          : tone === "error"
            ? "text-destructive"
            : tone === "warn"
              ? "text-amber-700"
              : "text-cyan-700"
      )
    }
  )
})
