// `inspect.subject` returns the complete reviewed text; only a subject beyond the approval page's limit is cut, and says so.
import { beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeEnvelope, makeRequest, parseEnvelope, type ExecutionEnvelope } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { WorkspaceHost } from "../src/workspace/host.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { MAX_SUBJECT_BYTES } from "../src/ui/approval-detail.js";
import { fakeEditor } from "./support/fake-editor.js";

const PAIR = "0123456789abcdef".repeat(4);
const ID = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION };
const FACTS = { remoteName: null, platform: "win32", arch: "x64", isTrusted: () => true, workspaceFolderCount: () => 0, workspaceRoots: () => [] };

// A tool that stores a proposal with a diff of the requested size in the host's own store.
CATALOG["subject_probe"] = {
  category: "read",
  run: async (a: Record<string, unknown>, c: ToolCtx, env: ExecutionEnvelope) => {
    const diff = "+" + "x".repeat(Number(a["size"])) + "\n";
    const p = c.proposals.create(env, "test", [{ uri: "file:///nowhere/a.txt", edits: [], rel: "a.txt", root: 0, revision: "r", diff, newRevision: "n" }]);
    return { content: [{ type: "text", text: p.id }], structuredContent: { id: p.id } };
  },
};

let host: WorkspaceHost;
let seq = 0;
const call = async (method: string, payload: Record<string, unknown>) => parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`q${++seq}`, method, payload, { windowInstanceId: "w", proof: PAIR })))).frame);
const store = async (size: number): Promise<string> => {
  const r = await call("exec", { requestId: "r", operationId: `o${seq}`, callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool: "subject_probe", category: "read", args: { size }, deadlineUnixMs: Date.now() + 60_000 });
  return (r.payload["structuredContent"] as { id: string }).id;
};

beforeEach(async () => {
  host = new WorkspaceHost({ identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, now: () => Date.now() });
  await call("hello", {});
  await call("lease.set", { generation: 1, workspaceIdentity: "ws" });
});

describe("inspect.subject", () => {
  it("returns a diff past 4000 characters whole, with truncated false", async () => {
    const id = await store(30_000);
    const r = (await call("inspect.subject", { kind: "proposal", id })).payload;
    expect(r).toMatchObject({ kind: "proposal", id, truncated: false });
    expect((r["text"] as string).includes("x".repeat(30_000))).toBe(true);
    expect(r["text"]).not.toContain("shortened");
  });

  it("cuts only a subject over the display limit and flags it", async () => {
    const id = await store(MAX_SUBJECT_BYTES + 5000);
    const r = (await call("inspect.subject", { kind: "proposal", id })).payload;
    expect(r["truncated"]).toBe(true);
    expect(Buffer.byteLength(r["text"] as string, "utf8")).toBeLessThanOrEqual(MAX_SUBJECT_BYTES);
    expect((r["text"] as string).length).toBeGreaterThan(MAX_SUBJECT_BYTES - 10);
  });

  it("keeps the stale flag (the file cannot be read here, so the proposal is stale)", async () => {
    const id = await store(10);
    expect((await call("inspect.subject", { kind: "proposal", id })).payload).toMatchObject({ stale: true, truncated: false });
  });

  it("refuses an unknown id as InvalidRequest", async () => {
    expect((await call("inspect.subject", { kind: "proposal", id: "prop-gone" })).error?.code).toBe("InvalidRequest");
    expect((await call("inspect.subject", { kind: "plan", id: "plan-gone" })).error?.code).toBe("InvalidRequest");
  });
});
