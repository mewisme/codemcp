import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { ManagedAgentTabStrip } from "./managed-agent-tab-strip"
import type { ChildTab } from "./openai-projection"

const first: ChildTab = {
  agent: {
    id: "agent_first",
    workspace_id: "workspace",
    backend: "chatgpt-web",
    depth: 1,
    state: "working",
    turn: 1,
    revision: 1,
    title: "Working agent",
  },
  surfaceId: "surface_first",
  live: true,
}
const second: ChildTab = {
  ...first,
  agent: {
    ...first.agent,
    id: "agent_second",
    title: "Second agent",
    state: "completed",
  },
  surfaceId: "surface_second",
}

describe("ManagedAgentTabStrip", () => {
  it("keeps the selected agent visible and exposes overflow after icon compression", () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => ({
        width: 320,
        height: 32,
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        bottom: 32,
        right: 320,
        toJSON: () => ({}),
      }))
    try {
      const agents = Array.from({ length: 20 }, (_, index) => ({
        ...first,
        agent: {
          ...first.agent,
          id: `agent_${index}`,
          title: `Agent ${index}`,
        },
      }))
      render(
        <ManagedAgentTabStrip
          children={agents}
          current={agents[18]}
          unreadIds={[]}
          onSelect={vi.fn()}
          onContextSelect={vi.fn()}
          onClose={vi.fn()}
        />
      )
      expect(screen.getAllByRole("tab")).toHaveLength(10)
      expect(screen.getByRole("tab", { name: "Agent 18" })).toBeInTheDocument()
      expect(
        screen.getByRole("button", { name: "Show 10 more agent tabs" })
      ).toBeInTheDocument()
      expect(
        screen.getByRole("tablist").closest('[data-slot="scroll-area"]')
      ).toBeNull()
    } finally {
      rect.mockRestore()
    }
  })

  it("shows a top unread accent without changing the icon or title layout", () => {
    const onSelect = vi.fn()
    const view = render(
      <ManagedAgentTabStrip
        children={[first, second]}
        current={first}
        unreadIds={[second.agent.id]}
        onSelect={onSelect}
        onContextSelect={onSelect}
        onClose={vi.fn()}
      />
    )
    const firstTab = screen.getByRole("tab", { name: /Working agent/ })
    const secondTab = screen.getByRole("tab", { name: /Second agent/ })
    expect(firstTab).toHaveAttribute("data-slot", "tabs-trigger")
    expect(firstTab).toHaveAttribute("data-state", "active")
    expect(secondTab).toHaveAttribute("data-state", "inactive")
    expect(firstTab.querySelector('svg[data-icon="inline-start"]')).toHaveClass(
      "text-cyan-700"
    )
    expect(
      secondTab.querySelector('svg[data-icon="inline-start"]')
    ).toHaveClass("text-emerald-700")
    expect(firstTab.querySelector("span.truncate")).not.toHaveClass(
      "text-cyan-700"
    )
    expect(secondTab.querySelector("span.truncate")).not.toHaveClass(
      "text-emerald-700"
    )
    expect(secondTab).toHaveAttribute("data-unread", "true")
    expect(secondTab).toHaveClass(
      "before:top-0",
      "before:h-0.5",
      "before:bg-primary"
    )
    expect(
      secondTab.querySelector('[data-slot="managed-agent-icon"]')
    ).toHaveClass("size-5")
    expect(
      secondTab.querySelector('[data-slot="managed-agent-icon"]')
    ).not.toHaveClass("bg-emerald-500/10")
    expect(firstTab).not.toHaveClass("before:bg-primary")
    expect(
      firstTab.querySelector('[data-slot="managed-agent-unread"]')
    ).toBeNull()
    expect(
      secondTab.querySelector('[data-slot="managed-agent-unread"]')
    ).toBeNull()

    view.rerender(
      <ManagedAgentTabStrip
        children={[
          { ...first, agent: { ...first.agent, state: "failed" } },
          second,
        ]}
        current={second}
        unreadIds={[]}
        onSelect={onSelect}
        onContextSelect={onSelect}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByRole("tab", { name: /Working agent/ })).toBe(firstTab)
    expect(firstTab).toHaveAttribute("data-state", "inactive")
    expect(secondTab).toHaveAttribute("data-state", "active")
    expect(firstTab.querySelector('svg[data-icon="inline-start"]')).toHaveClass(
      "text-destructive"
    )
    expect(firstTab.querySelector("span.truncate")).not.toHaveClass(
      "text-destructive"
    )
    expect(secondTab).not.toHaveClass("before:bg-primary")
    expect(secondTab).not.toHaveAttribute("data-unread")
    expect(
      secondTab.querySelector('[data-slot="managed-agent-unread"]')
    ).toBeNull()
    fireEvent.click(firstTab)
    expect(onSelect).toHaveBeenCalledWith(first.agent.id)
  })

  it("shows the full title and current status in a tooltip even when compact", async () => {
    const user = userEvent.setup()
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => ({
        width: 28,
        height: 32,
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        bottom: 32,
        right: 28,
        toJSON: () => ({}),
      }))
    const partial = {
      ...first,
      agent: {
        ...first.agent,
        state: "partial",
        title: "Partial agent results",
      },
    }
    try {
      const view = render(
        <ManagedAgentTabStrip
          children={[partial]}
          current={partial}
          unreadIds={[]}
          onSelect={vi.fn()}
          onContextSelect={vi.fn()}
          onClose={vi.fn()}
        />
      )
      const tab = screen.getByRole("tab", { name: "Partial agent results" })
      expect(tab.querySelector('svg[data-icon="inline-start"]')).toHaveClass(
        "text-amber-700"
      )
      expect(tab.querySelector("span.truncate")).toHaveClass("sr-only")
      expect(tab.querySelector("span.truncate")).not.toHaveClass(
        "text-amber-700"
      )
      expect(tab).not.toHaveAttribute("title")
      await user.hover(tab)
      const tooltip = await screen.findByRole("tooltip")
      expect(tab).toHaveAttribute("data-state", "active")
      expect(tooltip).toHaveTextContent("Partial agent results")
      expect(tooltip).toHaveTextContent("Status: partial")
      await user.unhover(tab)
      view.unmount()
    } finally {
      rect.mockRestore()
    }
  })

  it("keeps the unread top accent inside the compact tab width", () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => ({
        width: 56,
        height: 32,
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        bottom: 32,
        right: 56,
        toJSON: () => ({}),
      }))
    try {
      render(
        <ManagedAgentTabStrip
          children={[first, second]}
          current={first}
          unreadIds={[second.agent.id]}
          onSelect={vi.fn()}
          onContextSelect={vi.fn()}
          onClose={vi.fn()}
        />
      )
      const unreadTab = screen.getByRole("tab", { name: /Second agent/ })
      expect(unreadTab).toHaveClass("px-1")
      expect(unreadTab.querySelector("span.truncate")).toHaveClass("sr-only")
      expect(unreadTab).toHaveClass(
        "before:inset-x-1",
        "before:top-0",
        "before:h-0.5",
        "before:bg-primary"
      )
      expect(
        unreadTab.querySelector('[data-slot="managed-agent-icon"]')
      ).toHaveClass("size-5")
      expect(
        unreadTab.querySelector('[data-slot="managed-agent-icon"]')
      ).not.toHaveClass("bg-emerald-500/10")
      expect(
        unreadTab.querySelector('[data-slot="managed-agent-unread"]')
      ).toBeNull()
    } finally {
      rect.mockRestore()
    }
  })

  it("marks the overflow control when a hidden agent has unread updates", () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => ({
        width: 180,
        height: 32,
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        bottom: 32,
        right: 180,
        toJSON: () => ({}),
      }))
    try {
      const agents = Array.from({ length: 10 }, (_, index) => ({
        ...first,
        agent: {
          ...first.agent,
          id: `agent_${index}`,
          title: `Agent ${index}`,
        },
      }))
      render(
        <ManagedAgentTabStrip
          children={agents}
          current={agents[9]}
          unreadIds={[agents[0].agent.id]}
          onSelect={vi.fn()}
          onContextSelect={vi.fn()}
          onClose={vi.fn()}
        />
      )
      const overflow = screen.getByRole("button", {
        name: "Show 5 more agent tabs (new updates)",
      })
      expect(overflow).toHaveAttribute("data-unread", "true")
      expect(overflow).toHaveClass("before:bg-primary", "before:h-0.5")
    } finally {
      rect.mockRestore()
    }
  })
})
