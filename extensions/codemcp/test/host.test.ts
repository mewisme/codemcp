const PAIR = "0123456789abcdef".repeat(4);
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeEnvelope, makeRequest, parseEnvelope } from "@codemcp/protocol";
import { WorkspaceHost } from "../src/workspace/host.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";
import type { NativeApi } from "../src/workspace/native.js";

const ID = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION };
const FACTS = { remoteName: null, platform: "win32", arch: "x64", isTrusted: () => false, workspaceFolderCount: () => 0, workspaceRoots: () => [] };

describe("WorkspaceHost", () => {
  it("only the caller that paired first can use the bridge: everyone else is refused, whatever they claim", async () => {
    const sent: string[] = [];
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: { ...FACTS, isTrusted: () => true }, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => void sent.push("memory"), home: undefined, now: () => 0 });
    const call = async (id: string, method: string, payload: Record<string, unknown>, opts: { proof?: string; windowInstanceId?: string }) => parseEnvelope((await host.handle(encodeEnvelope(makeRequest(id, method, payload, opts)))).frame);
    // nothing works before pairing, and a hello without a proof (or a short one) does not pair
    expect((await call("a", "hello", {}, { windowInstanceId: "w" })).error?.message).toContain("not paired");
    expect((await call("b", "hello", {}, { windowInstanceId: "w", proof: "short" })).error?.message).toContain("not paired");
    expect((await call("c", "status", {}, { windowInstanceId: "w", proof: PAIR })).error?.message).toContain("not paired");
    // the UI pairs
    expect((await call("d", "hello", {}, { windowInstanceId: "w", proof: PAIR })).error).toBeUndefined();
    // an impostor extension: no proof, a wrong proof, a copied window id, a replayed hello to steal the binding, memory access
    const other = "f".repeat(64);
    for (const [method, payload] of [["hello", {}], ["status", {}], ["lease.set", { generation: 1, workspaceIdentity: "ws1:x" }], ["exec", {}], ["memory.call", { identity: "ws1:x", method: "list", args: {} }], ["inspect.subject", { kind: "plan", id: "plan-1" }], ["inspect.work", {}], ["inspect.changes", {}], ["inspect.capabilities", {}], ["inspect.runtimes", {}], ["runtimes.act", { action: "retry", target: "bun" }]] as const) {
      for (const proof of [undefined, other]) {
        const r = await call("x", method, payload, { windowInstanceId: "w", ...(proof ? { proof } : {}) });
        expect(r.error?.message, `${method} with ${proof ? "wrong" : "no"} proof`).toContain("claimed by another caller");
      }
    }
    expect(sent, "a refused caller never reaches the memory store").toEqual([]);
    // the legitimate caller is unaffected
    expect((await call("e", "status", {}, { windowInstanceId: "w", proof: PAIR })).payload).toMatchObject({ trusted: true });
  });

  it("serves status in an untrusted workspace with zero folders and says so", async () => {
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, home: undefined, now: () => 0 });
    await host.handle(encodeEnvelope(makeRequest("h", "hello", {}, { proof: PAIR, windowInstanceId: "w" })));
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest("s", "status", {}, { proof: PAIR, windowInstanceId: "w" })))).frame);
    expect(r.payload).toMatchObject({ trusted: false, workspaceFolders: 0, native: { state: "unavailable" } });
  });

  it("answers a read of the largest size the tool offers with a page and the way on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-host-read-"));
    try {
      writeFileSync(join(dir, "big.txt"), "line \"with\" quotes\n".repeat(120_000));
      const root = { name: "r", uri: uriOf(dir), scheme: "file", authority: "", index: 0 };
      const host = new WorkspaceHost({ identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: { ...FACTS, isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => [root] }, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, home: undefined, now: () => Date.now() });
      const call = async (method: string, payload: Record<string, unknown>) => parseEnvelope((await host.handle(encodeEnvelope(makeRequest(method, method, payload, { proof: PAIR, windowInstanceId: "w" })))).frame);
      await call("hello", {});
      await call("lease.set", { generation: 1, workspaceIdentity: "ws" });
      const r = await call("exec", { requestId: "r", operationId: "o", callerId: "c", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool: "read_file", category: "read", args: { path: "big.txt", maxBytes: 1_048_576 }, deadlineUnixMs: Date.now() + 60_000 });
      expect(r.error).toBeUndefined();
      const { nextOffset, returnedBytes, truncated } = r.payload["structuredContent"] as Record<string, unknown>;
      expect({ truncated, nextOffset }).toEqual({ truncated: true, nextOffset: returnedBytes });
      expect(returnedBytes).toBeGreaterThan(400_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps structured native validation errors back to typed protocol errors", async () => {
    const native: NativeApi = {
      nativeInfo: () => ({ version: "0.1.0", protocolVersion: 1, target: "t" }),
      validateEnvelope: () => { throw new Error('{"code":"PayloadTooLarge","message":"frame exceeds the size limit"}'); },
      echoAsync: async (v) => v,
      MemoryStore: class { call(): string { return "{}"; } close(): void {} } as unknown as NativeApi["MemoryStore"],
      RegexSearch: class {} as unknown as NativeApi["RegexSearch"],
      astLanguageForPath: () => null,
      astSearch: () => { throw new Error("unused"); },
      astOutline: () => { throw new Error("unused"); },
      vcsParseDiff: () => "[]",
      IsolationJob: class {} as unknown as NativeApi["IsolationJob"],
      vcsApplyHunks: () => Buffer.alloc(0),
      vcsValidateMessage: () => "[]",
      vcsOrderGroups: () => "{}",
      vcsForbiddenPath: () => null,
      astResolveLanguage: () => null,
      astSetGrammarDir: () => undefined,
      astGrammarStatus: () => "{}",
      astGrammarInstall: () => "{}",
      astRewrite: () => { throw new Error("unused"); },
      editAnchoredView: () => "",
      editRevision: () => "",
      editDiff: () => "",
      editApplyAnchored: () => { throw new Error("unused"); },
    };
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "loaded", version: "0.1.0" }, api: native }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, home: undefined, now: () => 0 });
    expect(parseEnvelope((await host.handle("anything")).frame).error).toMatchObject({ code: "PayloadTooLarge" });
  });

  it("treats an unstructured native failure as Internal without leaking its message", async () => {
    const native: NativeApi = {
      nativeInfo: () => ({ version: "0.1.0", protocolVersion: 1, target: "t" }),
      validateEnvelope: () => { throw new Error("C:\\Users\\someone\\secret.txt exploded"); },
      echoAsync: async (v) => v,
      MemoryStore: class { call(): string { return "{}"; } close(): void {} } as unknown as NativeApi["MemoryStore"],
      RegexSearch: class {} as unknown as NativeApi["RegexSearch"],
      astLanguageForPath: () => null,
      astSearch: () => { throw new Error("unused"); },
      astOutline: () => { throw new Error("unused"); },
      vcsParseDiff: () => "[]",
      IsolationJob: class {} as unknown as NativeApi["IsolationJob"],
      vcsApplyHunks: () => Buffer.alloc(0),
      vcsValidateMessage: () => "[]",
      vcsOrderGroups: () => "{}",
      vcsForbiddenPath: () => null,
      astResolveLanguage: () => null,
      astSetGrammarDir: () => undefined,
      astGrammarStatus: () => "{}",
      astGrammarInstall: () => "{}",
      astRewrite: () => { throw new Error("unused"); },
      editAnchoredView: () => "",
      editRevision: () => "",
      editDiff: () => "",
      editApplyAnchored: () => { throw new Error("unused"); },
    };
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "loaded" }, api: native }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, home: undefined, now: () => 0 });
    const e = parseEnvelope((await host.handle("x")).frame).error;
    expect(e?.code).toBe("Internal");
    expect(e?.message).not.toMatch(/someone|secret/);
  });

  it("unbind refuses later requests until a new hello", async () => {
    const host = new WorkspaceHost({ identity: ID, native: { state: { state: "loaded" } }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, home: undefined, now: () => 0 });
    await host.handle(encodeEnvelope(makeRequest("h", "hello", {}, { proof: PAIR, windowInstanceId: "w" })));
    host.unbind();
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest("p", "ping", {}, { proof: PAIR, windowInstanceId: "w" })))).frame);
    expect(r.error?.code).toBe("InvalidRequest");
  });
});

describe("WorkspaceHost final-execution fence", () => {
  const roots = [{ name: "proj", uri: "file:///work/proj", scheme: "file", authority: "", index: 0 }];
  const mk = () => new WorkspaceHost({
    identity: ID, native: { state: { state: "loaded", version: "0.1.0" } },
    facts: { ...FACTS, isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => roots }, now: () => Date.now(), files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, home: undefined,
  });
  const send = async (h: WorkspaceHost, id: string, method: string, payload: Record<string, unknown>) =>
    parseEnvelope((await h.handle(encodeEnvelope(makeRequest(id, method, payload, { proof: PAIR, windowInstanceId: "w1" })))).frame);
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
    expect(r.payload["structuredContent"]).toMatchObject({ tool: "workspace_info", generation: 4, workspaceIdentity: "ws1:aaa", trusted: true, roots, projectContext: { call: expect.stringContaining("project_context"), memoryRules: 0, memoryNotes: 0 } });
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
