import { beforeEach, describe, expect, it, vi } from "vitest"

import { setDesktopSurfaceRouteActive } from "./surfaces"

const invoke = vi.hoisted(() =>
  vi.fn(async (_command: string, _args?: unknown): Promise<void> => {
    void _command
    void _args
  })
)
vi.mock("@tauri-apps/api/core", () => ({ invoke }))

describe("native WebView route presentation gate", () => {
  beforeEach(() => invoke.mockReset().mockResolvedValue(undefined))

  it("serializes rapid OpenAI-to-Connections transitions so the last route wins", async () => {
    let release!: () => void
    invoke.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    const openAI = setDesktopSurfaceRouteActive(true)
    const connections = setDesktopSurfaceRouteActive(false)
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1))
    expect(invoke).toHaveBeenCalledWith("desktop_surface_set_route_active", {
      active: true,
    })
    release()
    await Promise.all([openAI, connections])
    expect(
      invoke.mock.calls.map(([command, params]) => ({ command, params }))
    ).toEqual([
      { command: "desktop_surface_set_route_active", params: { active: true } },
      {
        command: "desktop_surface_set_route_active",
        params: { active: false },
      },
    ])
  })

  it("still applies a later route change after a failed native command", async () => {
    invoke.mockRejectedValueOnce(
      new Error("native window transiently unavailable")
    )
    await expect(setDesktopSurfaceRouteActive(true)).rejects.toThrow()
    await expect(setDesktopSurfaceRouteActive(false)).resolves.toBeUndefined()
    expect(invoke).toHaveBeenLastCalledWith(
      "desktop_surface_set_route_active",
      { active: false }
    )
  })
})
