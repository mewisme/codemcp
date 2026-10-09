import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { DesktopColorPicker } from "./desktop-color-picker"

describe("Canvas UI Desktop color picker", () => {
  it("opens the perceptual wheel and emits a complete hex value", () => {
    const change = vi.fn()
    render(
      <DesktopColorPicker
        id="test-rain"
        label="Rain color"
        value="#4474ff"
        onValueChange={change}
        defaultValue="#4474ff"
      />
    )

    const toggle = screen.getByRole("button", { name: "Rain color color" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    const picker = screen.getByRole("dialog", { name: "Color picker" })
    expect(picker).toBeInTheDocument()
    expect(
      screen.getByRole("slider", { name: "Hue and saturation" })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("slider", { name: "Brightness" })
    ).toBeInTheDocument()
    const hex = screen.getByRole("textbox", { name: "Hex color" })
    expect(hex).toHaveValue("#4474ff")
    fireEvent.change(hex, { target: { value: "abc" } })
    fireEvent.blur(hex)
    expect(change).toHaveBeenCalledWith("#aabbcc")

    fireEvent.keyDown(picker, { key: "Escape" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
  })

  it("keeps reset and disabled states accessible", () => {
    const change = vi.fn()
    const { rerender } = render(
      <DesktopColorPicker
        id="test-highlight"
        label="Highlight"
        value="#123456"
        onValueChange={change}
        defaultValue="#ffffff"
      />
    )
    fireEvent.click(
      screen.getByRole("button", { name: "Reset Highlight to default" })
    )
    expect(change).toHaveBeenCalledWith("#ffffff")
    rerender(
      <DesktopColorPicker
        id="test-highlight"
        label="Highlight"
        value="#ffffff"
        onValueChange={change}
        defaultValue="#ffffff"
        disabled
      />
    )
    expect(
      screen.queryByRole("button", { name: "Reset Highlight to default" })
    ).not.toBeInTheDocument()
    const toggle = screen.getByRole("button", { name: "Highlight color" })
    expect(toggle).toBeDisabled()
    fireEvent.click(toggle)
    expect(
      screen.queryByRole("dialog", { name: "Color picker" })
    ).not.toBeInTheDocument()
  })
})
