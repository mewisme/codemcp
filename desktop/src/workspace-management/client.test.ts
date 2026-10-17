import { beforeEach, describe, expect, it, vi } from "vitest"

import { invokeDesktopRuntimeOperation } from "@/native"

import {
  createWorkspaceManagementClient,
  readDesktopTransfer,
  workspaceMutationInput,
} from "./client"

async function hash(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    Uint8Array.from(bytes).buffer
  )
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("")
}

vi.mock("@/native", () => ({
  invokeDesktopRuntimeOperation: vi.fn(),
}))

describe("Workspace management canonical operation client", () => {
  it("uses canonical Go workspace detail and membership read contracts", async () => {
    const client = createWorkspaceManagementClient({
      targetId: "runtime_target",
      generation: 8,
      runId: "run_14",
    })
    await client.show("ws_one")
    await client.access("ws_one")
    await client.showContainer("wsc_one")
    await client.memberships("ws_one")
    expect(vi.mocked(invokeDesktopRuntimeOperation).mock.calls).toEqual([
      [
        "workspace.show",
        { ID: "ws_one" },
        false,
        "runtime_target",
        8,
        "run_14",
      ],
      [
        "workspace.access.list",
        { ID: "ws_one" },
        false,
        "runtime_target",
        8,
        "run_14",
      ],
      [
        "workspace.container.show",
        { ID: "wsc_one" },
        false,
        "runtime_target",
        8,
        "run_14",
      ],
      [
        "workspace.container.membership.list",
        { WorkspaceID: "ws_one" },
        false,
        "runtime_target",
        8,
        "run_14",
      ],
    ])
  })
  it("binds workspace CodeGraph status and mutations to the exact Go project and run", async () => {
    const client = createWorkspaceManagementClient({
      targetId: "runtime_target",
      generation: 8,
      runId: "run_14",
    })
    await client.codeGraphStatus("ws_one")
    await client.codeGraphStatus("ws_one", "src/app")
    await client.codeGraphAction("init", "ws_one", "src/app")
    await client.codeGraphAction("sync", "ws_one")
    expect(vi.mocked(invokeDesktopRuntimeOperation).mock.calls).toEqual([
      [
        "integration.codegraph.workspace.status",
        { workspace_id: "ws_one" },
        false,
        "runtime_target",
        8,
        "run_14",
      ],
      [
        "integration.codegraph.workspace.status",
        { workspace_id: "ws_one", path: "src/app" },
        false,
        "runtime_target",
        8,
        "run_14",
      ],
      [
        "integration.codegraph.workspace.init",
        { workspace_id: "ws_one", path: "src/app" },
        false,
        "runtime_target",
        8,
        "run_14",
      ],
      [
        "integration.codegraph.workspace.sync",
        { workspace_id: "ws_one" },
        false,
        "runtime_target",
        8,
        "run_14",
      ],
    ])
  })

  it("fails closed on CodeGraph action without a complete target/run/generation binding", async () => {
    const client = createWorkspaceManagementClient({
      targetId: "runtime_target",
      generation: 0,
    })
    await expect(client.codeGraphAction("init", "ws_one")).rejects.toThrow(
      "bound runtime session"
    )
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()
  })

  it("sends parameterized bounded project context options through the existing verified transfer", async () => {
    const client = createWorkspaceManagementClient({
      targetId: "runtime_target",
      generation: 8,
      runId: "run_14",
    })
    const result = JSON.stringify({
      workspace_id: "ws_one",
      summary: { instruction_bytes: 123 },
    })
    const bytes = new TextEncoder().encode(result)
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce({
        transfer_id: "context-options",
        total_bytes: bytes.length,
        sha256: await hash(bytes),
        chunk_bytes: 24 * 1024,
      })
      .mockResolvedValueOnce({
        data: btoa(result),
        next_offset: bytes.length,
        total_bytes: bytes.length,
      })
    const options = {
      Path: "src",
      IncludeGit: false,
      IncludeMemory: true,
      IncludeSkills: true,
      MaxInstructionBytes: 32768,
      MaxSectionBytes: 16384,
      MaxLinesPerSection: 200,
      MaxMemoryEntries: 12,
      MaxMemoryBytes: 8192,
      MemoryQuery: "security",
    }
    expect(
      await client.context("ws_one", undefined, undefined, options)
    ).toEqual(JSON.parse(result))
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      1,
      "transfer.open",
      {
        operation: "project.context.read",
        input: {
          WorkspaceID: "ws_one",
          Options: options,
        },
      },
      false,
      "runtime_target",
      8,
      "run_14"
    )
  })
  it("refuses unbound runtime sessions before native operations", async () => {
    for (const binding of [
      { targetId: "", generation: 1, runId: "run_one" },
      { targetId: "runtime_target ", generation: 1, runId: "run_one" },
      { targetId: "runtime_target", generation: -1, runId: "run_one" },
      {
        targetId: "runtime_target",
        generation: Number.MAX_SAFE_INTEGER + 1,
        runId: "run_one",
      },
      { targetId: "runtime_target", generation: 1 },
      { targetId: "runtime_target", generation: 1, runId: " run_one" },
    ]) {
      await expect(
        createWorkspaceManagementClient(binding).list()
      ).rejects.toThrow("bound runtime session")
    }
    expect(invokeDesktopRuntimeOperation).not.toHaveBeenCalled()
  })
  beforeEach(() => {
    vi.mocked(invokeDesktopRuntimeOperation).mockReset()
    vi.mocked(invokeDesktopRuntimeOperation).mockResolvedValue([])
  })

  it("binds reads, chunked context snapshot and mutations to the current runtime identity", async () => {
    const client = createWorkspaceManagementClient({
      targetId: "runtime_target",
      generation: 8,
      runId: "run_14",
    })
    await client.list()
    await client.containers()
    const contextText = JSON.stringify({ workspace_id: "workspace_a" })
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce({
        transfer_id: "ctx_123",
        total_bytes: contextText.length,
        sha256: await hash(new TextEncoder().encode(contextText)),
        chunk_bytes: 24 * 1024,
      })
      .mockResolvedValueOnce({
        data: btoa(contextText),
        next_offset: contextText.length,
        total_bytes: contextText.length,
      })
    expect(await client.context("workspace_a")).toEqual({
      workspace_id: "workspace_a",
    })
    await client.mutate("workspace.register", { Path: "/projects/a" })
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      1,
      "workspace.list",
      undefined,
      false,
      "runtime_target",
      8,
      "run_14"
    )
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      2,
      "workspace.container.list",
      undefined,
      false,
      "runtime_target",
      8,
      "run_14"
    )
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      3,
      "transfer.open",
      {
        operation: "project.context.read",
        input: { WorkspaceID: "workspace_a", Options: {} },
      },
      false,
      "runtime_target",
      8,
      "run_14"
    )
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      4,
      "transfer.read",
      { transfer_id: "ctx_123", offset: 0 },
      false,
      "runtime_target",
      8,
      "run_14"
    )
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      5,
      "transfer.cancel",
      { transfer_id: "ctx_123" },
      false,
      "runtime_target",
      8,
      "run_14"
    )
    expect(invokeDesktopRuntimeOperation).toHaveBeenNthCalledWith(
      6,
      "workspace.register",
      { Path: "/projects/a" },
      false,
      "runtime_target",
      8,
      "run_14"
    )
  })

  it("reconstructs Unicode text across chunk boundaries without truncation", async () => {
    const payload = {
      workspace_id: "workspace_a",
      instruction_context: {
        instructions_text: "Context Việt Nam\n".repeat(4000),
      },
    }
    const bytes = new TextEncoder().encode(JSON.stringify(payload))
    vi.mocked(invokeDesktopRuntimeOperation).mockImplementation(
      async (operation, input) => {
        if (operation === "transfer.open") {
          return {
            transfer_id: "ctx_unicode",
            total_bytes: bytes.length,
            sha256: await hash(bytes),
            chunk_bytes: 24 * 1024,
          }
        }
        if (operation === "transfer.read") {
          const offset = (input as { offset: number }).offset
          const part = bytes.slice(offset, offset + 24 * 1024)
          return {
            data: btoa(
              Array.from(part, (value) => String.fromCharCode(value)).join("")
            ),
            next_offset: offset + part.length,
            total_bytes: bytes.length,
          }
        }
        if (operation === "transfer.cancel") return { cancelled: true }
        throw new Error("unexpected operation")
      }
    )
    const client = createWorkspaceManagementClient({
      targetId: "runtime_target",
      generation: 8,
      runId: "run_14",
    })
    expect(await client.context("workspace_a")).toEqual(payload)
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.filter(([name]) => name === "transfer.open")
    ).toHaveLength(1)
    expect(
      vi
        .mocked(invokeDesktopRuntimeOperation)
        .mock.calls.filter(([name]) => name === "transfer.read").length
    ).toBeGreaterThan(1)
  })

  it("fails closed for missing or inconsistent context chunks", async () => {
    vi.mocked(invokeDesktopRuntimeOperation)
      .mockResolvedValueOnce({
        transfer_id: "ctx_test",
        total_bytes: 10,
        sha256: "0".repeat(64),
        chunk_bytes: 24 * 1024,
      })
      .mockResolvedValueOnce({
        data: btoa("x"),
        next_offset: 10,
        total_bytes: 10,
      })
    const client = createWorkspaceManagementClient({
      targetId: "runtime_target",
      generation: 8,
      runId: "run_14",
    })
    await expect(client.context("workspace_a")).rejects.toThrow(
      "Invalid Desktop transfer chunk length"
    )
  })

  it("rejects a mismatched checksum and cancels the transfer", async () => {
    const invoke = vi.fn(async (operation: string) => {
      if (operation === "transfer.open")
        return {
          transfer_id: "bad",
          total_bytes: 2,
          chunk_bytes: 24 * 1024,
          sha256: "0".repeat(64),
        }
      if (operation === "transfer.read")
        return { data: btoa("{}"), next_offset: 2, total_bytes: 2 }
      return { cancelled: true }
    })
    await expect(
      readDesktopTransfer(
        invoke as unknown as Parameters<typeof readDesktopTransfer>[0],
        "example.read",
        {}
      )
    ).rejects.toThrow("checksum mismatch")
    expect(invoke).toHaveBeenLastCalledWith("transfer.cancel", {
      transfer_id: "bad",
    })
  })

  it("rejects non-progressing offsets and cancels", async () => {
    const invoke = vi.fn(async (operation: string) => {
      if (operation === "transfer.open")
        return {
          transfer_id: "offset",
          total_bytes: 2,
          chunk_bytes: 24 * 1024,
          sha256: "0".repeat(64),
        }
      if (operation === "transfer.read")
        return { data: "", next_offset: 0, total_bytes: 2 }
      return { cancelled: true }
    })
    await expect(
      readDesktopTransfer(
        invoke as unknown as Parameters<typeof readDesktopTransfer>[0],
        "example.read",
        {}
      )
    ).rejects.toThrow("Invalid Desktop transfer chunk")
    expect(invoke).toHaveBeenLastCalledWith("transfer.cancel", {
      transfer_id: "offset",
    })
  })

  it("honors an abort signal between chunks and releases the transfer", async () => {
    const controller = new AbortController()
    const bytes = new TextEncoder().encode('{"message":"hello"}')
    const calls: string[] = []
    const invoke = vi.fn(async (operation: string) => {
      calls.push(operation)
      if (operation === "transfer.open")
        return {
          transfer_id: "abort",
          total_bytes: bytes.length,
          chunk_bytes: 4,
          sha256: await hash(bytes),
        }
      if (operation === "transfer.read")
        return { data: btoa('{"me'), next_offset: 4, total_bytes: bytes.length }
      return { cancelled: true }
    })
    await expect(
      readDesktopTransfer(
        invoke as unknown as Parameters<typeof readDesktopTransfer>[0],
        "project.context.read",
        {},
        () => controller.abort(),
        controller.signal
      )
    ).rejects.toThrow("Desktop transfer cancelled")
    expect(calls).toEqual(["transfer.open", "transfer.read", "transfer.cancel"])
  })

  it.each([
    [
      "register",
      "",
      "/project/new",
      "workspace.register",
      { Path: "/project/new" },
      false,
    ],
    [
      "relocate",
      "ws_a",
      "/new/root",
      "workspace.relocate",
      { workspace_id: "ws_a", path: "/new/root" },
      false,
    ],
    [
      "access-add",
      "ws_a",
      "/additional",
      "workspace.access.add",
      { ID: "ws_a", Path: "/additional" },
      false,
    ],
    [
      "access-remove",
      "ws_a",
      "/additional",
      "workspace.access.remove",
      { ID: "ws_a", Path: "/additional" },
      false,
    ],
    ["unregister", "ws_a", "", "workspace.unregister", { ID: "ws_a" }, false],
    [
      "purge",
      "ws_a",
      "",
      "workspace.purge",
      { Target: "ws_a", Confirm: true },
      true,
    ],
    [
      "container-create",
      "",
      "Developers",
      "workspace.container.create",
      { Name: "Developers" },
      false,
    ],
    [
      "container-rename",
      "group_a",
      "Engineers",
      "workspace.container.rename",
      { ID: "group_a", Name: "Engineers" },
      false,
    ],
    [
      "container-delete",
      "group_a",
      "",
      "workspace.container.delete",
      { ID: "group_a" },
      true,
    ],
    [
      "container-add",
      "group_a",
      "ws_a",
      "workspace.container.add",
      { ContainerID: "group_a", WorkspaceIDs: ["ws_a"] },
      false,
    ],
    [
      "container-remove",
      "group_a",
      "ws_a",
      "workspace.container.remove",
      { ContainerID: "group_a", WorkspaceIDs: ["ws_a"] },
      false,
    ],
  ] as const)(
    "%s maps to Go canonical operation and input",
    (action, id, value, operation, input, confirmed) => {
      expect(workspaceMutationInput(action, id, value)).toEqual({
        operation,
        input,
        confirmed,
      })
    }
  )
})
