import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native"

import { useOpenAISession } from "./use-openai-session"

vi.mock("@/native", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))
vi.mock("@/shell/use-status-toast", () => ({ useStatusToast: vi.fn() }))

const state = (runId = "run_one", targetId = "target_one") => ({
  target_id: targetId,
  run_id: runId,
  connection_generation: 1,
  synchronized: true,
  agents: [],
  surfaces: [],
})

const ready = {
  enabled: true,
  desktop_host_available: true,
  desktop_profile_ready: true,
  desktop_primary_attached: true,
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function setup() {
  const refresh = vi.fn()
  const setActionError = vi.fn()
  const view = renderHook(
    ({ connected, data, targetId }) =>
      useOpenAISession({
        connected,
        data,
        targetId,
        refresh,
        setActionError,
        primaryId: "primary",
      }),
    { initialProps: { connected: true, data: state(), targetId: "target_one" } }
  )
  return { ...view, refresh, setActionError }
}

describe("OpenAI session polling ownership", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(invokeDesktopRuntimeOperation).mockReset()
  })
  afterEach(() => vi.useRealTimers())

  it("keeps one request active even across multiple polling intervals", async () => {
    const pending = deferred<typeof ready>()
    vi.mocked(invokeDesktopRuntimeOperation).mockReturnValue(pending.promise)
    const view = setup()
    expect(invokeDesktopRuntimeOperation).toHaveBeenCalledTimes(1)
    await act(async () => vi.advanceTimersByTimeAsync(15_000))
    expect(invokeDesktopRuntimeOperation).toHaveBeenCalledTimes(1)
    await act(async () => pending.resolve(ready))
    expect(view.result.current.chatGPTStatus).toEqual(ready)
    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    expect(invokeDesktopRuntimeOperation).toHaveBeenCalledTimes(2)
    view.unmount()
  })

  it("discards late success and failure after disconnect and rebind", async () => {
    const old = deferred<typeof ready>()
    const replacement = deferred<typeof ready>()
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(replacement.promise)
    const view = setup()
    view.rerender({ connected: false, data: state(), targetId: "target_one" })
    expect(view.result.current.chatGPTStatus).toBeNull()
    view.rerender({
      connected: true,
      data: state("run_two", "target_two"),
      targetId: "target_two",
    })
    await act(async () => old.reject(new Error("old request failed")))
    expect(view.result.current.statusError).toBe("")
    await act(async () => replacement.resolve(ready))
    expect(view.result.current.chatGPTStatus).toEqual(ready)
    view.unmount()
  })

  it("hides a previously verified run immediately when runtime identity changes", async () => {
    const next = deferred<typeof ready>()
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce(ready)
      .mockReturnValueOnce(next.promise)
    const view = setup()
    await act(async () => await Promise.resolve())
    expect(view.result.current.chatGPTStatus).toEqual(ready)
    view.rerender({
      connected: true,
      targetId: "target_one",
      data: state("run_replaced"),
    })
    expect(view.result.current.chatGPTStatus).toBeNull()
    expect(view.result.current.statusError).toBe("")
    await act(async () =>
      next.resolve({ ...ready, desktop_profile_ready: false })
    )
    expect(view.result.current.chatGPTStatus?.desktop_profile_ready).toBe(false)
    view.unmount()
  })

  it("prevents a prior status poll from overwriting a login action", async () => {
    const oldPoll = deferred<typeof ready>()
    const pendingLogin = deferred<typeof ready>()
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce(ready)
      .mockReturnValueOnce(oldPoll.promise)
      .mockReturnValueOnce(pendingLogin.promise)
    const view = setup()
    await act(async () => await Promise.resolve())
    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    let login!: Promise<void>
    act(() => {
      login = view.result.current.login()
    })
    await act(async () =>
      pendingLogin.resolve({ ...ready, desktop_primary_attached: false })
    )
    await act(async () => login)
    await act(async () => oldPoll.resolve(ready))
    expect(view.result.current.chatGPTStatus?.desktop_primary_attached).toBe(
      false
    )
    expect(view.refresh).toHaveBeenCalledOnce()
    view.unmount()
  })
})
