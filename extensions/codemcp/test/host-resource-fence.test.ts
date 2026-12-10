// A resource read spans awaits in its backing tool. If the activation changes meanwhile, what it read must not be returned.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeEnvelope, makeRequest, parseEnvelope } from "@codemcp/protocol";
import { CATALOG } from "../src/workspace/catalog.js";
import { WorkspaceHost } from "../src/workspace/host.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { fakeEditor } from "./support/fake-editor.js";

const PAIR = "0123456789abcdef".repeat(4);
const ID = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION };
const FACTS = { remoteName: null, platform: "win32", arch: "x64", isTrusted: () => true, workspaceFolderCount: () => 0, workspaceRoots: () => [] };

const original = CATALOG["git_status"]!;
let releaseStatus: (() => void) | undefined;
CATALOG["git_status"] = {
  category: "read",
  run: () => new Promise((resolve) => {
    releaseStatus = () => resolve({ content: [{ type: "text", text: "clean" }], structuredContent: { branch: "main" } });
  }),
};
afterAll(() => { CATALOG["git_status"] = original; });

let host: WorkspaceHost;
let seq = 0;
const call = async (method: string, payload: Record<string, unknown>) => parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`q${++seq}`, method, payload, { windowInstanceId: "w", proof: PAIR })))).frame);
const exec = (tool: string, args: Record<string, unknown>, generation = 1) => call("exec", { requestId: `r${++seq}`, operationId: `o${seq}`, callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation, tool, category: "read", args, deadlineUnixMs: Date.now() + 60_000 });
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(async () => {
  releaseStatus = undefined;
  host = new WorkspaceHost({ identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, now: () => Date.now() });
  await call("hello", {});
  await call("lease.set", { generation: 1, workspaceIdentity: "ws" });
});

describe("resource_read and the activation", () => {
  it("returns what it read while the activation holds", async () => {
    const r = exec("resource_read", { uri: "codemcp://git/status" });
    await settle();
    releaseStatus!();
    const out = await r;
    expect(out.error).toBeUndefined();
    expect((out.payload as { structuredContent: { mimeType: string } }).structuredContent.mimeType).toBe("application/json");
  });

  it("refuses to return it when the workspace was handed off during the read", async () => {
    const r = exec("resource_read", { uri: "codemcp://git/status" });
    await settle();
    await call("lease.set", { generation: 2, workspaceIdentity: "ws" });
    releaseStatus!();
    const out = await r;
    expect(out.error?.code).toBe("WorkspaceChanged");
    expect(JSON.stringify(out)).not.toContain("main");
  });

  it("never lets a reference reach a tool outside the read list even when the host would run it", async () => {
    const out = await exec("resource_read", { uri: "codemcp://processes/p1/kill" });
    expect(out.error?.code).toBe("InvalidRequest");
  });
});
