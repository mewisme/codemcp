import { useState } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it } from "vitest"

import { DesktopColorPicker } from "./desktop-color-picker"
import { DesktopSwitcher } from "./desktop-switcher"

function Controls({ disabled = false }: { disabled?: boolean }) {
  const [enabled, setEnabled] = useState(false)
  const [color, setColor] = useState("#33cc88")
  return (
    <>
      <DesktopSwitcher
        id="test-switcher"
        label="Animate effect"
        checked={enabled}
        onCheckedChange={setEnabled}
        disabled={disabled}
      />
      <DesktopColorPicker
        id="test-picker"
        label="Particle color"
        value={color}
        defaultValue="#33cc88"
        onValueChange={setColor}
        disabled={disabled}
      />
      <output data-testid="enabled">{String(enabled)}</output>
      <output data-testid="color">{color}</output>
    </>
  )
}

describe("Desktop track controls", () => {
  it("shares the scrubber style without sacrificing switch keyboard/label semantics", async () => {
    const user = userEvent.setup()
    render(<Controls />)
    const control = screen.getByRole("switch", { name: "Animate effect" })
    const track = document.querySelector("[data-slot=desktop-switcher]")
    expect(track).toHaveAttribute("data-slot", "desktop-switcher")
    expect(track).toHaveTextContent("Off")
    await user.click(screen.getByText("Animate effect"))
    expect(control).toBeChecked()
    expect(track).toHaveTextContent("On")
    control.focus()
    await user.keyboard(" ")
    expect(control).not.toBeChecked()
    expect(screen.getByTestId("enabled")).toHaveTextContent("false")
  })

  it("keeps a native color picker and a non-editable hex readout", () => {
    render(<Controls />)
    const input = screen.getByLabelText("Particle color")
    expect(input).toHaveAttribute("type", "color")
    expect(input).toHaveValue("#33cc88")
    expect(
      document.querySelector("[data-slot=desktop-color-picker]")
    ).toHaveTextContent("#33cc88")
    fireEvent.change(input, { target: { value: "#ff5500" } })
    expect(screen.getByTestId("color")).toHaveTextContent("#ff5500")
    expect(input).toHaveValue("#ff5500")
    fireEvent.click(
      screen.getByRole("button", { name: "Reset Particle color to default" })
    )
    expect(screen.getByTestId("color")).toHaveTextContent("#33cc88")
    expect(screen.queryByRole("spinbutton")).toBeNull()
  })

  it("preserves non-hex upstream defaults such as auto and empty colors", async () => {
    const user = userEvent.setup()
    function AutomaticPicker() {
      const [color, setColor] = useState("auto")
      return (
        <DesktopColorPicker
          id="auto-color"
          label="Seam color"
          value={color}
          defaultValue="auto"
          onValueChange={setColor}
        />
      )
    }
    render(<AutomaticPicker />)
    expect(screen.getByText("auto")).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("Seam color"), {
      target: { value: "#775533" },
    })
    expect(screen.getByText("#775533")).toBeInTheDocument()
    await user.click(
      screen.getByRole("button", { name: "Reset Seam color to default" })
    )
    expect(screen.getByText("auto")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Reset Seam color to default" })
    ).toBeNull()
  })

  it("supports unavailable/disabled settings consistently", async () => {
    const user = userEvent.setup()
    render(<Controls disabled />)
    const toggle = screen.getByRole("switch", { name: "Animate effect" })
    const picker = screen.getByLabelText("Particle color")
    expect(toggle).toBeDisabled()
    expect(picker).toBeDisabled()
    await user.click(screen.getByText("Animate effect"))
    expect(toggle).not.toBeChecked()
    expect(screen.getByTestId("color")).toHaveTextContent("#33cc88")
  })
})
