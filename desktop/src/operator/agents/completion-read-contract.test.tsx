import { beforeEach, describe, expect, it, vi } from "vitest"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@/native/operator", () => ({ invokeDesktopRuntimeOperation: invoke }))

import {
  type DomainBinding,
  inspectCompletionHealth,
  inspectDomainFeed,
  listDomain,
  viewDomain,
} from "../activity/domain-client"

const binding: DomainBinding = {
  connected: true,
  targetId: "target_one",
  generation: 4,
  runId: "run_one",
  workspaceId: "ws_one",
}

const record = {
  id: "completion_one",
  sequence: 3,
  agent_id: "0123456789abcdef",
  workspace_id: "ws_one",
  status: "completed",
  title: "Offline completion",
  created_at: "2026-10-18T00:00:00Z",
}

describe("Desktop typed completion reads", () => {
  beforeEach(() => invoke.mockReset())

  it("routes all five Go completion operations through the authenticated runtime binding", async () => {
    invoke
      .mockResolvedValueOnce([record])
      .mockResolvedValueOnce(record)
      .mockResolvedValueOnce({ records: [record], latest_sequence: 3 })
      .mockResolvedValueOnce({ status: "healthy", workspace_id: "ws_one" })
      .mockResolvedValueOnce(record)

    expect(await listDomain(binding, "completions", 2)).toEqual([record])
    expect(await viewDomain(binding, "completions", record.id)).toEqual(record)
    expect(await inspectDomainFeed(binding, "completions", 2)).toMatchObject({
      latest_sequence: 3,
    })
    expect(await inspectCompletionHealth(binding)).toMatchObject({
      current: record,
    })
    expect(invoke.mock.calls).toEqual([
      [
        "completion.list",
        { workspace_id: "ws_one", limit: 2 },
        false,
        "target_one",
        4,
        "run_one",
      ],
      [
        "completion.view",
        { workspace_id: "ws_one", id: record.id },
        false,
        "target_one",
        4,
        "run_one",
      ],
      [
        "completion.feed",
        { workspace_id: "ws_one", limit: 2 },
        false,
        "target_one",
        4,
        "run_one",
      ],
      [
        "completion.doctor",
        { workspace_id: "ws_one" },
        false,
        "target_one",
        4,
        "run_one",
      ],
      [
        "completion.current",
        { workspace_id: "ws_one" },
        false,
        "target_one",
        4,
        "run_one",
      ],
    ])
  })

  it("fails closed on missing run, workspace, target, generation and oversized paging", async () => {
    for (const invalid of [
      { ...binding, connected: false },
      { ...binding, runId: "" },
      { ...binding, workspaceId: "" },
      { ...binding, targetId: "" },
      { ...binding, generation: undefined },
    ]) {
      await expect(listDomain(invalid, "completions")).rejects.toThrow(
        "connected Go runtime"
      )
    }
    await expect(listDomain(binding, "completions", 501)).rejects.toThrow(
      "limit"
    )
    await expect(inspectDomainFeed(binding, "completions", 0)).rejects.toThrow(
      "limit"
    )
    await expect(viewDomain(binding, "completions", "")).rejects.toThrow(
      "record ID"
    )
    expect(invoke).not.toHaveBeenCalled()
  })

  it("rejects foreign completion records and malformed feed snapshots", async () => {
    invoke
      .mockResolvedValueOnce([{ ...record, workspace_id: "ws_other" }])
      .mockResolvedValueOnce({ ...record, id: "completion_other" })
      .mockResolvedValueOnce({
        latest_sequence: 4,
        records: [{ ...record, workspace_id: "ws_other" }],
      })
      .mockResolvedValueOnce({ latest_sequence: "invalid", records: [record] })
    await expect(listDomain(binding, "completions")).rejects.toThrow(
      "another workspace"
    )
    await expect(viewDomain(binding, "completions", record.id)).rejects.toThrow(
      "selected record"
    )
    await expect(inspectDomainFeed(binding, "completions")).rejects.toThrow(
      "different workspace"
    )
    await expect(inspectDomainFeed(binding, "completions")).rejects.toThrow(
      "Invalid Go feed"
    )
  })

  it("does not treat denied current completion as an empty terminal result", async () => {
    invoke
      .mockResolvedValueOnce({ status: "healthy" })
      .mockRejectedValueOnce(new Error("permission_denied"))
    await expect(inspectCompletionHealth(binding)).rejects.toThrow(
      "permission_denied"
    )
    invoke.mockReset()
    invoke
      .mockResolvedValueOnce({ status: "healthy" })
      .mockRejectedValueOnce(new Error("no current completion in workspace"))
    await expect(inspectCompletionHealth(binding)).resolves.toEqual({
      doctor: { status: "healthy" },
      current: null,
    })
  })
})
