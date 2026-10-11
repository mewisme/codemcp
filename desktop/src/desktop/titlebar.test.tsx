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
