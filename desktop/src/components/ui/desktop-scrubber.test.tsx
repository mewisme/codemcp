import { useState } from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it } from "vitest"

import { DesktopScrubber } from "./desktop-scrubber"

function Fixture({
  initial = 40,
  min = 0,
  max = 100,
  step = 1,
  disabled = false,
}: {
  initial?: number
  min?: number
  max?: number
  step?: number
  disabled?: boolean
}) {
  const [value, setValue] = useState(initial)
  return (
    <>
      <DesktopScrubber
        id="test-scrub"
        label="Canvas intensity"
        value={value}
        onValueChange={setValue}
        min={min}
        max={max}
        step={step}
        suffix="%"
        disabled={disabled}
      />
      <output data-testid="current-value">{value}</output>
    </>
  )
}

describe("Desktop Scrubber", () => {
  it("is a single keyboard-accessible Radix slider with a read-only numeric display", async () => {
    const user = userEvent.setup()
    render(<Fixture />)
    const slider = screen.getByRole("slider", { name: "Canvas intensity" })
    const scrubber = document.querySelector("[data-slot=desktop-scrubber]")!
    expect(slider).toHaveAttribute("aria-valuemin", "0")
    expect(slider).toHaveAttribute("aria-valuemax", "100")
    expect(slider).toHaveAttribute("aria-valuenow", "40")
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument()
    expect(scrubber).toHaveTextContent("40%")
    slider.focus()
    await user.keyboard("{ArrowRight}")
    expect(slider).toHaveAttribute("aria-valuenow", "41")
    expect(scrubber).toHaveTextContent("41%")
    expect(screen.getByTestId("current-value")).toHaveTextContent("41")
    await user.keyboard("{Home}")
    expect(slider).toHaveAttribute("aria-valuenow", "0")
    await user.keyboard("{End}")
    expect(slider).toHaveAttribute("aria-valuenow", "100")
  })

  it("preserves fractional steps without any editable numeric field", async () => {
    const user = userEvent.setup()
    render(<Fixture initial={0.5} min={-1} max={1} step={0.05} />)
    const slider = screen.getByRole("slider", { name: "Canvas intensity" })
    expect(slider).toHaveAttribute("aria-valuemin", "-1")
    expect(
      document.querySelector("[data-slot=desktop-scrubber]")
    ).toHaveTextContent("0.5%")
    expect(screen.queryByRole("spinbutton")).toBeNull()
    slider.focus()
    await user.keyboard("{ArrowRight}")
    expect(slider).toHaveAttribute("aria-valuenow", "0.55")
    expect(
      document.querySelector("[data-slot=desktop-scrubber]")
    ).toHaveTextContent("0.55%")
  })

  it("disables all interaction and remains readable", () => {
    render(<Fixture disabled />)
    expect(
      screen.getByRole("slider", { name: "Canvas intensity" })
    ).toHaveAttribute("data-disabled")
    expect(
      document.querySelector("[data-slot=desktop-scrubber]")
    ).toHaveTextContent("40%")
    expect(screen.queryByRole("spinbutton")).toBeNull()
  })
})
