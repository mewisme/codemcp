import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { semanticStatusTone } from "@/components/display/semantic-status"
import { SemanticStatusBadge } from "@/components/display/semantic-status-badge"

describe("semantic status presentation", () => {
  it("maps status vocabulary to one shared tone authority", () => {
    expect(semanticStatusTone("failed")).toBe("danger")
    expect(semanticStatusTone("ok")).toBe("success")
    expect(semanticStatusTone("available")).toBe("success")
    expect(semanticStatusTone("running")).toBe("active")
    expect(semanticStatusTone("connecting")).toBe("active")
    expect(semanticStatusTone("warning")).toBe("warning")
    expect(semanticStatusTone("partial")).toBe("warning")
    expect(semanticStatusTone("degraded")).toBe("warning")
    expect(semanticStatusTone("unconfigured")).toBe("warning")
    expect(semanticStatusTone("discovering")).toBe("active")
    expect(semanticStatusTone("offline")).toBe("danger")
    expect(semanticStatusTone("INFO")).toBe("info")
    expect(semanticStatusTone("debug")).toBe("debug")
    expect(semanticStatusTone("unknown")).toBe("neutral")
  })

  it("renders success and warning tones without introducing surface-specific variants", () => {
    const { rerender } = render(<SemanticStatusBadge status="success" />)
    expect(screen.getByText("success")).toHaveClass("bg-emerald-500/10")
    expect(screen.getByText("success")).toHaveAttribute(
      "data-status-tone",
      "success"
    )

    rerender(<SemanticStatusBadge status="warning" />)
    expect(screen.getByText("warning")).toHaveClass("bg-amber-500/10")

    rerender(<SemanticStatusBadge status="partial" />)
    expect(screen.getByText("partial")).toHaveAttribute(
      "data-status-tone",
      "warn"
    )

    rerender(<SemanticStatusBadge status="failed" />)
    expect(screen.getByText("failed")).toHaveClass("text-destructive")

    rerender(<SemanticStatusBadge status="debug" />)
    expect(screen.getByText("debug")).toHaveClass("bg-violet-500/10")
  })
})
