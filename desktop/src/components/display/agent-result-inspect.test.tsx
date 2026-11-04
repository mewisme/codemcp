import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { AgentResultInspect } from "./agent-result-inspect"

describe("shared AgentResultInspect", () => {
  it("renders only explicitly typed Markdown as safe GFM", () => {
    const { container } = render(
      <AgentResultInspect
        details={{
          result_format: "markdown",
          state: "completed",
          result: [
            "# Final report",
            "",
            "**bold** and ~~removed~~",
            "",
            "- [x] done",
            "",
            "| File | Status |",
            "| --- | --- |",
            "| src/app.ts | **pass** |",
            "",
            "![external graphic](https://attacker.invalid/track)",
            "",
            "[bad](javascript:alert%281%29)",
            "",
            "<script>alert(1)</script>",
          ].join("\n"),
        }}
        loading={false}
        error=""
      />
    )
    expect(
      screen.getByRole("heading", { name: "Final report" })
    ).toBeInTheDocument()
    expect(screen.getByText("bold").tagName).toBe("STRONG")
    expect(screen.getByText("removed").tagName).toBe("DEL")
    expect(
      screen.getByRole("checkbox", { name: "Completed task" })
    ).toBeDisabled()
    const table = screen.getByRole("region", { name: "Markdown table" })
    expect(
      within(table).getByRole("cell", { name: "pass" })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("img", { name: "external graphic" })
    ).toBeInTheDocument()
    expect(
      container.querySelector(
        "script, img, iframe, svg, a[href^='javascript:']"
      )
    ).toBeNull()
    expect(screen.getByText("bad")).not.toHaveAttribute("href")
  })

  it.each([undefined, "plaintext", "unknown", "", 1])(
    "shows legacy or unverified format %s literally without Markdown parsing",
    (format) => {
      const { unmount } = render(
        <AgentResultInspect
          details={{
            ...(format === undefined ? {} : { result_format: format }),
            result:
              "# Literal heading\n**Literal asterisks**\n[link](javascript:alert(1))",
          }}
          loading={false}
          error=""
        />
      )
      expect(
        screen.queryByRole("heading", { name: "Literal heading" })
      ).toBeNull()
      expect(screen.queryByRole("link")).toBeNull()
      expect(screen.getByLabelText("Agent result")).toHaveTextContent(
        "# Literal heading"
      )
      expect(screen.getByLabelText("Agent result")).toHaveTextContent(
        "**Literal asterisks**"
      )
      expect(
        screen.getByLabelText("Agent result").querySelector("p")
      ).toHaveClass("whitespace-pre-wrap", "wrap-anywhere")
      unmount()
    }
  )

  it("shows terminal failure and no-result feedback without inventing a result", () => {
    const { rerender } = render(
      <AgentResultInspect
        details={{ state: "failed", error: "Execution timed out" }}
        loading={false}
        error=""
      />
    )
    expect(screen.getByText("No agent result available.")).toBeInTheDocument()
    expect(screen.getByText("Execution timed out")).toHaveClass(
      "text-destructive"
    )
    rerender(
      <AgentResultInspect
        details={{
          state: "partial",
          error: "Interrupted",
          result: "Partial output",
        }}
        loading={false}
        error=""
      />
    )
    expect(screen.getByLabelText("Agent result")).toHaveTextContent(
      "Partial output"
    )
    expect(screen.getByText("Interrupted")).toBeInTheDocument()
  })

  it("presents loading and retryable read errors without showing stale data", () => {
    const retry = vi.fn()
    const details = { result: "# Stale", result_format: "markdown" }
    const { rerender } = render(
      <AgentResultInspect details={details} loading error="" onRetry={retry} />
    )
    expect(screen.getByLabelText("Loading agent result")).toBeInTheDocument()
    expect(screen.queryByText("Stale")).toBeNull()
    rerender(
      <AgentResultInspect
        details={details}
        loading={false}
        error="Could not read result from runtime"
        onRetry={retry}
      />
    )
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not read result from runtime"
    )
    expect(screen.queryByRole("heading", { name: "Stale" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Retry result" }))
    expect(retry).toHaveBeenCalledTimes(1)
    rerender(
      <AgentResultInspect
        details={details}
        loading={false}
        error=""
        onRetry={retry}
      />
    )
    expect(screen.getByRole("heading", { name: "Stale" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Refresh result" }))
    expect(retry).toHaveBeenCalledTimes(2)
  })

  it("keeps long Unicode results scrollable and narrow in Standard/Canvas surfaces", () => {
    const longResult = ("Hà Nội 🏙️ " + "界".repeat(260) + "\n").repeat(40)
    const { container, rerender } = render(
      <div data-surface="standard" className="w-64 text-foreground">
        <AgentResultInspect
          details={{ result: longResult }}
          loading={false}
          error=""
        />
      </div>
    )
    const region = screen.getByLabelText("Agent result inspect")
    expect(region).toHaveClass("min-h-0", "min-w-0")
    expect(region.querySelector('[data-slot="scroll-area"]')).not.toBeNull()
    expect(
      region.querySelector('[data-slot="scroll-area-viewport"]')
    ).not.toBeNull()
    expect(screen.getByLabelText("Agent result")).toHaveTextContent("Hà Nội")
    expect(container.querySelector(".wrap-anywhere")).toBeInTheDocument()
    rerender(
      <div data-surface="canvas" className="dark w-64 text-primary-foreground">
        <AgentResultInspect
          className="overflow-visible p-4"
          scrollable={false}
          details={{
            result_format: "markdown",
            result: "| Wide | Value |\n| --- | --- |\n| a | b |",
          }}
          loading={false}
          error=""
        />
      </div>
    )
    expect(screen.getByLabelText("Agent result inspect")).toHaveClass(
      "overflow-visible",
      "p-4"
    )
    const tableRegion = screen.getByRole("region", { name: "Markdown table" })
    expect(
      screen
        .getByLabelText("Agent result inspect")
        .querySelectorAll('[data-slot="scroll-area"]')
    ).toHaveLength(1)
    expect(tableRegion).toHaveAttribute("data-slot", "scroll-area")
    expect(
      tableRegion.querySelector('[data-slot="scroll-area-viewport"]')
    ).toHaveStyle({ overflowX: "scroll" })
    expect(screen.getByRole("table")).toBeInTheDocument()
    rerender(
      <AgentResultInspect
        details={{
          result_format: "markdown",
          result: "```sh\n" + "x".repeat(300) + "\n```",
        }}
        loading={false}
        error=""
      />
    )
    const codeBlock = screen.getByLabelText("Agent result").querySelector("pre")
    expect(codeBlock?.closest('[data-slot="scroll-area"]')).toHaveAttribute(
      "data-slot",
      "scroll-area"
    )
    expect(
      codeBlock
        ?.closest('[data-slot="scroll-area"]')
        ?.querySelector('[data-slot="scroll-area-viewport"]')
    ).toHaveStyle({ overflowX: "scroll" })
  })
})
