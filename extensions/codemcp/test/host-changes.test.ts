// The change journal, artifacts and the user's inspection views through a real WorkspaceHost: the envelope's principal is the
// only author, the journal dies with the activation, and no MCP caller can reach the user views.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeEnvelope, makeRequest, parseEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { WorkspaceHost } from "../src/workspace/host.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";

const PAIR = "0123456789abcdef".repeat(4);
const ID = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION };
let base: string;
let work: string;
let roots: WorkspaceRoot[];
let host: WorkspaceHost;
let seq = 0;
const open = new Map<string, { text: string; dirty: boolean; version: number }>();

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "cm-hostchg-"));
  work = join(base, "work");
  mkdirSync(work);
  roots = [{ name: "r0", uri: uriOf(work), scheme: "file", authority: "", index: 0 }];
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

let trusted = true;
const call = async (method: string, payload: Record<string, unknown>, windowInstanceId = "w") => parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`q${++seq}`, method, payload, { windowInstanceId, proof: PAIR })))).frame);
const exec = (tool: string, caller: string, args: Record<string, unknown>, generation = 1, extra: Record<string, unknown> = {}) =>
  call("exec", { requestId: `r${++seq}`, operationId: `op-${seq}`, callerId: caller, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: generation, tool, category: tool === "edit_file" ? "write" : tool === "run_command" ? "execute" : "read", args, deadlineUnixMs: Date.now() + 60_000, ...extra });
const sc = (r: Awaited<ReturnType<typeof exec>>): Record<string, unknown> => (r.payload as { structuredContent: Record<string, unknown> }).structuredContent;

beforeEach(async () => {
  trusted = true;
  open.clear();
  writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\n");
  host = new WorkspaceHost({ identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: { remoteName: null, platform: "win32", arch: "x64", isTrusted: () => trusted, workspaceFolderCount: () => 1, workspaceRoots: () => roots }, files: nodeFileAccess(open), editor: fakeEditor(open), memory: () => undefined, home: undefined, scratch: join(base, "scratch"), now: () => Date.now() });
  await call("hello", {});
  await call("lease.set", { generation: 1, workspaceIdentity: "ws" });
});

describe("recording through the host", () => {
  it("attributes an edit to the authenticated caller and shows it to that caller only", async () => {
    const e = await exec("edit_file", "alice", { path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }], save: true });
    expect(e.error).toBeUndefined();
    const mine = sc(await exec("changes_list", "alice", {}));
    expect(mine["count"]).toBe(1);
    expect((mine["changes"] as { evidence: string; tool: string }[])[0]).toMatchObject({ evidence: "verified", tool: "edit_file" });
    expect(sc(await exec("changes_list", "bob", {}))["count"]).toBe(0);
  });

  it("an agent id inside the arguments never becomes the author; only the envelope's attested fields count", async () => {
    await exec("edit_file", "alice", { path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }], save: true, agentId: "forged", attemptGeneration: 9 });
    const rec = (sc(await exec("changes_list", "alice", {}))["changes"] as { agent: unknown }[])[0]!;
    expect(rec.agent).toBeNull();
    await exec("edit_file", "alice", { path: "a.txt", edits: [{ oldText: "TWO", newText: "Two" }], save: true }, 1, { agentId: "ag-1", attemptGeneration: 2 });
    const all = sc(await exec("changes_list", "alice", {}))["changes"] as { agent: { agentId: string; attempt: number } | null }[];
    expect(all[0]!.agent).toEqual({ agentId: "ag-1", attempt: 2 });
  });

  it("drops the journal with the activation: a new generation starts empty and a late result cannot append to it", async () => {
    await exec("edit_file", "alice", { path: "a.txt", edits: [{ oldText: "two", newText: "TWO" }], save: true });
    await call("lease.set", { generation: 2, workspaceIdentity: "ws" });
    expect(sc(await exec("changes_list", "alice", {}, 2))["count"]).toBe(0);
    const stale = await exec("edit_file", "alice", { path: "a.txt", edits: [{ oldText: "one", newText: "ONE" }], save: true }, 1);
    expect(stale.error?.code).toBe("WorkspaceChanged");
    expect(sc(await exec("changes_list", "alice", {}, 2))["count"]).toBe(0);
  });

  it("records a command as an observation that claims no file", async () => {
    await exec("run_command", "alice", { command: "node -e 0" });
    const r = await call("inspect.changes", {});
    const recent = (r.payload as { recent: { tool: string; evidence: string; state: string; files: unknown[] }[] }).recent;
    expect(recent[0]).toMatchObject({ tool: "run_command", evidence: "observed", state: "process", files: [] });
  });
});

describe("the user's views", () => {
  it("inspect.changes lists every caller's edits without source text, and is refused in an untrusted workspace", async () => {
    await exec("edit_file", "alice", { path: "a.txt", edits: [{ oldText: "two", newText: "SECRET-BODY" }], save: true });
    const r = await call("inspect.changes", {});
    const text = JSON.stringify(r.payload);
    expect(text).toContain("a.txt");
    expect(text).not.toContain("SECRET-BODY");
    expect((r.payload as { trackedFiles: number }).trackedFiles).toBe(1);
    trusted = false;
    expect((await call("inspect.changes", {})).error).toMatchObject({ code: "UntrustedWorkspace" });
  });

  it("inspect.* needs the bound window", async () => {
    const r = await call("inspect.capabilities", {}, "someone-else");
    expect(r.error?.message).toContain("not bound");
  });

  it("inspect.capabilities says what is unavailable and why, never claiming a missing native module works", async () => {
    const r = await call("inspect.capabilities", {});
    const rows = (r.payload as { rows: { id: string; state: string; reason?: string }[] }).rows;
    const by = (id: string) => rows.find((x) => x.id === id)!;
    expect(by("host.native")).toMatchObject({ state: "unavailable" });
    for (const id of ["host.ast", "host.astCache", "host.vcs", "host.edit", "host.memory"]) expect(by(id), id).toMatchObject({ state: "unavailable" });
    expect(by("host.changes").state).toBe("available");
    expect(by("host.artifacts").state).toBe("available");
    expect(by("host.trust").state).toBe("available");
  });
});

describe("the Runtimes & Assets views through the host", () => {
  const status = { id: "bun", state: "ready", channel: "latest", installedVersions: [] };
  const fakeAssets = { status: (id: string) => Promise.resolve(id === "python" ? { ...status, id } : status), operations: () => [], cancel: () => false, ensure: () => Promise.resolve({}), reinstall: () => Promise.resolve({}), cleanup: () => Promise.resolve({ removed: [], freedBytes: 0, keptBytes: 0, warnings: [] }) };
  const fakeEval = { runtimes: () => Promise.resolve([{ runtime: "python", state: "unavailable", reason: "none found" }, { runtime: "bun", state: "ready", version: "1.4.5" }]), overview: (g: number) => (g === 1 ? [{ kernelId: "ek-0123456789abcdef", runtime: "bun", state: "ready", persistent: true, ageMs: 1, idleMs: 1, cellRunning: false, queued: 0 }] : []), stopResource: () => Promise.resolve({ state: "cancelled", cancel: "confirmed", confirmed: true }), resetAny: () => Promise.resolve({ found: false as const }), fence: () => Promise.resolve(), stats: () => ({ kernels: 0, ended: 0, tombstones: 0, unproven: 0 }), dispose: () => Promise.resolve() };
  const withRuntimes = async (): Promise<void> => {
    host = new WorkspaceHost({ identity: ID, native: { state: { state: "unavailable", reason: "r" } }, facts: { remoteName: "wsl", platform: "linux", arch: "x64", isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => roots }, files: nodeFileAccess(open), editor: fakeEditor(open), memory: () => undefined, home: undefined, now: () => Date.now(), assets: fakeAssets as never, eval: fakeEval as never, runtimeSettings: () => ({ settings: { autoDownload: true, updateCheckIntervalHours: 24, bun: { enabled: true, channel: "latest", tag: "" }, python: { enabled: true, interpreter: "" } }, problems: [] }) });
    await call("hello", {});
    await call("lease.set", { generation: 1, workspaceIdentity: "ws" });
  };

  it("inspect.runtimes answers with the host's facts only to the bound window", async () => {
    await withRuntimes();
    const r = await call("inspect.runtimes", {});
    expect(r.error).toBeUndefined();
    expect(r.payload).toMatchObject({ platform: "linux-x64", remote: "wsl", trusted: true, activation: true, kernels: [{ kernelId: "ek-0123456789abcdef" }], assets: [{ id: "bun", state: "ready" }, { id: "python" }] });
    expect((await call("inspect.runtimes", {}, "someone-else")).error?.message).toContain("not bound");
    expect((await call("runtimes.act", { action: "stopKernel", target: "ek-0123456789abcdef" }, "someone-else")).error?.message).toContain("not bound");
  });

  it("runtimes.act refuses a malformed or forged request and does what a valid one asks", async () => {
    await withRuntimes();
    expect((await call("runtimes.act", { action: "format", target: "bun" })).error?.code).toBe("InvalidRequest");
    expect((await call("runtimes.act", { action: "stopKernel", target: "../../etc" })).error?.code).toBe("InvalidRequest");
    expect((await call("runtimes.act", { action: "stopKernel", target: "ek-0123456789abcdef" })).payload).toEqual({ ok: true, code: "kernelStopped" });
    await call("lease.clear", {});
    expect((await call("runtimes.act", { action: "stopKernel", target: "ek-0123456789abcdef" })).payload).toEqual({ ok: false, code: "noActivation" });
  });

  it("a host without an Asset Manager says the capability is missing instead of inventing facts", async () => {
    expect((await call("inspect.runtimes", {})).error?.code).toBe("UnsupportedCapability");
    expect((await call("runtimes.act", { action: "retry", target: "bun" })).error?.code).toBe("UnsupportedCapability");
  });
});
