import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"
import {
  manageRuntimeTarget,
  readRuntimeTargets,
  type RuntimeTargetView,
} from "@/native/runtime"

import { useRuntimeActions } from "./runtime-actions"

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() },
}))
vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
vi.mock("@/native/runtime", () => ({
  manageRuntimeTarget: vi.fn(),
  readRuntimeTargets: vi.fn(),
  retryRuntimeTarget: vi.fn(),
  startRuntimeTarget: vi.fn(),
}))
vi.mock("@/native/dev-restart", () => ({
  desktopDevRestartAvailable: vi.fn(async () => false),
  devRestartActive: () => false,
  startDesktopDevRestart: vi.fn(),
}))
vi.mock("../lifecycle/developer-mode", () => ({
  useDesktopDeveloperMode: () => ({
    profile: { enabled: false, mode: "auto", verified: false },
    loaded: true,
  }),
}))
vi.mock("./use-dev-restart-status", () => ({
  useDesktopDevRestartStatus: () => ({
    status: { phase: "idle" },
    refresh: vi.fn(),
  }),
}))
vi.mock("../shell/use-status-toast", () => ({ useStatusToast: vi.fn() }))

const invoke = vi.mocked(invokeDesktopRuntimeOperation)
const manage = vi.mocked(manageRuntimeTarget)
const targets = vi.mocked(readRuntimeTargets)

const target: RuntimeTargetView = {
  target_id: "target_a",
  kind: "native_windows",
  name: "Windows",
  platform: "windows",
  arch: "amd64",
  runtime_version: "1.0.0",
  protocol_version: 1,
  config_root_id: "root",
  binary_installed: true,
  configured: true,
  running: true,
  managed: true,
  ownership_conflict: false,
  state: "ready",
  recovery: "none",
  degraded: false,
  lifecycle_operations: ["runtime.restart", "runtime.down", "runtime.up"],
  readiness: [],
  diagnostics: [],
  selected: true,
  active: true,
}

type Props = {
  target: RuntimeTargetView
  generation: number
  runId: string
}

function mount(initial: Props) {
  const onRefresh = vi.fn()
  const view = renderHook(
    (props: Props) =>
      useRuntimeActions({
        target: props.target,
        phase: "connected",
        generation: props.generation,
        runId: props.runId,
        onRefresh,
      }),
    { initialProps: initial }
  )
  return { ...view, onRefresh }
}

beforeEach(() => {
  invoke.mockReset()
  manage.mockReset()
  targets.mockReset()
  targets.mockResolvedValue({
    targets: [target],
    issues: [],
    active_target_id: "target_a",
    selected: { kind: "native_windows", target_id: "target_a" },
    connection: {} as never,
    switch_generation: 7,
  })
})

describe("runtime update actions", () => {
  it("uses the bound native lifecycle for stop and restart even while connected", async () => {
    manage.mockResolvedValue(target)
    const { result } = mount({ target, generation: 7, runId: "run_1" })
    for (const action of ["down", "restart"] as const) {
      act(() => result.current.setAction(action))
      await act(() => result.current.confirmAction())
    }
    expect(manage).toHaveBeenCalledTimes(2)
    expect(manage.mock.calls[0]).toEqual([
      "target_a",
      "down",
      { generation: 7, state: "ready", runId: "run_1", confirmed: true },
    ])
    expect(invoke).not.toHaveBeenCalled()
  })

  it("shows a package-manager handoff as an external command and never as an installed update", async () => {
    invoke.mockResolvedValue({
      current: "1.0.0",
      target: "",
      changed: false,
      downgrade: false,
      external: { command: "brew upgrade cm", reason: "installed by Homebrew" },
    })
    const { result } = mount({ target, generation: 7, runId: "run_1" })
    act(() => result.current.setAction("update"))
    await act(() => result.current.confirmAction())
    expect(invoke).toHaveBeenCalledWith(
      "update.apply",
      {},
      true,
      "target_a",
      7,
      "run_1"
    )
    expect(result.current.updateOutcome).toEqual({
      kind: "external",
      command: "brew upgrade cm",
      reason: "installed by Homebrew",
    })
    expect(result.current.updateVerified).toBe(false)
  })

  it("reports no-op updates without claiming a new version", async () => {
    invoke.mockResolvedValue({
      current: "1.0.0",
      target: "1.0.0",
      changed: false,
      downgrade: false,
      notice: "Already up to date",
    })
    const { result } = mount({ target, generation: 7, runId: "run_1" })
    act(() => result.current.setAction("update"))
    await act(() => result.current.confirmAction())
    expect(result.current.updateOutcome).toMatchObject({
      kind: "unchanged",
      notice: "Already up to date",
    })
    expect(result.current.updateVerified).toBe(false)
  })

  it("treats an acknowledged install as unverified until a new run reports the new version", async () => {
    invoke.mockResolvedValue({
      current: "1.0.0",
      target: "1.1.0",
      changed: true,
      downgrade: false,
    })
    const { result, rerender } = mount({
      target,
      generation: 7,
      runId: "run_1",
    })
    act(() => result.current.setAction("update"))
    await act(() => result.current.confirmAction())
    expect(result.current.updateOutcome?.kind).toBe("installed")
    expect(result.current.updateVerified).toBe(false)
    // Same run, even with the new version string: still not verified.
    rerender({
      target: { ...target, runtime_version: "1.1.0" },
      generation: 7,
      runId: "run_1",
    })
    expect(result.current.updateVerified).toBe(false)
    rerender({
      target: { ...target, runtime_version: "1.1.0" },
      generation: 8,
      runId: "run_2",
    })
    expect(result.current.updateVerified).toBe(true)
    // A different target never inherits the outcome.
    rerender({
      target: { ...target, target_id: "target_b", runtime_version: "1.1.0" },
      generation: 8,
      runId: "run_2",
    })
    expect(result.current.updateOutcome).toBeNull()
  })

  it("records a lost connection during apply as unverified instead of success or failure", async () => {
    invoke.mockRejectedValue(new Error("Desktop runtime session changed"))
    const { result } = mount({ target, generation: 7, runId: "run_1" })
    act(() => result.current.setAction("update"))
    await act(() => result.current.confirmAction())
    expect(result.current.updateOutcome).toMatchObject({ kind: "unverified" })
    expect(result.current.updateVerified).toBe(false)
  })

  it("discards a late update check from a previous run", async () => {
    let resolve!: (value: unknown) => void
    invoke.mockReturnValue(new Promise((done) => (resolve = done)) as never)
    const { result, rerender } = mount({ target, generation: 7, runId: "run_1" })
    let pending!: Promise<void>
    act(() => {
      pending = result.current.checkUpdate()
    })
    rerender({ target, generation: 8, runId: "run_2" })
    await act(async () => {
      resolve({ current: "1.0.0", latest: "2.0.0", status: "available" })
      await pending
    })
    expect(result.current.update).toBeNull()
  })
})
