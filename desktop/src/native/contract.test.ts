import { beforeEach, describe, expect, it, vi } from "vitest"

import * as native from "../native"
import {
  desktopDevRestartAvailable,
  readDesktopDevRestartStatus,
  startDesktopDevRestart,
} from "./dev-restart"
import { hideDesktop, setLauncherStartup } from "./lifecycle"
import { takeDesktopNavigation } from "./navigation"
import { setDesktopNotificationPreferences } from "./notifications"
import {
  invokeDesktopRuntimeOperation,
  readDesktopOperationCatalog,
} from "./operator"
import { manageRuntimeTarget, readDesktopConnectionState, switchRuntimeTarget } from "./runtime"
import {
  applyDesktopSurfaceSlashPrompt,
  insertDesktopSurfacePromptText,
  readDesktopSurfaceGeometry,
  setDesktopSurfaceBounds,
  setDesktopSurfaceCanvasWallpaper,
  setDesktopSurfaceRouteActive,
} from "./surfaces"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@tauri-apps/api/core", () => ({ invoke }))

describe("Desktop native IPC compatibility facade", () => {
  beforeEach(() => invoke.mockReset().mockResolvedValue(undefined))

  it("re-exports identical adapters without introducing another runtime client", () => {
    expect(native.takeDesktopNavigation).toBe(takeDesktopNavigation)
    expect(native.setLauncherStartup).toBe(setLauncherStartup)
    expect(native.setDesktopNotificationPreferences).toBe(
      setDesktopNotificationPreferences
    )
    expect(native.readDesktopConnectionState).toBe(readDesktopConnectionState)
    expect(native.invokeDesktopRuntimeOperation).toBe(
      invokeDesktopRuntimeOperation
    )
    expect(native.setDesktopSurfaceRouteActive).toBe(
      setDesktopSurfaceRouteActive
    )
  })

  it("preserves launcher, navigation and notification command serialization", async () => {
    const preferences = {
      enabled: true,
      approval: false,
      completion: true,
      background: false,
      suppress_when_focused: true,
    }
    await takeDesktopNavigation()
    await setLauncherStartup(true)
    await hideDesktop()
    await setDesktopNotificationPreferences(preferences)

    expect(invoke.mock.calls).toEqual([
      ["desktop_take_navigation"],
      ["desktop_set_startup", { enabled: true }],
      ["desktop_hide"],
      ["desktop_notification_preferences_set", { preferences }],
    ])
  })

  it("preserves target and run fences for runtime and operator operations", async () => {
    await readDesktopConnectionState()
    await switchRuntimeTarget("target_one")
    await readDesktopOperationCatalog("target_one", 25, 7, "run_abc")
    await invokeDesktopRuntimeOperation(
      "managed-agent.cancel",
      { agent_id: "agent_one" },
      true,
      "target_one",
      7,
      "run_abc"
    )

    expect(invoke.mock.calls).toEqual([
      ["desktop_connection_state"],
      ["desktop_runtime_switch", { target_id: "target_one" }],
      [
        "desktop_operation_catalog",
        {
          expected_target_id: "target_one",
          expected_generation: 7,
          expected_run_id: "run_abc",
          offset: 25,
        },
      ],
      [
        "desktop_runtime_invoke",
        {
          operation: "managed-agent.cancel",
          input: { agent_id: "agent_one" },
          confirmed: true,
          expected_target_id: "target_one",
          expected_generation: 7,
          expected_run_id: "run_abc",
        },
      ],
    ])
  })

  it("requires explicit generation, observed state and confirmation for native offline lifecycle", async () => {
    await manageRuntimeTarget("target_0123456789abcdef", "down", {
      generation: 4,
      state: "stopped",
      confirmed: true,
    })
    expect(invoke).toHaveBeenCalledWith("desktop_runtime_lifecycle", {
      expected_target_id: "target_0123456789abcdef",
      action: "down",
      expected_generation: 4,
      expected_state: "stopped",
      expected_run_id: undefined,
      confirmed: true,
    })
  })

  it("preserves WebSurface bounds, Canvas wallpaper and allowlisted Prompt arguments", async () => {
    await setDesktopSurfaceBounds("surface_one", {
      x: 10,
      y: 20,
      width: 800,
      height: 600,
    })
    await setDesktopSurfaceCanvasWallpaper(
      "surface_one",
      "data:image/png;base64,AA==",
      800,
      600,
      -10,
      20
    )
    await applyDesktopSurfaceSlashPrompt("surface_one", "review", "Run review")

    expect(invoke.mock.calls).toEqual([
      [
        "desktop_surface_set_bounds",
        {
          surface_id: "surface_one",
          x: 10,
          y: 20,
          width: 800,
          height: 600,
        },
      ],
      [
        "desktop_surface_set_canvas_wallpaper",
        {
          surface_id: "surface_one",
          image: "data:image/png;base64,AA==",
          width: 800,
          height: 600,
          offset_x: -10,
          offset_y: 20,
        },
      ],
      [
        "desktop_surface_apply_slash_prompt",
        {
          surface_id: "surface_one",
          name: "review",
          text: "Run review",
        },
      ],
    ])
  })

  it("reads geometry through a separate read-only, active-runtime-bound native command", async () => {
    await readDesktopSurfaceGeometry("surface_one")
    expect(invoke).toHaveBeenCalledWith("desktop_surface_geometry_snapshot", {
      surface_id: "surface_one",
    })
  })

  it("inserts Go-rendered Prompt content through the primary native draft command", async () => {
    await insertDesktopSurfacePromptText("surface_one", "Review\nnext line")
    expect(invoke).toHaveBeenCalledWith("desktop_surface_insert_prompt_text", {
      surface_id: "surface_one",
      text: "Review\nnext line",
    })
  })

  it("uses native launcher-only commands for source rebuild and progress while Go is offline", async () => {
    await desktopDevRestartAvailable("target-dev")
    await startDesktopDevRestart("target-dev")
    await readDesktopDevRestartStatus()
    expect(invoke.mock.calls).toEqual([
      [
        "desktop_runtime_dev_restart_available",
        { expected_target_id: "target-dev" },
      ],
      ["desktop_runtime_dev_restart", { expected_target_id: "target-dev" }],
      ["desktop_runtime_dev_restart_status"],
    ])
  })
})
