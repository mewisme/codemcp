import { invoke, isTauri } from "@tauri-apps/api/core"
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  focusDesktopForApproval,
  notifyDesktopApproval,
} from "./desktop-approval-notification"

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  isTauri: vi.fn(),
}))

describe("native approval notifications", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("does not call native IPC in the browser", async () => {
    vi.mocked(isTauri).mockReturnValue(false)
    expect(await notifyDesktopApproval("shell", "ws_one")).toBe(false)
    expect(await focusDesktopForApproval("shell", "ws_one")).toBe(false)
    expect(invoke).not.toHaveBeenCalled()
  })

  it("shows, restores and focuses the Desktop when an approval arrives", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invoke).mockResolvedValue(undefined)

    expect(await focusDesktopForApproval("shell", "ws_one")).toBe(true)
    expect(invoke).toHaveBeenCalledExactlyOnceWith("desktop_show")
  })

  it("falls back to an OS notification if native activation fails", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invoke)
      .mockRejectedValueOnce(new Error("activation unavailable"))
      .mockResolvedValueOnce(undefined)

    expect(await focusDesktopForApproval("shell", "ws_one")).toBe(true)
    expect(invoke).toHaveBeenNthCalledWith(1, "desktop_show")
    expect(invoke).toHaveBeenNthCalledWith(2, "desktop_notify_approval", {
      tool: "shell",
      workspace: "ws_one",
    })
  })

  it("sends a local notification in Tauri without approval arguments", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invoke).mockResolvedValue(undefined)
    expect(await notifyDesktopApproval("shell", "ws_one")).toBe(true)
    expect(invoke).toHaveBeenCalledWith("desktop_notify_approval", {
      tool: "shell",
      workspace: "ws_one",
    })
  })

  it("does not interrupt the in-app toast when native notification fails", async () => {
    vi.mocked(isTauri).mockReturnValue(true)
    vi.mocked(invoke).mockRejectedValue(new Error("notifications disabled"))
    expect(await notifyDesktopApproval("shell", "ws_one")).toBe(false)
  })
})
