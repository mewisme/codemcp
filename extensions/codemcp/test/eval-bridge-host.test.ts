// The capability bridge through a REAL WorkspaceHost: a call of an eval cell reaches the host as a child envelope of the running
// eval call, is journalled and attributed like a direct call (the editor adapter writes it), while a file the cell writes with its
// own language (`open()`, `Bun.write`) is never attributed to anybody. The gateway is a labelled double that builds the child
// envelope the way the gateway does (the parent's principal, window, workspace and generation).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, encodeEnvelope, makeRequest, parseEnvelope, type ExecutionEnvelope, type WorkspaceRoot } from "@codemcp/protocol";
import { WorkspaceHost } from "../src/workspace/host.js";
import { loadNative } from "../src/workspace/native.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { createEvalHost } from "../src/workspace/eval/index.js";
import type { EvalManager } from "../src/workspace/eval/manager.js";
import { BUN_PATH, WORKER_PATH } from "./support/bun-eval.js";
import { fakeEditor, uriOf } from "./support/fake-editor.js";
import { RUNNER } from "./support/eval-python.js";
import { createBunBackend } from "../src/workspace/eval/bun/index.js";
import { createPythonBackend } from "../src/workspace/eval/python/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const native = loadNative(resolve(here, ".."), join(tmpdir(), "cm-brghost-native-stage"), { componentVersion: (createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION }, { load: (f) => createRequire(import.meta.url)(f) as unknown, platform: process.platform, arch: process.arch });
const PAIR = "0123456789abcdef".repeat(4);
const ID = { componentVersion: (createRequire(import.meta.url)(resolve(here, "..", "package.json")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION };
const CATEGORY: Record<string, ExecutionEnvelope["category"]> = { read_file: "read", write_file: "write", edit_file: "write", changes_list: "read", eval: "execute" };
const T = 90_000;

let base: string;
let work: string;
let roots: WorkspaceRoot[];
let seq = 0;
const open = new Map<string, { text: string; dirty: boolean; version: number }>();
let manager: EvalManager;
let host: WorkspaceHost;
/** The eval envelope the gateway double is "running" calls for. */
let parent: ExecutionEnvelope | undefined;
const childResults: { tool: string; ok: boolean; code?: string }[] = [];
/** When set, the double first tries these forged children of the running eval (they must be refused by the host). */
let forged: Partial<ExecutionEnvelope>[] = [];

const call = async (method: string, payload: Record<string, unknown>) => parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`q${++seq}`, method, payload, { windowInstanceId: "w", proof: PAIR })))).frame);

function child(p: ExecutionEnvelope, tool: string, args: Record<string, unknown>, over: Partial<ExecutionEnvelope> = {}): ExecutionEnvelope {
  return { requestId: `r${++seq}`, operationId: `op-child-${seq}`, callerId: p.callerId, windowInstanceId: p.windowInstanceId, workspaceIdentity: p.workspaceIdentity, activationGeneration: p.activationGeneration, tool, category: CATEGORY[tool] ?? "read", args, deadlineUnixMs: Date.now() + 60_000, parentOperationId: p.operationId, ...over };
}

const bunPath = BUN_PATH;

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "cm-brghost-"));
  work = join(base, "work");
  mkdirSync(work);
  const git = (...a: string[]): string => execFileSync("git", a, { cwd: work, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(work, "seed.txt"), "seed\n");
  git("add", "seed.txt");
  git("commit", "-q", "-m", "seed");
  roots = [{ name: "r0", uri: uriOf(work), scheme: "file", authority: "", index: 0 }];
  manager = createEvalHost({
    storageDir: join(base, "eval"),
    extensionDir: base,
    workspaceRoots: () => [work],
    backends: {
      python: createPythonBackend({ runnerPath: RUNNER, workspaceRoots: () => [work], interruptGraceMs: 1000 }),
      ...(bunPath ? { bun: createBunBackend({ resolveBun: () => Promise.resolve({ ok: true, path: bunPath, version: "test" }), workerPath: WORKER_PATH, graceMs: 800 }) } : {}),
    },
  });
  host = new WorkspaceHost({ identity: ID, native, facts: { remoteName: null, platform: process.platform, arch: process.arch, isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => roots }, files: nodeFileAccess(open), editor: fakeEditor(open), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, scratch: join(base, "scratch"), now: () => Date.now(), eval: manager });
  host.attachGateway({
    async request(method, payload) {
      if (method === "eval.toolList") return { tools: [{ name: "read_file", category: "read", description: "Read" }, { name: "write_file", category: "write", description: "Write" }] };
      if (method === "eval.toolCancel") return { cancelled: true };
      const p = parent!;
      for (const f of forged) {
        const r = await call("exec", child(p, "read_file", { path: "a.txt" }, f) as unknown as Record<string, unknown>);
        childResults.push({ tool: `forged:${JSON.stringify(f)}`, ok: r.error === undefined, ...(r.error ? { code: r.error.code } : {}) });
      }
      const env = child(p, String(payload["tool"]), payload["args"] as Record<string, unknown>);
      const r = await call("exec", env as unknown as Record<string, unknown>);
      childResults.push({ tool: env.tool, ok: r.error === undefined, ...(r.error ? { code: r.error.code } : {}) });
      if (r.error) throw new ProtocolError(r.error.code, r.error.message);
      return r.payload;
    },
  });
  await call("hello", {});
  await call("lease.set", { generation: 1, workspaceIdentity: "ws" });
}, T);
afterAll(async () => {
  await manager.dispose();
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}, T);

const evalEnv = (callerId: string, code: string, language: "py" | "js"): ExecutionEnvelope => ({ requestId: `r${++seq}`, operationId: `op-eval-${seq}`, callerId, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool: "execute", category: "execute", args: { language, code, sessionId: `s${seq}` }, deadlineUnixMs: Date.now() + 80_000 });
const runEval = async (env: ExecutionEnvelope) => {
  parent = env;
  return call("exec", env as unknown as Record<string, unknown>);
};
const sc = (r: Awaited<ReturnType<typeof call>>): Record<string, unknown> => (r.payload as { structuredContent: Record<string, unknown> }).structuredContent;
const draftFiles = async (caller: string) => {
  const env: ExecutionEnvelope = { requestId: `r${++seq}`, operationId: `op-dr-${seq}`, callerId: caller, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool: "git_draft", category: "read", args: {}, deadlineUnixMs: Date.now() + 60_000 };
  const r = await call("exec", env as unknown as Record<string, unknown>);
  expect(r.error, JSON.stringify(r.error)).toBeUndefined();
  return sc(r)["files"] as { path: string; attribution: string; selected: boolean }[];
};
const changes = async (caller: string) => {
  const env: ExecutionEnvelope = { requestId: `r${++seq}`, operationId: `op-ch-${seq}`, callerId: caller, windowInstanceId: "w", workspaceIdentity: "ws", activationGeneration: 1, tool: "changes_list", category: "read", args: {}, deadlineUnixMs: Date.now() + 60_000 };
  return sc(await call("exec", env as unknown as Record<string, unknown>))["changes"] as { tool: string; evidence: string; files: { path: string }[] }[];
};

const CELLS = [
  { language: "py" as const, skip: false, code: (tag: string) => `await tool.write_file(path='bridged-${tag}.txt', content='from the bridge\\n')\nopen('direct-${tag}.txt', 'w').write('from python itself\\n')\nprint('done')` },
  { language: "js" as const, skip: !BUN_PATH, code: (tag: string) => `await tool.write_file({ path: 'bridged-${tag}.txt', content: 'from the bridge\\n' });\nawait Bun.write('direct-${tag}.txt', 'from bun itself\\n');\nconsole.log('done');` },
];

for (const c of CELLS) {
  describe.skipIf(c.skip)(`${c.language === "py" ? "Python" : "Bun"} cell through a real workspace host`, () => {
    it("attributes the file written through tool.write_file to the principal and leaves the file the cell wrote itself unattributed", async () => {
      const tag = c.language;
      const env = evalEnv("alice", c.code(tag), c.language);
      const r = await runEval(env);
      expect(r.error, JSON.stringify(r.error)).toBeUndefined();
      expect((sc(r) as { state: string }).state).toBe("completed");
      expect(readFileSync(join(work, `bridged-${tag}.txt`), "utf8")).toBe("from the bridge\n");
      expect(readFileSync(join(work, `direct-${tag}.txt`), "utf8")).toContain("itself");
      const mine = await changes("alice");
      const bridged = mine.find((x) => x.tool === "write_file" && x.files.some((f) => f.path === `bridged-${tag}.txt`));
      expect(bridged, JSON.stringify(mine)).toMatchObject({ evidence: "verified" });
      expect(JSON.stringify(mine)).not.toContain(`direct-${tag}.txt`);
      // The eval call itself is an observation that claims no file; another caller sees none of it.
      const recent = ((await call("inspect.changes", {})).payload as { recent: { tool: string; evidence: string; files: unknown[] }[] }).recent;
      expect(recent.find((x) => x.tool === "execute")).toMatchObject({ evidence: "observed", files: [] });
      expect(await changes("bob")).toEqual([]);
      // git_draft: the file written through the bridge is the caller's own edit; the file the script wrote itself is not claimed.
      const files = await draftFiles("alice");
      expect(files.find((f) => f.path === `bridged-${tag}.txt`), JSON.stringify(files)).toMatchObject({ attribution: "own" });
      const direct = files.find((f) => f.path === `direct-${tag}.txt`);
      expect(direct?.attribution, JSON.stringify(files)).not.toBe("own");
      expect((await draftFiles("bob")).find((f) => f.path === `bridged-${tag}.txt`)?.attribution).not.toBe("own");
      expect(childResults.at(-1)).toMatchObject({ tool: "write_file", ok: true });
    }, T);

    it("refuses a call that claims an eval call it does not belong to, and a call whose parent has ended", async () => {
      forged = [{ callerId: "mallory" }, { operationId: "op-forged-ok", parentOperationId: "op-nobody" }, { agentId: "agent-x", attemptGeneration: 1 }];
      const env = evalEnv("alice", c.language === "py" ? "r = await tool.read_file(path='a.txt')\nprint(r.text)" : "const r = await tool.read_file({ path: 'a.txt' });\nconsole.log(r.text);", c.language);
      writeFileSync(join(work, "a.txt"), "hello\n");
      const before = childResults.length;
      const r = await runEval(env);
      forged = [];
      expect((sc(r) as { stdout: string }).stdout).toBe("hello\n\n");
      const fakes = childResults.slice(before).filter((x) => x.tool.startsWith("forged:"));
      expect(fakes).toHaveLength(3);
      for (const f of fakes) expect(f, f.tool).toMatchObject({ ok: false, code: "Cancelled" });
      // The eval call has ended: its id is no parent any more.
      const late = await call("exec", child(env, "read_file", { path: "a.txt" }) as unknown as Record<string, unknown>);
      expect(late.error?.code).toBe("Cancelled");
    }, T);
  });
}
