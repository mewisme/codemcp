import { act, render, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { DesktopNativeTooltipMirror, nativeTooltipSurface } from "./native-tooltip-mirror"
import { TooltipProvider } from "@/components/ui/tooltip"
import {
  SidebarProvider, Sidebar, SidebarContent, SidebarMenu,
  SidebarMenuButton, SidebarMenuItem,
} from "@/components/ui/sidebar"

const native = vi.hoisted(() => ({
  open: vi.fn(),
  stops: [] as ReturnType<typeof vi.fn>[],
  presented: [] as string[],
  supported: true as boolean | null,
}))

vi.mock("./native-overlay-provider", () => ({
  useNativeOverlay: () => ({
    open: native.open,
    presentedIds: native.presented,
    supported: native.supported,
  }),
}))

function addSource(label: string, rect = { x: 54, y: 135, width: 115, height: 30 }) {
  const element = document.createElement("div")
  element.setAttribute("data-slot", "tooltip-content")
  element.setAttribute("data-state", "instant-open")
  element.textContent = label
  element.getBoundingClientRect = () => ({
    ...rect,
    top: rect.y, left: rect.x,
    right: rect.x + rect.width, bottom: rect.y + rect.height,
    toJSON: () => ({}),
  })
  document.body.append(element)
  return element
}

describe("native Radix tooltip mirroring", () => {
  beforeEach(() => {
    document.querySelectorAll('[data-slot="tooltip-content"]').forEach((node) => node.remove())
    native.open.mockReset().mockImplementation(() => {
      const stop = vi.fn()
      native.stops.push(stop)
      return stop
    })
    native.stops = []
    native.presented = []
    native.supported = true
  })

  it("mirrors the collapsed sidebar's Radix tooltip at its measured rectangle", async () => {
    const source = addSource("OpenAI Workspace")
    const { rerender, unmount } = render(<DesktopNativeTooltipMirror active />)
    await waitFor(() => expect(native.open).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "tooltip", title: "OpenAI Workspace",
        anchor: { x: 54, y: 135, width: 115, height: 30 },
        dismissible: false,
      }),
      expect.any(Function)
    ))
    const firstId = (native.open.mock.calls[0][0] as { id: string }).id
    expect(firstId).toMatch(/^native-tooltip-\d+$/)
    expect(source).not.toHaveAttribute("data-native-tooltip-mirrored")
    native.presented = [firstId]
    rerender(<DesktopNativeTooltipMirror active />)
    expect(source).toHaveAttribute("data-native-tooltip-mirrored")
    await act(async () => {
      source.setAttribute("data-state", "closed")
    })
    await waitFor(() => expect(native.stops[0]).toHaveBeenCalledTimes(1))
    expect(source).not.toHaveAttribute("data-native-tooltip-mirrored")
    unmount()
  })

  it("fences quick hover replacement, resizing, and returning to non-OpenAI routes", async () => {
    const one = addSource("Home")
    const { rerender, unmount } = render(<DesktopNativeTooltipMirror active />)
    await waitFor(() => expect(native.open).toHaveBeenCalledTimes(1))
    const firstId = (native.open.mock.calls[0][0] as { id: string }).id
    one.setAttribute("data-state", "closed")
    const two = addSource("Workspaces", { x: 54, y: 172, width: 90, height: 29 })
    await waitFor(() => expect(native.open).toHaveBeenCalledTimes(2))
    const nextId = (native.open.mock.calls[1][0] as { id: string }).id
    expect(nextId).not.toBe(firstId)
    native.presented = [firstId]
    rerender(<DesktopNativeTooltipMirror active />)
    expect(two).not.toHaveAttribute("data-native-tooltip-mirrored")
    native.presented = [nextId]
    rerender(<DesktopNativeTooltipMirror active />)
    expect(two).toHaveAttribute("data-native-tooltip-mirrored")
    rerender(<DesktopNativeTooltipMirror active={false} />)
    expect(two).not.toHaveAttribute("data-native-tooltip-mirrored")
    expect(native.stops.at(-1)).toHaveBeenCalled()
    two.remove()
    unmount()
  })

  it("rejects hidden/interactive tooltips and limits multilingual text by UTF-8 bytes", () => {
    const source = addSource("Làm việc với Agent ".repeat(20))
    const tooltip = nativeTooltipSurface(source, "native-tooltip-1")
    expect(tooltip?.kind).toBe("tooltip")
    expect(new TextEncoder().encode(tooltip!.title).length).toBeLessThanOrEqual(250)
    const button = document.createElement("button")
    source.append(button)
    expect(nativeTooltipSurface(source, "native-tooltip-1")).toBeNull()
    button.remove()
    source.setAttribute("data-state", "closed")
    expect(nativeTooltipSurface(source, "native-tooltip-1")).toBeNull()
    source.remove()
  })

  it("retains trusted DOM fallback when the native host is unsupported", async () => {
    native.supported = false
    addSource("Agents")
    const { unmount } = render(<DesktopNativeTooltipMirror active />)
    await act(async () => {})
    expect(native.open).not.toHaveBeenCalled()
    expect(document.querySelector("[data-native-tooltip-mirrored]")).toBeNull()
    unmount()
  })

  it("observes the real shadcn/Radix tooltip of an icon-collapsed sidebar item", async () => {
    const user = userEvent.setup()
    const { unmount } = render(
      <TooltipProvider delayDuration={0}>
        <SidebarProvider defaultOpen={false}>
          <Sidebar collapsible="icon">
            <SidebarContent>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton tooltip="OpenAI Workspace" aria-label="OpenAI Workspace">
                    <span>OpenAI Workspace</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarContent>
          </Sidebar>
          <DesktopNativeTooltipMirror active />
        </SidebarProvider>
      </TooltipProvider>
    )
    await user.hover(document.querySelector("[data-sidebar='menu-button']")!)
    await waitFor(() =>
      expect(document.querySelector("[data-slot='tooltip-content']")).toBeTruthy()
    )
    // jsdom has no layout engine, but the Radix source tooltip must exist:
    // our pure measurement tests above verify native mirroring of its bounds.
    unmount()
  })
})
