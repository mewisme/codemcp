import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native/operator"

import { RuntimeLogsInspector } from "./logs-inspector"
import { readRuntimeLogPath, readRuntimeLogs } from "./logs-read-client"

vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: vi.fn() }))

const binding = {
  targetId: "target_one",
  generation: 3,
  runId: "run_one",
  connected: true,
}
const entry = {
  run_id: "run_one",
  sequence: 1,
  time: "2026-10-18T00:00:00Z",
  level: "info",
  message: "safe event",
}

describe("authenticated Go logs read inspector", () => {
  beforeEach(() => {
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockReset()
      .mockImplementation(async (name) => {
        if (name === "logs.path")
          return { path: "/isolated/logs/runtime.jsonl", files: 1, bytes: 100 }
        return { events: [entry] }
      })
  })

  it("rejects unconnected and invalid bindings before IPC", async () => {
    await expect(
      readRuntimeLogs({ ...binding, connected: false })
    ).rejects.toThrow("connected Go runtime")
    await expect(readRuntimeLogPath({ ...binding, runId: "" })).rejects.toThrow(
      "connected Go runtime"
    )
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()
    render(<RuntimeLogsInspector binding={{ ...binding, connected: false }} />)
    expect(
      screen.getByRole("button", { name: "Inspect Go logs" })
    ).toBeDisabled()
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()
  })

  it("dispatches only authenticated current-target/run reads and shows bounded path metadata", async () => {
    const user = userEvent.setup()
    render(<RuntimeLogsInspector binding={binding} />)
    await user.click(screen.getByRole("button", { name: "Inspect Go logs" }))
    await screen.findByText("safe event")
    expect(
      screen.getByText(/isolated\/logs\/runtime.jsonl/)
    ).toBeInTheDocument()
    expect(
      screen
        .getByRole("region", { name: "Go runtime log inspector" })
        .querySelector("[data-log-read-scroll]")
    ).toHaveAttribute("data-slot", "scroll-area")
    expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
      "logs.read",
      { limit: 100 },
      false,
      "target_one",
      3,
      "run_one"
    )
    expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
      "logs.path",
      {},
      false,
      "target_one",
      3,
      "run_one"
    )
  })

  it("fails closed on foreign runs and malformed Go projections", async () => {
    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValueOnce({
      events: [{ ...entry, run_id: "run_other" }],
    })
    await expect(readRuntimeLogs(binding)).rejects.toThrow("foreign-run")
    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValueOnce({
      events: Array.from({ length: 201 }, () => entry),
    })
    await expect(readRuntimeLogs(binding)).rejects.toThrow("foreign-run")
    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValueOnce({
      path: "",
      files: -1,
      bytes: 0,
    })
    await expect(readRuntimeLogPath(binding)).rejects.toThrow("logs.path")
  })

  it("paginates older records and never retains a stale runtime response", async () => {
    const user = userEvent.setup()
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (name, input) => {
        if (name === "logs.path")
          return { path: "/isolated/logs/runtime.jsonl", files: 1, bytes: 100 }
        if (input && typeof input === "object" && "cursor" in input)
          return { events: [{ ...entry, sequence: 2, message: "older event" }] }
        return { events: [entry], has_more: true, next_cursor: "cursor_a" }
      }
    )
    const view = render(<RuntimeLogsInspector binding={binding} />)
    await user.click(screen.getByRole("button", { name: "Inspect Go logs" }))
    await user.click(
      await screen.findByRole("button", { name: "Older Go logs" })
    )
    await screen.findByText("older event")
    expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
      "logs.read",
      { limit: 100, cursor: "cursor_a" },
      false,
      "target_one",
      3,
      "run_one"
    )

    let finish!: (value: unknown) => void
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation((name) =>
      name === "logs.path"
        ? Promise.resolve({
            path: "/isolated/logs/runtime.jsonl",
            files: 1,
            bytes: 100,
          })
        : new Promise((resolve) => {
            finish = resolve
          })
    )
    await user.click(screen.getByRole("button", { name: "Inspect Go logs" }))
    await waitFor(() => expect(finish).toBeTypeOf("function"))
    view.rerender(
      <RuntimeLogsInspector
        key="run_changed"
        binding={{ ...binding, runId: "run_changed" }}
      />
    )
    await act(async () => finish({ events: [entry] }))
    expect(screen.queryByText("safe event")).not.toBeInTheDocument()
    expect(screen.queryByText("older event")).not.toBeInTheDocument()
  })

  it("clears the Go journal only after an explicit destructive confirmation and shows Go's refreshed metadata", async () => {
    const user = userEvent.setup()
    render(<RuntimeLogsInspector binding={binding} />)
    await user.click(screen.getByRole("button", { name: "Inspect Go logs" }))
    await screen.findByText("safe event")
    vi.mocked(invokeDesktopRuntimeOperation).mockClear()

    await user.click(screen.getByRole("button", { name: "Clear Go logs" }))
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()

    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValueOnce({
      path: "/isolated/logs/runtime.jsonl",
      files: 0,
      bytes: 0,
    })
    await user.click(screen.getByRole("button", { name: "Clear Go logs" }))
    await user.click(screen.getByRole("button", { name: "Clear logs" }))
    await screen.findByText("Go cleared the runtime journal.")
    expect(invokeDesktopRuntimeOperation).toHaveBeenCalledWith(
      "logs.clear",
      {},
      true,
      "target_one",
      3,
      "run_one"
    )
    expect(screen.queryByText("safe event")).not.toBeInTheDocument()
    expect(screen.getByText(/0 files · 0 bytes/)).toBeInTheDocument()
  })

  it("rejects a malformed clear receipt and an unconnected binding without IPC", async () => {
    const user = userEvent.setup()
    const view = render(<RuntimeLogsInspector binding={binding} />)
    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValueOnce({ ok: true })
    await user.click(screen.getByRole("button", { name: "Clear Go logs" }))
    await user.click(screen.getByRole("button", { name: "Clear logs" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Invalid Go logs.clear response"
    )
    vi.mocked(invokeDesktopRuntimeOperation).mockClear()
    view.rerender(
      <RuntimeLogsInspector binding={{ ...binding, connected: false }} />
    )
    expect(screen.getByRole("button", { name: "Clear Go logs" })).toBeDisabled()
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()
  })
})
