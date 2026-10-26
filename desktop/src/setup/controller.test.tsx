import { act, renderHook, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { SettingResult } from "@/lib/api-types"
import type {
  RuntimeTargetsSnapshot,
  RuntimeTargetView,
} from "@/native/runtime"
import type { DesktopRuntimeBinding } from "@/runtime/runtime-client"

import type { DesktopSetupClient } from "./client"
import { useDesktopSetupController } from "./controller"
import { defaultOnboardingState } from "./model"
import type { LauncherOnboardingState, SetupInventory } from "./types"

const targetId = "target_session_a"
const secondTargetId = "target_session_b"
const setting: SettingResult = {
  Spec: {
    Key: "transports.http.mcp.port",
    Label: "MCP HTTP port",
    Section: "runtime",
    Description: "Runtime port",
    Kind: "int",
    Editable: true,
    Sensitive: false,
    Writable: true,
    Secret: false,
    Clearable: true,
  },
  Value: "40125",
  RuntimeReloaded: false,
}
const session = (runId = "run_a", id = targetId): DesktopRuntimeBinding => ({
  targetId: id,
  generation: runId === "run_a" ? 1 : 2,
  runId,
})
const target = (id: string): RuntimeTargetView => ({
  target_id: id,
  kind: "native_windows",
  name: id,
  platform: "windows",
  arch: "amd64",
  protocol_version: 1,
  config_root_id: id,
  binary_installed: true,
  configured: true,
  running: true,
  managed: true,
  ownership_conflict: false,
  state: "ready",
  recovery: "none",
  degraded: false,
  lifecycle_operations: [],
  readiness: [],
  diagnostics: [],
  selected: id === targetId,
  active: id === targetId,
})
const inventory = (id: string): SetupInventory => ({
  target_id: id,
  target_kind: "native_windows",
  platform: "windows",
  arch: "amd64",
  config_root_id: id,
  settings: [structuredClone(setting)],
  steps: [
    {
      id: "core.runtime",
      title: "Runtime",
      importance: "required",
      state: "ready",
      configured: true,
      ready: true,
      existing: true,
      prerequisites: [],
      actions: ["verify"],
      retryable: false,
      idempotent: true,
      requires_user_interaction: false,
      components: [],
      diagnostics: [],
    },
  ],
})

function fixture() {
  let onboarding: LauncherOnboardingState = {
    ...defaultOnboardingState(),
    completed: true,
    completion_version: 1,
    last_step: "finish",
    selected_target_id: targetId,
  }
  const settings = vi
    .fn<DesktopSetupClient["settings"]>()
    .mockResolvedValue([setting])
  const setSetting = vi
    .fn<DesktopSetupClient["setSetting"]>()
    .mockResolvedValue(setting)
  const activateTarget = vi.fn<DesktopSetupClient["activateTarget"]>()
  const client: DesktopSetupClient = {
    targets: async () =>
      ({
        targets: [target(targetId), target(secondTargetId)],
        issues: [],
        selected: { kind: "native_windows", target_id: targetId },
        active_target_id: targetId,
        connection: {
          phase: "connected",
          target_id: targetId,
          run_id: "run_a",
          control_connected: true,
          stream_connected: true,
          reconnect_attempt: 0,
          runtime_replacements: 0,
        },
        switch_generation: 1,
      }) satisfies RuntimeTargetsSnapshot,
    inspect: async (id) => inventory(id),
    execute: async () => {
      throw Error("unexpected execute")
    },
    verify: async () => {
      throw Error("unexpected verify")
    },
    readOnboarding: async () => structuredClone(onboarding),
    saveOnboarding: async (next) => {
      onboarding = next
      return structuredClone(onboarding)
    },
    activateTarget,
    settings,
    setSetting,
  }
  return { client, settings, setSetting, activateTarget }
}

describe("Desktop Setup session lifecycle", () => {
  it("keeps review target changes local until explicitly applied", async () => {
    const f = fixture()
    const save = vi.spyOn(f.client, "saveOnboarding")
    const { result, unmount } = renderHook(() =>
      useDesktopSetupController(f.client, true)
    )
    await waitFor(() =>
      expect(result.current.inventory?.target_id).toBe(targetId)
    )
    await act(async () => {
      await result.current.navigateTo("welcome")
      await result.current.selectTarget(secondTargetId)
    })
    expect(result.current.onboarding).toMatchObject({
      completed: true,
      completion_version: 1,
      selected_target_id: secondTargetId,
    })
    expect(result.current.inventory?.target_id).toBe(secondTargetId)
    expect(save).not.toHaveBeenCalled()
    expect(f.activateTarget).not.toHaveBeenCalled()
    unmount()
  })

  it("ignores a stale inventory response after the selected target changes", async () => {
    const f = fixture()
    let resolveOld!: (value: SetupInventory) => void
    const old = new Promise<SetupInventory>((resolve) => {
      resolveOld = resolve
    })
    f.client.inspect = vi.fn((id) =>
      id === targetId ? old : Promise.resolve(inventory(id))
    )
    const { result, unmount } = renderHook(() =>
      useDesktopSetupController(f.client, true)
    )
    await waitFor(() =>
      expect(result.current.onboarding.selected_target_id).toBe(targetId)
    )
    await act(async () => {
      await result.current.selectTarget(secondTargetId)
    })
    expect(result.current.inventory?.target_id).toBe(secondTargetId)
    await act(async () => resolveOld(inventory(targetId)))
    expect(result.current.inventory?.target_id).toBe(secondTargetId)
    unmount()
  })

  it("rejects a protected write result from a replaced session without retrying", async () => {
    const f = fixture()
    let finishWrite!: (value: SettingResult) => void
    const pendingWrite = new Promise<SettingResult>((resolve) => {
      finishWrite = resolve
    })
    f.setSetting.mockImplementationOnce(() => pendingWrite)
    const { result, rerender, unmount } = renderHook(
      ({ runtimeSession }) =>
        useDesktopSetupController(f.client, false, { session: runtimeSession }),
      { initialProps: { runtimeSession: session() } }
    )
    await waitFor(() => expect(result.current.configCatalogReady).toBe(true))
    let obsolete!: Promise<boolean>
    act(() => {
      obsolete = result.current.saveSetting(setting, "50125")
    })
    await waitFor(() => expect(f.setSetting).toHaveBeenCalledTimes(1))
    rerender({ runtimeSession: session("run_b") })
    await waitFor(() => expect(result.current.configCatalogReady).toBe(true))
    await act(async () => {
      finishWrite(setting)
      expect(await obsolete).toBe(false)
    })
    expect(f.setSetting).toHaveBeenCalledTimes(1)
    expect(result.current.settingsError).toBe("")
    unmount()
  })

  it("settles a rejected catalog once and reloads only on explicit retry", async () => {
    const f = fixture()
    f.settings.mockRejectedValueOnce(Error("offline"))
    const { result, unmount } = renderHook(() =>
      useDesktopSetupController(f.client, false, { session: session() })
    )
    await waitFor(() => expect(result.current.settingsError).toBe("offline"))
    expect(f.settings).toHaveBeenCalledTimes(1)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(f.settings).toHaveBeenCalledTimes(1)
    await act(async () => {
      await result.current.loadSettings(undefined, true)
    })
    await waitFor(() => expect(result.current.configCatalogReady).toBe(true))
    expect(f.settings).toHaveBeenCalledTimes(2)
    unmount()
  })

  it("ignores an earlier request that resolves after the runtime run changes", async () => {
    const f = fixture()
    let completeOld!: (value: SettingResult[]) => void
    const old = new Promise<SettingResult[]>((resolve) => {
      completeOld = resolve
    })
    f.settings
      .mockImplementationOnce(() => old)
      .mockResolvedValue([{ ...setting, Value: "50999" }])
    const { result, rerender, unmount } = renderHook(
      ({ runtimeSession }) =>
        useDesktopSetupController(f.client, false, { session: runtimeSession }),
      { initialProps: { runtimeSession: session() } }
    )
    await waitFor(() => expect(f.settings).toHaveBeenCalledTimes(1))
    rerender({ runtimeSession: session("run_b") })
    await waitFor(() => expect(f.settings).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.settings[0]?.Value).toBe("50999"))
    await act(async () => completeOld([{ ...setting, Value: "OLD" }]))
    expect(result.current.settings[0]?.Value).toBe("50999")
    expect(result.current.settingsError).toBe("")
    unmount()
  })

  it("does not activate a target behind the Desktop shell or mutate the saved target before activation", async () => {
    const f = fixture()
    const selectActiveTarget = vi.fn().mockResolvedValue(false)
    const { result, unmount } = renderHook(() =>
      useDesktopSetupController(f.client, false, {
        session: session(),
        selectActiveTarget,
      })
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.selectTarget(secondTargetId)
    })
    expect(selectActiveTarget).toHaveBeenCalledWith(secondTargetId)
    expect(f.activateTarget).not.toHaveBeenCalled()
    expect(result.current.onboarding.selected_target_id).toBe(targetId)
    unmount()
  })

  it("clears staged pending config when a first-run target changes", async () => {
    const f = fixture()
    const { result, unmount } = renderHook(() =>
      useDesktopSetupController(f.client, true)
    )
    await waitFor(() =>
      expect(result.current.inventory?.target_id).toBe(targetId)
    )
    await act(async () => {
      await result.current.loadSettings(targetId, true)
    })
    await act(async () => {
      await result.current.saveSetting(setting, "50125")
    })
    expect(result.current.pendingSettings["transports.http.mcp.port"]?.value).toBe("50125")
    await act(async () => {
      await result.current.selectTarget(secondTargetId)
    })
    expect(result.current.pendingSettings).toEqual({})
    expect(f.setSetting).not.toHaveBeenCalled()
    unmount()
  })

  it("never retries a failed protected mutation without another user action", async () => {
    const f = fixture()
    f.setSetting.mockRejectedValueOnce(Error("native session replaced"))
    const { result, unmount } = renderHook(() =>
      useDesktopSetupController(f.client, false, { session: session() })
    )
    await waitFor(() => expect(result.current.configCatalogReady).toBe(true))
    await act(async () => {
      expect(await result.current.saveSetting(setting, "50125")).toBe(false)
    })
    expect(f.setSetting).toHaveBeenCalledTimes(1)
    expect(result.current.settingsError).toBe("native session replaced")
    unmount()
  })
})
