// In-flight call cancellation on a real WorkspaceHost with a long-running fake tool.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, encodeEnvelope, makeRequest, parseEnvelope } from "@codemcp/protocol";
import { CATALOG } from "../src/workspace/catalog.js";
import { WorkspaceHost } from "../src/workspace/host.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { fakeEditor } from "./support/fake-editor.js";

const PAIR = "0123456789abcdef".repeat(4);
const ID = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION };
const FACTS = { remoteName: null, platform: "win32", arch: "x64", isTrusted: () => true, workspaceFolderCount: () => 0, workspaceRoots: () => [] };

/** Tool calls that are still running, released by tests (a released call completes normally). */
const release = new Map<string, () => void>();
CATALOG["cancel_probe"] = {
  category: "read",
  run: (_a, _c, env) => new Promise((resolve, reject) => {
    _c.live?.(() => `output of ${env.operationId}`);
    release.set(env.operationId, () => resolve({ content: [{ type: "text", text: "done" }], structuredContent: {} }));
    _c.signal.addEventListener("abort", () => reject(new ProtocolError("Cancelled", "cancelled")), { once: true });
  }),
};
afterAll(() => { delete CATALOG["cancel_probe"]; });

let host: WorkspaceHost;
let seq = 0;
const call = async (method: string, payload: Record<string, unknown>) => parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`q${++seq}`, method, payload, { windowInstanceId: "w", proof: PAIR })))).frame);
const exec = (operationId: string, generation = 1) => call("exec", { requestId: `r-${operationId}`, operationId, callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation, tool: "cancel_probe", category: "read", args: {}, deadlineUnixMs: Date.now() + 60_000 });
const cancel = async (operationId: unknown, generation: unknown) => (await call("cancel", { operationId, generation })).payload;
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(async () => {
  release.clear();
  host = new WorkspaceHost({ identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, home: undefined, now: () => Date.now() });
  await call("hello", {});
  await call("lease.set", { generation: 1, workspaceIdentity: "ws" });
});

describe("host.tail", () => {
  it("shows what a running call printed, and nothing for another generation or a finished call", async () => {
    const tail = async (operationId: string, generation: number) => (await call("tail", { operationId, generation })).payload;
    const a = exec("op-a");
    await settle();
    expect(await tail("op-a", 1)).toEqual({ tail: "output of op-a" });
    expect(await tail("op-a", 2)).toEqual({});
    expect(await tail("nope", 1)).toEqual({});
    release.get("op-a")!();
    await a;
    expect(await tail("op-a", 1)).toEqual({});
  });
});

describe("host.cancel", () => {
  it("aborts only the named call, which settles as Cancelled", async () => {
    const a = exec("op-a");
    const b = exec("op-b");
    await settle();
    expect(await cancel("op-a", 1)).toEqual({ cancelRequested: true });
    expect((await a).error?.code).toBe("Cancelled");
    release.get("op-b")!();
    expect((await b).error).toBeUndefined();
  });

  it("does nothing for a wrong generation or an unknown id", async () => {
    const a = exec("op-a");
    await settle();
    expect(await cancel("op-a", 2)).toEqual({ cancelRequested: false });
    expect(await cancel("nope", 1)).toEqual({ cancelRequested: false });
    release.get("op-a")!();
    expect((await a).error).toBeUndefined();
  });

  it("is idempotent, and a late cancel after completion is a no-op", async () => {
    const a = exec("op-a");
    await settle();
    expect(await cancel("op-a", 1)).toEqual({ cancelRequested: true });
    expect(await cancel("op-a", 1)).toEqual({ cancelRequested: false });
    await a;
    expect(await cancel("op-a", 1)).toEqual({ cancelRequested: false });
    const done = exec("op-c");
    await settle();
    release.get("op-c")!();
    await done;
    expect(await cancel("op-c", 1)).toEqual({ cancelRequested: false });
  });

  it("refuses malformed requests and unpaired callers", async () => {
    expect((await call("cancel", { operationId: 5, generation: 1 })).error?.code).toBe("InvalidRequest");
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest("z", "cancel", { operationId: "x", generation: 1 }, { windowInstanceId: "w", proof: "f".repeat(64) })))).frame);
    expect(r.error?.message).toContain("claimed by another caller");
  });
});
