import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeEnvelope, makeRequest, parseEnvelope } from "@codemcp/protocol";
import { WorkspaceHost } from "../src/host.js";
import { nodeFileAccess } from "../src/files-node.js";
import { fakeEditor } from "./support/fake-editor.js";
import type { NativeApi } from "../src/native.js";

const ID = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION };
const FACTS = { remoteName: null, platform: "win32", arch: "x64", isTrusted: () => false, workspaceFolderCount: () => 0, workspaceRoots: () => [] };

describe("WorkspaceHost", () => {
  it("serves status in an untrusted workspace with zero folders and says so", async () => {
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, now: () => 0 });
    await host.handle(encodeEnvelope(makeRequest("h", "hello", {}, { windowInstanceId: "w" })));
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest("s", "status", {}, { windowInstanceId: "w" })))).frame);
    expect(r.payload).toMatchObject({ trusted: false, workspaceFolders: 0, native: { state: "unavailable" } });
  });

  it("maps structured native validation errors back to typed protocol errors", async () => {
    const native: NativeApi = {
      nativeInfo: () => ({ version: "0.1.0", protocolVersion: 1, target: "t" }),
      validateEnvelope: () => { throw new Error('{"code":"PayloadTooLarge","message":"frame exceeds the size limit"}'); },
      echoAsync: async (v) => v,
      MemoryStore: class { call(): string { return "{}"; } close(): void {} } as unknown as NativeApi["MemoryStore"],
      AgentEngine: class {} as unknown as NativeApi["AgentEngine"],
    };
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "loaded", version: "0.1.0" }, api: native }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, now: () => 0 });
    expect(parseEnvelope((await host.handle("anything")).frame).error).toMatchObject({ code: "PayloadTooLarge" });
  });

  it("treats an unstructured native failure as Internal without leaking its message", async () => {
    const native: NativeApi = {
      nativeInfo: () => ({ version: "0.1.0", protocolVersion: 1, target: "t" }),
      validateEnvelope: () => { throw new Error("C:\\Users\\someone\\secret.txt exploded"); },
      echoAsync: async (v) => v,
      MemoryStore: class { call(): string { return "{}"; } close(): void {} } as unknown as NativeApi["MemoryStore"],
      AgentEngine: class {} as unknown as NativeApi["AgentEngine"],
    };
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "loaded" }, api: native }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, now: () => 0 });
    const e = parseEnvelope((await host.handle("x")).frame).error;
    expect(e?.code).toBe("Internal");
    expect(e?.message).not.toMatch(/someone|secret/);
  });

  it("unbind refuses later requests until a new hello", async () => {
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "loaded" } }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, now: () => 0 });
    await host.handle(encodeEnvelope(makeRequest("h", "hello", {}, { windowInstanceId: "w" })));
    host.unbind();
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest("p", "ping", {}, { windowInstanceId: "w" })))).frame);
    expect(r.error?.code).toBe("InvalidRequest");
  });
});

describe("WorkspaceHost final-execution fence", () => {
  const roots = [{ name: "proj", uri: "file:///work/proj", scheme: "file", authority: "", index: 0 }];
  const mk = () => new WorkspaceHost({
    identity: ID, native: { state: { state: "loaded", version: "0.1.0" } },
    facts: { ...FACTS, isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => roots }, now: () => Date.now(), files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined,
  });
  const send = async (h: WorkspaceHost, id: string, method: string, payload: Record<string, unknown>) =>
    parseEnvelope((await h.handle(encodeEnvelope(makeRequest(id, method, payload, { windowInstanceId: "w1" })))).frame);
  const exec = (over: Record<string, unknown> = {}) => ({
    requestId: "r1", operationId: "op1", callerId: "c", windowInstanceId: "w1", workspaceIdentity: "ws1:aaa",
    activationGeneration: 4, tool: "workspace_info", category: "read", args: {}, deadlineUnixMs: Date.now() + 5000, ...over,
  });
  const bound = async () => {
    const h = mk();
    await send(h, "h", "hello", {});
    return h;
  };

  it("refuses to execute before the window was told it holds the lease", async () => {
    expect((await send(await bound(), "e", "exec", exec())).error?.code).toBe("NotActive");
  });

  it("runs workspace_info for exactly the leased window, workspace and generation", async () => {
    const h = await bound();
    await send(h, "l", "lease.set", { generation: 4, workspaceIdentity: "ws1:aaa" });
    const r = await send(h, "e", "exec", exec());
    expect(r.error).toBeUndefined();
    expect(r.payload["structuredContent"]).toMatchObject({ tool: "workspace_info", generation: 4, workspaceIdentity: "ws1:aaa", trusted: true, roots });
  });

  it("fails stale generation, other workspace and other window instead of running them", async () => {
    const h = await bound();
    await send(h, "l", "lease.set", { generation: 5, workspaceIdentity: "ws1:aaa" });
    expect((await send(h, "e1", "exec", exec({ activationGeneration: 4 }))).error?.code).toBe("WorkspaceChanged");
    expect((await send(h, "e2", "exec", exec({ activationGeneration: 5, workspaceIdentity: "ws1:bbb" }))).error?.code).toBe("WorkspaceChanged");
    expect((await send(h, "e3", "exec", exec({ activationGeneration: 5, windowInstanceId: "w2" }))).error?.code).toBe("WorkspaceChanged");
  });

  it("clearing the lease or unbinding fences everything immediately", async () => {
    const h = await bound();
    await send(h, "l", "lease.set", { generation: 4, workspaceIdentity: "ws1:aaa" });
    await send(h, "c", "lease.clear", {});
    expect((await send(h, "e", "exec", exec())).error?.code).toBe("NotActive");
    await send(h, "l2", "lease.set", { generation: 4, workspaceIdentity: "ws1:aaa" });
    h.unbind();
    expect((await send(h, "e2", "exec", exec())).error?.code).toBe("InvalidRequest");
  });

  it("rejects unknown tools, category tampering, expired deadlines and malformed leases", async () => {
    const h = await bound();
    await send(h, "l", "lease.set", { generation: 4, workspaceIdentity: "ws1:aaa" });
    expect((await send(h, "e1", "exec", exec({ tool: "no_such_tool", category: "read" }))).error?.code).toBe("UnsupportedCapability");
    expect((await send(h, "e2", "exec", exec({ category: "write" }))).error?.code).toBe("InvalidRequest");
    expect((await send(h, "e3", "exec", exec({ deadlineUnixMs: Date.now() - 1 }))).error?.code).toBe("DeadlineExceeded");
    expect((await send(h, "e4", "lease.set", { generation: -1, workspaceIdentity: "x" })).error?.code).toBe("InvalidRequest");
    expect((await send(h, "e5", "exec", { tool: "workspace_info" })).error?.code).toBe("InvalidRequest");
  });
});
