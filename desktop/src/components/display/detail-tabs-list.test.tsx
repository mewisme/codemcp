import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { Tabs, TabsTrigger } from "@/components/ui/tabs"

import { DetailTabsList } from "./detail-tabs-list"

describe("DetailTabsList", () => {
  it("uses the same inline underline style for detail and inspect views", () => {
    render(
      <Tabs defaultValue="overview">
        <DetailTabsList aria-label="Inspect views">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="raw">Raw</TabsTrigger>
        </DetailTabsList>
      </Tabs>
    )
    const list = screen.getByRole("tablist", { name: "Inspect views" })
    expect(list).toHaveAttribute("data-variant", "line")
    expect(list).toHaveClass("flex-wrap", "justify-start")
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute(
      "data-state",
      "active"
    )
  })
})
