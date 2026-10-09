import { beforeEach, describe, expect, it, vi } from "vitest"
import { invoke, isTauri } from "@tauri-apps/api/core"
import { notifyDesktopApproval } from "./desktop-approval-notification"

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
    expect(invoke).not.toHaveBeenCalled()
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
