import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { DesktopTitlebar } from "./titlebar"

const windowMock = vi.hoisted(() => ({
  native: false,
  platform: "windows",
  maximized: false,
  focused: true,
  close: vi.fn(async () => {}),
  minimize: vi.fn(async () => {}),
  toggleMaximize: vi.fn(async () => {}),
  startDragging: vi.fn(async () => {}),
  startResizeDragging: vi.fn(async (direction: string) => {
    void direction
  }),
  isMaximized: vi.fn(async () => false),
  isFocused: vi.fn(async () => true),
  onResized: vi.fn(async (handler: () => void) => {
    void handler
    return () => {}
  }),
  onFocusChanged: vi.fn(
    async (handler: (event: { payload: boolean }) => void) => {
      void handler
      return () => {}
    }
  ),
}))

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => windowMock.native,
  invoke: async () => windowMock.platform,
}))
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => windowMock,
}))

describe("DesktopTitlebar", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    windowMock.native = false
    windowMock.platform = "windows"
    windowMock.maximized = false
    windowMock.focused = true
    windowMock.isMaximized.mockImplementation(async () => windowMock.maximized)
    windowMock.isFocused.mockImplementation(async () => windowMock.focused)
    windowMock.toggleMaximize.mockImplementation(async () => {
      windowMock.maximized = !windowMock.maximized
    })
  })

  it("shows Windows-style controls without native window methods in a browser", async () => {
    const user = userEvent.setup()
    render(<DesktopTitlebar />)

    expect(screen.getByRole("group", { name: "Window controls" })).toBeVisible()
    expect(document.querySelector("[data-titlebar-platform]")).toHaveAttribute(
      "data-titlebar-platform",
      "windows"
    )
    expect(document.querySelector("[data-desktop-titlebar]")).toHaveClass("h-9")
    expect(
      document.querySelector("[data-desktop-window-controls-separator]")
    ).toHaveAttribute("data-window-controls-side", "right")
    expect(
      document.querySelector("[data-desktop-window-controls-separator]")
    ).toHaveClass("right-[138px]", "pointer-events-none")
    expect(screen.getByRole("button", { name: "Close window" })).toBeDisabled()
    expect(
      screen.getByRole("button", { name: "Minimize window" })
    ).toBeDisabled()
    expect(
      screen.getByRole("button", { name: "Maximize window" })
    ).toBeDisabled()
    await user.pointer({
      keys: "[MouseLeft]",
      target: screen.getByLabelText("Drag CodeMCP window"),
    })
    expect(windowMock.startDragging).not.toHaveBeenCalled()
    expect(document.querySelector("[data-desktop-resize-handles]")).toBeNull()
  })

  it("renders macOS traffic lights only on a macOS host", async () => {
    windowMock.native = true
    windowMock.platform = "macos"
    render(<DesktopTitlebar />)
    await waitFor(() =>
      expect(
        document.querySelector("[data-titlebar-platform]")
      ).toHaveAttribute("data-titlebar-platform", "macos")
    )
    expect(screen.getByRole("button", { name: "Close window" })).toHaveClass(
      "rounded-full"
    )
    expect(screen.getByRole("button", { name: "Minimize window" })).toHaveClass(
      "rounded-full"
    )
    expect(
      document.querySelector("[data-desktop-window-controls-separator]")
    ).toHaveAttribute("data-window-controls-side", "left")
    expect(
      document.querySelector("[data-desktop-window-controls-separator]")
    ).toHaveClass("left-[76px]", "pointer-events-none")
  })

  it.each(["header", "titlebar"] as const)(
    "preserves the 36px titlebar in %s layout without changing window controls",
    (headerLayout) => {
      const { container } = render(
        <DesktopTitlebar headerLayout={headerLayout} onOpenCommand={() => {}} />
      )
      const titlebar = container.querySelector("[data-desktop-titlebar]")
      expect(titlebar).toHaveClass("h-9")
      expect(titlebar).not.toHaveClass("h-11")
      expect(container.querySelectorAll("[data-window-action]")).toHaveLength(3)
      expect(
        container.querySelectorAll("[data-desktop-window-controls-separator]")
      ).toHaveLength(1)
      expect(
        container.querySelector("[data-desktop-titlebar-drag-region]")
      ).toBeInTheDocument()
    }
  )

  it.each(["header", "titlebar"] as const)(
    "renders the same page title in the titlebar for %s mode",
    (headerLayout) => {
      render(
        <DesktopTitlebar
          headerLayout={headerLayout}
          pageLabel="OpenAI Workspace"
          onOpenCommand={() => {}}
        />
      )
      const titlebar = document.querySelector("[data-desktop-titlebar]")
      expect(titlebar).toHaveAttribute("data-header-layout", headerLayout)
      expect(titlebar).toHaveClass("h-9")
      expect(
        titlebar?.querySelector("[data-desktop-titlebar-page-label]")
      ).toHaveTextContent("OpenAI Workspace")
      expect(
        titlebar?.querySelector("[data-desktop-current-page]")
      ).toHaveTextContent("Current page: OpenAI Workspace")
      expect(screen.getByRole("button", { name: "Jump to" })).toHaveTextContent(
        /CodeMCP Desktop\s*\/\s*OpenAI Workspace/
      )
    }
  )

  it("preserves the page title on small header-mode windows without overlapping controls", async () => {
    let width = 440
    const bounds = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute("data-desktop-titlebar"))
          return { left: 0, right: width, width } as DOMRect
        if (
          this.getAttribute("aria-hidden") === "true" &&
          this.tagName === "SPAN"
        )
          return { left: 0, right: 335, width: 335 } as DOMRect
        return { left: 0, right: 0, width: 0 } as DOMRect
      })
    try {
      render(
        <DesktopTitlebar
          headerLayout="header"
          pageLabel="OpenAI Workspace"
          onOpenCommand={() => {}}
        />
      )
      const command = screen.getByRole("button", { name: "Jump to" })
      await waitFor(() =>
        expect(command).toHaveAttribute("data-compact", "true")
      )
      expect(command).toHaveTextContent("OpenAI Workspace")
      expect(command.querySelector("span")).toHaveClass("hidden")
      expect(command.parentElement).toHaveStyle({ maxWidth: "136px" })
      width = 1100
      fireEvent(window, new Event("resize"))
      await waitFor(() =>
        expect(command).toHaveAttribute("data-compact", "false")
      )
      expect(command).toHaveTextContent(
        /CodeMCP Desktop\s*\/\s*OpenAI Workspace/
      )
    } finally {
      bounds.mockRestore()
    }
  })

  it("opens command navigation from the combined title without dragging", async () => {
    windowMock.native = true
    const onOpenCommand = vi.fn()
    render(<DesktopTitlebar onOpenCommand={onOpenCommand} />)
    const button = screen.getByRole("button", { name: "Jump to" })
    expect(button).toHaveTextContent("CodeMCP Desktop")
    expect(button).toHaveTextContent("Ctrl K")
    expect(screen.getByLabelText("Drag CodeMCP window")).not.toContainElement(
      button
    )
    await userEvent.setup().click(button)
    expect(onOpenCommand).toHaveBeenCalledOnce()
    expect(windowMock.startDragging).not.toHaveBeenCalled()
    fireEvent.mouseDown(screen.getByLabelText("Drag CodeMCP window"), {
      button: 0,
    })
    expect(windowMock.startDragging).toHaveBeenCalledOnce()
  })

  it("keeps the command centered and preserves the page title when side controls need room", async () => {
    const onOpenCommand = vi.fn()
    let width = 1000
    let rightStart = 650
    let leftWidth = 36
    const rect = (left: number, size: number) =>
      ({ left, right: left + size, width: size }) as DOMRect
    const bounds = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute("data-desktop-titlebar")) return rect(0, width)
        if (this.hasAttribute("data-titlebar-left-group"))
          return rect(12, leftWidth)
        if (this.hasAttribute("data-titlebar-right-group"))
          return rect(rightStart, 200)
        if (
          this.getAttribute("aria-hidden") === "true" &&
          this.tagName === "SPAN"
        )
          return rect(0, 335)
        return rect(0, 0)
      })
    try {
      const { container } = render(
        <DesktopTitlebar
          headerLayout="titlebar"
          pageLabel="OpenAI Workspace"
          onOpenCommand={onOpenCommand}
        />
      )
      const button = screen.getByRole("button", { name: "Jump to" })
      expect(button.parentElement).toHaveClass("left-1/2", "-translate-x-1/2")
      await waitFor(() =>
        expect(button).toHaveAttribute("data-compact", "true")
      )
      expect(button).toHaveTextContent("OpenAI Workspace")
      expect(button.querySelector("span")).toHaveClass("hidden")
      expect(button).not.toHaveTextContent("Ctrl K")

      width = 1500
      rightStart = 1250
      fireEvent(window, new Event("resize"))
      await waitFor(() =>
        expect(button).toHaveAttribute("data-compact", "false")
      )
      expect(button).toHaveTextContent(
        /CodeMCP Desktop\s*\/\s*OpenAI Workspace/
      )
      expect(button).toHaveTextContent("Ctrl K")
      leftWidth = 660
      fireEvent(window, new Event("resize"))
      await waitFor(() =>
        expect(button).toHaveAttribute("data-compact", "true")
      )
      expect(button).toHaveTextContent("OpenAI Workspace")
      leftWidth = 36
      fireEvent(window, new Event("resize"))
      await waitFor(() =>
        expect(button).toHaveAttribute("data-compact", "false")
      )
      expect(container.querySelector("[data-titlebar-command]")).toBe(button)
      await userEvent.setup().click(button)
      expect(onOpenCommand).toHaveBeenCalledOnce()
      expect(windowMock.startDragging).not.toHaveBeenCalled()
    } finally {
      bounds.mockRestore()
    }
  })

  it("operates the native window and preserves resize and drag affordances", async () => {
    windowMock.native = true
    const user = userEvent.setup()
    const { container } = render(<DesktopTitlebar />)

    await user.click(screen.getByRole("button", { name: "Minimize window" }))
    await user.click(screen.getByRole("button", { name: "Maximize window" }))
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Restore window" })
      ).toBeVisible()
    )
    expect(windowMock.minimize).toHaveBeenCalledOnce()
    expect(windowMock.toggleMaximize).toHaveBeenCalledOnce()
    expect(container.querySelector("[data-desktop-resize-handles]")).toBeNull()

    await user.click(screen.getByRole("button", { name: "Restore window" }))
    await waitFor(() =>
      expect(
        container.querySelector("[data-resize-direction='NorthWest']")
      ).toBeTruthy()
    )
    fireEvent.mouseDown(screen.getByLabelText("Drag CodeMCP window"), {
      button: 0,
      detail: 1,
    })
    expect(windowMock.startDragging).toHaveBeenCalledOnce()
    fireEvent.mouseDown(
      container.querySelector("[data-resize-direction='East']")!,
      {
        button: 0,
      }
    )
    expect(windowMock.startResizeDragging).toHaveBeenCalledWith("East")

    fireEvent.mouseDown(screen.getByLabelText("Drag CodeMCP window"), {
      button: 0,
      detail: 2,
    })
    await waitFor(() =>
      expect(windowMock.toggleMaximize).toHaveBeenCalledTimes(3)
    )
    await user.click(screen.getByRole("button", { name: "Close window" }))
    expect(windowMock.close).toHaveBeenCalledOnce()
  })

  it("dims controls when the native window loses focus", async () => {
    windowMock.native = true
    let focusChanged: ((event: { payload: boolean }) => void) | undefined
    windowMock.onFocusChanged.mockImplementation(async (handler) => {
      focusChanged = handler
      return () => {}
    })
    const { container } = render(<DesktopTitlebar />)

    await waitFor(() => expect(focusChanged).toBeDefined())
    await act(async () => focusChanged?.({ payload: false }))
    expect(container.querySelector("[data-desktop-titlebar]")).toHaveAttribute(
      "data-window-focused",
      "false"
    )
  })
})
