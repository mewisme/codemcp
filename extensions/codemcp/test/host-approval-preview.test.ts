// `inspect.approvalPreview`: what the approval page cannot know itself, answered by the host that will run the call.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeEnvelope, makeRequest, parseEnvelope, type ExecutionEnvelope } from "@codemcp/protocol";
import { CATALOG, type ToolCtx } from "../src/workspace/catalog.js";
import { WorkspaceHost } from "../src/workspace/host.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { revisionOf } from "../src/workspace/files.js";
import { commandShell } from "../src/workspace/runner.js";
import { fakeEditor } from "./support/fake-editor.js";

const PAIR = "0123456789abcdef".repeat(4);
const ID = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION };
const FACTS = { remoteName: null, platform: "win32", arch: "x64", isTrusted: () => true, workspaceFolderCount: () => 0, workspaceRoots: () => [] };
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

let dir: string;
let host: WorkspaceHost;
let seq = 0;

// A tool that stores a proposal for the files named in its arguments, built the way `edit.ts` builds them.
CATALOG["preview_probe"] = {
  category: "read",
  run: async (a: Record<string, unknown>, c: ToolCtx, env: ExecutionEnvelope) => {
    const files = (a["files"] as { name: string; text: string; start: number; end: number; newText: string }[]).map((f) => {
      const after = f.text.slice(0, f.start) + f.newText + f.text.slice(f.end);
      return { uri: pathToFileURL(join(dir, f.name)).href, edits: [{ start: f.start, end: f.end, newText: f.newText }], rel: f.name, root: 0, revision: revisionOf(bytes(f.text)), diff: `--- ${f.name}\n`, newRevision: revisionOf(bytes(after)) };
    });
    const p = c.proposals.create(env, "test", files);
    return { content: [{ type: "text", text: p.id }], structuredContent: { id: p.id } };
  },
};

const call = async (method: string, payload: Record<string, unknown>) => parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`q${++seq}`, method, payload, { windowInstanceId: "w", proof: PAIR })))).frame);
const store = async (files: { name: string; text: string; start: number; end: number; newText: string }[]): Promise<string> => {
  for (const f of files) writeFileSync(join(dir, f.name), f.text);
  const r = await call("exec", { requestId: "r", operationId: `o${seq}`, callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool: "preview_probe", category: "read", args: { files }, deadlineUnixMs: Date.now() + 60_000 });
  return (r.payload["structuredContent"] as { id: string }).id;
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "cm-prev-"));
  host = new WorkspaceHost({
    identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: { ...FACTS, workspaceRoots: () => [{ index: 0, name: "w", uri: pathToFileURL(dir).href, scheme: "file", authority: "" }] },
    files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, now: () => Date.now(),
  });
  await call("hello", {});
  await call("lease.set", { generation: 1, workspaceIdentity: "ws" });
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("inspect.approvalPreview", () => {
  it("names the shell the host really starts commands with, from the same function the runner uses", async () => {
    const r = (await call("inspect.approvalPreview", { kind: "shell" })).payload;
    const s = commandShell();
    expect(r).toEqual({ shell: { family: s.family, name: s.name } });
    if (process.platform !== "win32") expect(s).toMatchObject({ exe: "/bin/sh", family: "posix" });
  });

  it("gives each file of a proposal as the exact before and after that apply would produce", async () => {
    const id = await store([
      { name: "a.txt", text: "hello world\n", start: 6, end: 11, newText: "there" },
      { name: "b.txt", text: "x=1\ny=2\n", start: 0, end: 3, newText: "x=9" },
    ]);
    const r = (await call("inspect.approvalPreview", { kind: "proposal", id })).payload;
    expect(r["files"]).toEqual([
      { path: "a.txt", root: 0, before: "hello world\n", after: "hello there\n" },
      { path: "b.txt", root: 0, before: "x=1\ny=2\n", after: "x=9\ny=2\n" },
    ]);
  });

  it("offers no documents, and says why, when a file changed after the proposal was made", async () => {
    const id = await store([{ name: "a.txt", text: "hello world\n", start: 0, end: 5, newText: "bye" }]);
    writeFileSync(join(dir, "a.txt"), "changed behind its back\n");
    const r = (await call("inspect.approvalPreview", { kind: "proposal", id })).payload;
    expect(r["files"]).toEqual([]);
    expect(r["filesNote"]).toMatch(/changed since the proposal/);
  });

  it("offers no documents when the edits do not produce the result the proposal recorded", async () => {
    const id = await store([{ name: "a.txt", text: "abc\n", start: 0, end: 1, newText: "z" }]);
    // the stored result revision no longer matches what applying the edits gives: tamper with it through a second probe-made proposal
    const bad = await (async () => {
      const files = [{ uri: pathToFileURL(join(dir, "a.txt")).href, edits: [{ start: 0, end: 1, newText: "z" }], rel: "a.txt", root: 0, revision: revisionOf(bytes("abc\n")), diff: "d", newRevision: revisionOf(bytes("something else")) }];
      CATALOG["bad_probe"] = { category: "read", run: async (_a: Record<string, unknown>, c: ToolCtx, env: ExecutionEnvelope) => { const id = c.proposals.create(env, "t", files).id; return { content: [{ type: "text", text: id }], structuredContent: { id } }; } };
      const r = await call("exec", { requestId: "r2", operationId: "o-bad", callerId: "alice", windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool: "bad_probe", category: "read", args: {}, deadlineUnixMs: Date.now() + 60_000 });
      return (r.payload["content"] as { text: string }[])[0]!.text;
    })();
    expect(id).not.toBe(bad);
    const r = (await call("inspect.approvalPreview", { kind: "proposal", id: bad })).payload;
    expect(r["files"]).toEqual([]);
    expect(r["filesNote"]).toMatch(/could not be verified/);
  });

  it("refuses unknown ids, other kinds and malformed requests", async () => {
    for (const p of [{ kind: "proposal", id: "nope" }, { kind: "plan", id: "x" }, { kind: "proposal" }, { kind: "proposal", id: "a".repeat(200) }, {}, { kind: "shell2" }]) {
      const r = await call("inspect.approvalPreview", p);
      expect(r.error, JSON.stringify(p)).toBeDefined();
    }
  });
});
