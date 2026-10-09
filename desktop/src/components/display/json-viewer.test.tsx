import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it } from "vitest"
import { JsonViewer } from "./json-viewer"

describe("JsonViewer", () => {
  it("shows a collapsible tree and switches to raw JSON", async () => {
    render(
      <JsonViewer value={{ request: { args: [1, true] }, status: "ok" }} />
    )
    expect(screen.getByRole("tab", { name: "Tree" })).toHaveAttribute(
      "aria-selected",
      "true"
    )
    expect(
      screen.getByRole("button", { name: "Toggle request" })
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Toggle request" }))
    expect(
      screen.getByRole("button", { name: "Toggle request" })
    ).toHaveAttribute("aria-expanded", "false")
    await userEvent.click(screen.getByRole("tab", { name: "Raw" }))
    expect(screen.getByRole("code")).toHaveTextContent('"status": "ok"')
  })

  it("offers Tree and Raw for approval request JSON as well", async () => {
    render(<JsonViewer value={{ command: "test" }} />)
    expect(screen.getByRole("tab", { name: "Tree" })).toBeInTheDocument()
    await userEvent.click(screen.getByRole("tab", { name: "Raw" }))
    expect(screen.getByRole("code")).toHaveTextContent('"command": "test"')
  })

  it("wraps long keys and values without a fixed height or horizontal scrolling", async () => {
    const { container } = render(
      <JsonViewer
        value={{
          ["key-".repeat(120)]: "x".repeat(500),
          nested: Array.from({ length: 100 }, (_, i) => i),
        }}
      />
    )
    const viewport = container.querySelector(
      '[data-slot="json-scroll-viewport"]'
    )
    expect(viewport).toHaveClass("min-w-0")
    expect(viewport).not.toHaveClass("overflow-auto")
    expect((viewport as HTMLElement).style.maxHeight).toBe("")
    expect(container.querySelector(".min-w-max")).toBeNull()
    const key = screen.getByText((text) => text.startsWith('"key-key-key-'))
    expect(key).toHaveClass("[overflow-wrap:anywhere]")
    const value = screen.getByText((text) => text.startsWith('"xxxxx'))
    expect(value).toHaveClass("[overflow-wrap:anywhere]")
    await userEvent.click(screen.getByRole("tab", { name: "Raw" }))
    const raw = screen.getByRole("code").parentElement
    expect(raw).toHaveClass("whitespace-pre-wrap", "[overflow-wrap:anywhere]")
    expect(viewport).not.toHaveClass("overflow-auto")
  })

  it("keeps native-unbounded views in raw mode by default", () => {
    render(<JsonViewer value={{ ok: true }} nativeUnbounded />)
    expect(screen.getByRole("tab", { name: "Raw" })).toHaveAttribute(
      "aria-selected",
      "true"
    )
    expect(screen.getByRole("code")).toBeInTheDocument()
  })
})
