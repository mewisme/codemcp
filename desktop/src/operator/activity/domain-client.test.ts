import { beforeEach, describe, expect, it, vi } from "vitest"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: invoke }))

import {
  clearFinishedProcess,
  type DomainBinding,
  inspectCompletionHealth,
  inspectDomainFeed,
  listDomain,
  type ProcessRecord,
  viewDomain,
} from "./domain-client"

const bound: DomainBinding = {
  targetId: "target_1",
  generation: 7,
  runId: "run_1",
  workspaceId: "ws_one",
  connected: true,
}
const execution = {
  id: "exec_1",
  workspace_id: "ws_one",
  status: "success",
  tool: "run_command",
  started_at: "2026-10-17T00:00:00Z",
}
const completion = {
  id: "completion_1",
  workspace_id: "ws_one",
  status: "completed",
  title: "Done",
  agent_id: "agent_1",
  sequence: 4,
  created_at: "2026-10-17T00:00:00Z",
}
const process: ProcessRecord = {
  id: "process_1",
  execution_id: "exec_1",
  pid: 12,
  command: "sleep 1",
  cwd: "/tmp",
  started_at: "2026-10-17T00:00:00Z",
  running: false,
}

describe("Go domain read/mutation bound to workspace, target, generation and run", () => {
  beforeEach(() => invoke.mockReset())

  it("uses Go-scoped execution list, view and feed without treating live tool calls as executions", async () => {
    invoke
      .mockResolvedValueOnce([execution])
      .mockResolvedValueOnce({
        execution,
        stdout: "ok",
        stderr: "",
        latest_sequence: 2,
      })
      .mockResolvedValueOnce({
        events: [],
        executions: [execution],
        latest_sequence: 2,
      })
    expect(await listDomain(bound, "executions", 50)).toEqual([execution])
    expect(await viewDomain(bound, "executions", "exec_1")).toMatchObject({
      execution,
    })
    expect(await inspectDomainFeed(bound, "executions")).toMatchObject({
      latest_sequence: 2,
    })
    expect(invoke.mock.calls).toEqual([
      [
        "execution.list",
        { workspace_id: "ws_one", limit: 50 },
        false,
        "target_1",
        7,
        "run_1",
      ],
      [
        "execution.view",
        { workspace_id: "ws_one", execution_id: "exec_1" },
        false,
        "target_1",
        7,
        "run_1",
      ],
      [
        "execution.feed",
        { workspace_id: "ws_one" },
        false,
        "target_1",
        7,
        "run_1",
      ],
    ])
  })

  it("uses independent completion history, diagnostics and feed, not an agent result", async () => {
    invoke
      .mockResolvedValueOnce([completion])
      .mockResolvedValueOnce(completion)
      .mockResolvedValueOnce({ latest_sequence: 4, records: [completion] })
      .mockResolvedValueOnce({ status: "healthy" })
      .mockResolvedValueOnce(completion)
    expect(await listDomain(bound, "completions")).toEqual([completion])
    expect(await viewDomain(bound, "completions", "completion_1")).toEqual(
      completion
    )
    expect(await inspectDomainFeed(bound, "completions")).toMatchObject({
      latest_sequence: 4,
    })
    expect(await inspectCompletionHealth(bound)).toEqual({
      doctor: { status: "healthy" },
      current: completion,
    })
    expect(invoke.mock.calls.map(([op]) => op)).toEqual([
      "completion.list",
      "completion.view",
      "completion.feed",
      "completion.doctor",
      "completion.current",
    ])
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      "completion.view",
      { workspace_id: "ws_one", id: "completion_1" },
      false,
      "target_1",
      7,
      "run_1"
    )
  })

  it("rejects unbound sessions, invalid limits and cross-workspace lists or details", async () => {
    await expect(
      listDomain({ ...bound, runId: "" }, "executions")
    ).rejects.toThrow("connected Go runtime")
    await expect(
      listDomain({ ...bound, generation: undefined }, "processes")
    ).rejects.toThrow("connected Go runtime")
    await expect(
      listDomain({ ...bound, workspaceId: "" }, "completions")
    ).rejects.toThrow("Select a registered workspace")
    await expect(listDomain(bound, "executions", 501)).rejects.toThrow("limit")
    expect(invoke).not.toHaveBeenCalled()
    invoke
      .mockResolvedValueOnce([{ ...execution, workspace_id: "ws_other" }])
      .mockResolvedValueOnce({
        execution: { ...execution, id: "exec_other" },
        stdout: "",
        stderr: "",
      })
    await expect(listDomain(bound, "executions")).rejects.toThrow(
      "another workspace"
    )
    await expect(viewDomain(bound, "executions", "exec_1")).rejects.toThrow(
      "selected record"
    )
  })

  it("rejects stale or foreign completion feed records", async () => {
    invoke.mockResolvedValueOnce({
      latest_sequence: 5,
      records: [{ ...completion, workspace_id: "ws_other" }],
    })
    await expect(inspectDomainFeed(bound, "completions")).rejects.toThrow(
      "different workspace"
    )
  })

  it("does not conceal Go completion permission denial as an empty current result", async () => {
    invoke
      .mockResolvedValueOnce({ status: "healthy" })
      .mockRejectedValueOnce(new Error("permission_denied"))
    await expect(inspectCompletionHealth(bound)).rejects.toThrow(
      "permission_denied"
    )
    invoke.mockReset()
    invoke
      .mockResolvedValueOnce({ status: "healthy" })
      .mockRejectedValueOnce(new Error("no current completion in workspace"))
    await expect(inspectCompletionHealth(bound)).resolves.toEqual({
      doctor: { status: "healthy" },
      current: null,
    })
  })

  it("does not clear running, changed or denied processes and confirms only Go success", async () => {
    await expect(
      clearFinishedProcess(bound, { ...process, running: true })
    ).rejects.toThrow("running")
    expect(invoke).not.toHaveBeenCalled()
    invoke.mockResolvedValueOnce({ ...process, running: true })
    await expect(clearFinishedProcess(bound, process)).rejects.toThrow(
      "state changed"
    )
    expect(invoke).toHaveBeenCalledTimes(1)
    invoke.mockReset()
    invoke
      .mockResolvedValueOnce(process)
      .mockResolvedValueOnce({ deleted: true })
    await expect(clearFinishedProcess(bound, process)).resolves.toEqual({
      deleted: true,
    })
    expect(invoke.mock.calls).toEqual([
      [
        "process.view",
        { workspace_id: "ws_one", id: "process_1" },
        false,
        "target_1",
        7,
        "run_1",
      ],
      [
        "process.clear",
        { workspace_id: "ws_one", id: "process_1" },
        true,
        "target_1",
        7,
        "run_1",
      ],
    ])
    invoke.mockReset()
    invoke
      .mockResolvedValueOnce(process)
      .mockRejectedValueOnce(new Error("permission_denied"))
    await expect(clearFinishedProcess(bound, process)).rejects.toThrow(
      "permission_denied"
    )
  })
})
