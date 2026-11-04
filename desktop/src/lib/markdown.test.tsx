import { render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { Response } from "@/components/ui/localmode/response"

import { Markdown, safeMarkdownUrl } from "./markdown"

describe("shared Markdown renderer", () => {
  it("renders GFM headings, emphasis, tables, tasks, nested lists, and strike", () => {
    render(
      <Markdown>
        {[
          "# Heading",
          "",
          "Use **bold**, *italic*, ~~removed~~ and \u0060inline\u0060.",
          "",
          "- [x] finished",
          "- [ ] pending",
          "  - nested",
          "",
          "| Name | Value |",
          "| --- | --- |",
          "| 第一 | **42** |",
        ].join("\n")}
      </Markdown>
    )
    expect(
      screen.getByRole("heading", { name: "Heading", level: 1 })
    ).toBeInTheDocument()
    expect(screen.getByText("bold").tagName).toBe("STRONG")
    expect(screen.getByText("italic").tagName).toBe("EM")
    expect(screen.getByText("removed").tagName).toBe("DEL")
    expect(screen.getByText("inline").tagName).toBe("CODE")
    expect(
      screen.getByRole("checkbox", { name: "Completed task" })
    ).toBeChecked()
    expect(
      screen.getByRole("checkbox", { name: "Incomplete task" })
    ).not.toBeChecked()
    expect(
      screen
        .getAllByRole("checkbox")
        .every((item) => item.hasAttribute("disabled"))
    ).toBe(true)
    const tableRegion = screen.getByRole("region", { name: "Markdown table" })
    expect(tableRegion).toHaveAttribute("data-slot", "scroll-area")
    expect(
      tableRegion.querySelector('[data-slot="scroll-area-viewport"]')
    ).toHaveStyle({ overflowX: "scroll" })
    expect(within(tableRegion).getByRole("table")).toBeInTheDocument()
    expect(
      within(tableRegion).getByRole("cell", { name: "42" })
    ).toBeInTheDocument()
    expect(screen.getByText("nested")).toBeInTheDocument()
  })

  it("preserves fenced code, partial streaming fences and Unicode", () => {
    const { rerender, container } = render(
      <Response streaming>
        {"\u0060\u0060\u0060typescript\nconst city = 'Hà Nội';"}
      </Response>
    )
    expect(container.querySelector("pre code")).toHaveTextContent(
      "const city = 'Hà Nội';"
    )
    expect(container.querySelector("pre")).toHaveAttribute(
      "data-language",
      "typescript"
    )
    expect(screen.getByText("const city = 'Hà Nội';")).toBeInTheDocument()
    expect(
      container.querySelector('[data-slot="response-cursor"]')
    ).toBeInTheDocument()
    expect(
      container.querySelector('[data-slot="response-cursor"]')
    ).toHaveClass("motion-reduce:animate-none")
    rerender(
      <Response>
        {
          "\u0060\u0060\u0060typescript\nconst city = 'Hà Nội';\n\u0060\u0060\u0060\n\nDone."
        }
      </Response>
    )
    expect(container.querySelector("pre code")).toHaveTextContent(
      "const city = 'Hà Nội';"
    )
    expect(screen.getByText("Done.")).toBeInTheDocument()
    expect(container.querySelector('[data-slot="response-cursor"]')).toBeNull()
  })

  it("keeps optional Math/Mermaid renderers and unfinished link text intact", () => {
    const { rerender, container } = render(
      <Response
        renderMath={(source) => <output data-testid="math">{source}</output>}
        renderMermaid={(source) => (
          <output data-testid="diagram">{source}</output>
        )}
      >
        {
          "Before\n\n$$x + y$$\n\n\u0060\u0060\u0060mermaid\ngraph TD\n\u0060\u0060\u0060"
        }
      </Response>
    )
    expect(screen.getByTestId("math")).toHaveTextContent("x + y")
    expect(screen.getByTestId("diagram")).toHaveTextContent("graph TD")
    expect(screen.getByText("Before")).toBeInTheDocument()
    rerender(
      <Response streaming>{"Partial [link](https://example.com"}</Response>
    )
    expect(container.textContent).toContain("Partial")
    expect(
      container.querySelector('[data-slot="response-cursor"]')
    ).toBeInTheDocument()
  })

  it("inherits foreground color from parent message surfaces", () => {
    const { container } = render(
      <div className="dark bg-primary text-primary-foreground">
        <Markdown>{"**Message** [link](https://example.com)"}</Markdown>
      </div>
    )
    const root = container.querySelector(".min-w-0.max-w-full")
    expect(root).toBeInTheDocument()
    expect(root).not.toHaveClass("text-foreground")
    expect(screen.getByRole("link", { name: "link" })).toHaveClass(
      "text-current"
    )
  })

  it("rejects active HTML, script URLs, and automatically loading remote images", () => {
    const { container } = render(
      <Markdown>
        {[
          "<script>window.evil = true</script>",
          "",
          '<img src="https://example.com/tracker" onerror="window.evil=true">',
          "",
          "[bad](javascript:alert%281%29) and [encoded](data:text/html,boom)",
          "",
          "[safe](https://example.com/path?q=1) [email](mailto:test@example.com)",
          "",
          "![diagram](https://example.com/track.png)",
          "",
          "<iframe src='https://example.com'></iframe>",
        ].join("\n")}
      </Markdown>
    )
    expect(container.querySelector("script,iframe,img,svg")).toBeNull()
    expect(container.querySelector("[onerror]")).toBeNull()
    expect(
      container.querySelector('a[href^="javascript:"],a[href^="data:"]')
    ).toBeNull()
    expect(screen.getByText("bad")).not.toHaveAttribute("href")
    expect(screen.getByRole("link", { name: "safe" })).toHaveAttribute(
      "href",
      "https://example.com/path?q=1"
    )
    expect(screen.getByRole("link", { name: "safe" })).toHaveAttribute(
      "rel",
      "noopener noreferrer"
    )
    expect(screen.getByRole("link", { name: "safe" })).toHaveAttribute(
      "referrerpolicy",
      "no-referrer"
    )
    expect(screen.getByRole("link", { name: "email" })).toHaveAttribute(
      "href",
      "mailto:test@example.com"
    )
    expect(screen.getByRole("img", { name: "diagram" })).toHaveTextContent(
      "diagram"
    )
  })

  it.each([
    ["javascript:alert(1)", ""],
    [" jAvAsCrIpT:alert(1) ", ""],
    ["data:text/html,<svg/onload=alert(1)>", ""],
    ["vbscript:msgbox(1)", ""],
    ["file:///etc/passwd", ""],
    ["//evil.example/a", ""],
    ["\\\\evil.example", ""],
    ["https://example.com", "https://example.com"],
    ["http://example.com", "http://example.com"],
    ["mailto:hello@example.com", "mailto:hello@example.com"],
    ["/internal/page", "/internal/page"],
    ["#section", "#section"],
    ["./relative", "./relative"],
  ])("URL transform for %s", (input, expected) => {
    expect(safeMarkdownUrl(input)).toBe(expected)
  })

  it("keeps narrow containers theme-native and hides typewriter animation for reduced motion", () => {
    const matchMedia = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }))
    try {
      const { container } = render(
        <Response typewriter className="surface-canvas">
          {"**Instant** result"}
        </Response>
      )
      expect(screen.getByText("Instant")).toBeInTheDocument()
      expect(container.firstElementChild).toHaveClass("surface-canvas")
      expect(container.querySelector(".min-w-0.max-w-full")).toBeInTheDocument()
    } finally {
      matchMedia.mockRestore()
    }
  })
})
