/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC replies are inspected structurally in these tests */
// The capability bridge through the WHOLE chain: an MCP client calls `execute` on the real gateway binary; the real UI-side Coordination
// hands the call to a real WorkspaceHost whose EvalManager runs a REAL Python or Bun kernel; the cell's `tool.*` call travels
// kernel → host broker → this window's own gateway connection (`eval.toolCall`) → the gateway's one tool pipeline → approval → host.
// Substituted pieces: the VS Code command transport (direct call into the host), the editor's open-document map and the person
// (a scripted answer for each prompt). Nothing about the gateway's decisions is simulated.
const PAIR = "0123456789abcdef".repeat(4);
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, encodeEnvelope, makeRequest, parseEnvelope, type BuildIdentity, type ErrorCode } from "@codemcp/protocol";
import { Coordination } from "../../extensions/codemcp/src/ui/coordination.js";
import { resolveStateDir } from "../../extensions/codemcp/src/ui/endpoint.js";
import { GatewaySupervisor } from "../../extensions/codemcp/src/ui/supervisor.js";
import { createBunBackend } from "../../extensions/codemcp/src/workspace/eval/bun/index.js";
import { createEvalHost } from "../../extensions/codemcp/src/workspace/eval/index.js";
import { createPythonBackend } from "../../extensions/codemcp/src/workspace/eval/python/index.js";
import { nodeFileAccess } from "../../extensions/codemcp/src/workspace/files-node.js";
import { WorkspaceHost } from "../../extensions/codemcp/src/workspace/host.js";
import { BUN_PATH, WORKER_PATH } from "../../extensions/codemcp/test/support/bun-eval.js";
import { RUNNER } from "../../extensions/codemcp/test/support/eval-python.js";
import { fakeEditor } from "../../extensions/codemcp/test/support/fake-editor.js";

const here = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(here, "../../extensions/codemcp/bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
const ID: BuildIdentity = { componentVersion: (JSON.parse(readFileSync(resolve(here, "../../package.json"), "utf8")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION };
const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));
const MODERN = "2026-07-28";
const bunPath = BUN_PATH;

beforeAll(() => {
  if (!existsSync(BIN)) throw new Error("gateway binary missing: run `node scripts/build-native.mjs --debug`");
});

async function until(f: () => boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (f()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

type Decide = (p: any) => Promise<"allowOnce" | "allowSession" | "deny">;
interface Win {
  co: Coordination;
  dir: string;
  prompts: any[];
  withdrawn: string[];
  decide: { current: Decide };
}
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function window(env: NodeJS.ProcessEnv): Promise<Win> {
  const dir = mkdtempSync(join(tmpdir(), "cm-bridge-ws-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  writeFileSync(join(dir, "hello.txt"), "hello from the workspace\n");
  const open = new Map<string, { text: string; dirty: boolean; version: number }>();
  const storage = mkdtempSync(join(tmpdir(), "cm-bridge-store-"));
  cleanup.push(() => rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const evalHost = createEvalHost({
    storageDir: storage,
    extensionDir: storage,
    workspaceRoots: () => [dir],
    backends: {
      python: createPythonBackend({ runnerPath: RUNNER, workspaceRoots: () => [dir], interruptGraceMs: 1000 }),
      ...(bunPath ? { bun: createBunBackend({ resolveBun: () => Promise.resolve({ ok: true, path: bunPath, version: "test" }), workerPath: WORKER_PATH, graceMs: 800 }) } : {}),
    },
  });
  cleanup.push(() => evalHost.dispose());
  const host = new WorkspaceHost({
    identity: ID, native: { state: { state: "loaded", version: ID.componentVersion } }, now: () => Date.now(), files: nodeFileAccess(open), editor: fakeEditor(open), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, scratch: join(storage, "scratch"), eval: evalHost,
    facts: { remoteName: null, platform: process.platform, arch: process.arch, isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => [{ name: "bridge", uri: pathToFileURL(dir).toString(), scheme: "file", authority: "", index: 0 }] },
  });
  const id = "win-bridge";
  const callHost = async (method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`b-${Math.random().toString(36).slice(2)}`, method, payload, { proof: PAIR, windowInstanceId: id })))).frame);
    if (r.error) throw new ProtocolError(r.error.code as ErrorCode, r.error.message);
    return r.payload;
  };
  await host.handle(encodeEnvelope(makeRequest("hello", "hello", {}, { proof: PAIR, windowInstanceId: id })));
  const w: Win = { co: undefined as unknown as Coordination, dir, prompts: [], withdrawn: [], decide: { current: () => Promise.resolve("allowOnce") } };
  w.co = new Coordination({
    windowInstanceId: id, editor: "test", environment: () => "local", label: () => "bridge", folders: () => [{ scheme: "file", authority: "", path: decodeURIComponent(pathToFileURL(dir).pathname) }], bridgeCall: (m, p) => callHost(m, p),
    approve: async (p: any) => {
      w.prompts.push(p);
      const decision = await w.decide.current(p);
      return { approvalId: p.approvalId, fingerprint: p.fingerprint, decision };
    },
    withdraw: (approvalId) => {
      w.withdrawn.push(approvalId);
      return true;
    },
    log: () => undefined,
  });
  // The same wiring the extension does at start-up: the host's cells reach the gateway over this window's own connection.
  host.attachGateway({ request: (m, p, t) => w.co.request(m, p, t) });
  const sup = new GatewaySupervisor({ stateDir: () => resolveStateDir(BIN, env), gatewayBinary: BIN, identity: ID, windowInstanceId: id, editor: "test", env, sleep: (ms) => sleep(Math.min(ms, 60)) });
  let attached: Promise<void> | undefined;
  sup.onAttached((c) => {
    attached = w.co.attach(c, c.helloInfo.snapshot);
    void attached.catch(() => undefined);
  });
  await sup.start();
  if (!attached) throw new Error("gateway did not attach");
  await attached;
  await w.co.setHostConnected(true);
  await until(() => w.co.view().state !== "unknown", "initial snapshot");
  cleanup.push(() => sup.stop());
  await w.co.activate();
  await until(() => w.co.view().role === "holder", "the window to hold the lease");
  return w;
}

function setup(mode: "direct" | "code" = "direct"): { env: NodeJS.ProcessEnv; state: string } {
  const state = mkdtempSync(join(tmpdir(), "cm-bridge-state-"));
  cleanup.push(() => rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { state, env: { ...process.env, CODEMCP_STATE_DIR: state, CODEMCP_LOCAL_HTTP: "1", CODEMCP_MCP_MODE: mode, CODEMCP_TRANSFER_DEADLINE_MS: "800" } };
}

async function rpc(state: string, name: string, args: Record<string, unknown>): Promise<any> {
  const ep = JSON.parse(readFileSync(join(state, "mcp-endpoint.json"), "utf8")) as { url: string; token: string };
  const res = await fetch(ep.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ep.token}`, "mcp-protocol-version": MODERN, "mcp-method": "tools/call", "mcp-name": name },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }),
  });
  return ((await res.json()) as any).result;
}

const CELLS = [
  {
    language: "py" as const,
    skip: false,
    code: "r = await tool.read_file(path='hello.txt')\nprint('read:', r.text.strip())\nawait tool.write_file(path='made.txt', content='written by a cell\\n')\nprint('wrote')\ntry:\n    await tool.run_command(command='echo nope')\nexcept ToolError as e:\n    print('command', e.code)\ntry:\n    await tool.execute(language='py', code='1')\nexcept ToolError as e:\n    print('execute', e.code)",
    loop: "import itertools\nfor i in itertools.count():\n    await tool.write_file(path='loop-%d.txt' % i, content='x', overwrite=True)",
  },
  {
    language: "js" as const,
    skip: !bunPath,
    code: "const r = await tool.read_file({ path: 'hello.txt' });\nconsole.log('read:', r.text.trim());\nawait tool.write_file({ path: 'made.txt', content: 'written by a cell\\n' });\nconsole.log('wrote');\ntry { await tool.run_command({ command: 'echo nope' }); } catch (e) { console.log('command', e.code); }\ntry { await tool.execute({ language: 'py', code: '1' }); } catch (e) { console.log('execute', e.code); }",
    loop: "for (let i = 0; ; i++) await tool.write_file({ path: `loop-${i}.txt`, content: 'x', overwrite: true });",
  },
];

for (const c of CELLS) {
  describe.skipIf(c.skip)(`a ${c.language === "py" ? "Python" : "Bun"} cell calls tools through the real gateway`, () => {
    it("asks for each nested call on its own, attributes it to the eval operation and never lets the eval approval cover it", { timeout: 120_000, retry: process.env["CI"] ? 1 : 0 }, async () => {
      const { env, state } = setup();
      const w = await window(env);
      w.decide.current = (p) => Promise.resolve(p.tool === "run_command" ? "deny" : "allowOnce");
      const out = await rpc(state, "execute", { language: c.language, code: c.code, sessionId: "e2e" });
      expect(out.isError, JSON.stringify(out)).toBe(false);
      expect(out.structuredContent.state, JSON.stringify(out.structuredContent)).toBe("completed");
      const lines = out.structuredContent.stdout.trim().split("\n");
      expect(lines).toEqual(["read: hello from the workspace", "wrote", "command ApprovalDenied", "execute InvalidRequest"]);
      expect(readFileSync(join(w.dir, "made.txt"), "utf8")).toBe("written by a cell\n");
      // One prompt for the eval call, one for the write and one for the command: none covers another.
      expect(w.prompts.map((p) => p.tool)).toEqual(["execute", "write_file", "run_command"]);
      const evalOp = w.prompts[0].operationId as string;
      expect(w.prompts[1].parentOperationId).toBe(evalOp);
      expect(w.prompts[1].summary[0]).toContain("execute cell");
      expect(w.prompts[2].parentOperationId).toBe(evalOp);
      const audit = (await w.co.request("audit.list", { limit: 50 }))["events"] as any[];
      const byTool = (t: string): any => audit.find((e) => e.tool === t);
      expect(byTool("write_file")).toMatchObject({ approval: "once", outcome: "ok", parentOperationId: evalOp });
      expect(byTool("run_command")).toMatchObject({ outcome: "ApprovalDenied", parentOperationId: evalOp });
      expect(byTool("read_file")).toMatchObject({ approval: "none", parentOperationId: evalOp });
      expect(byTool("execute")).toMatchObject({ outcome: "ok" });
      expect(audit.filter((e) => e.tool === "execute")).toHaveLength(1); // the refused nested eval never became an operation
      // The audit keeps facts about calls, never what they carried: not the cell's source and not the content a nested call wrote.
      expect(JSON.stringify(audit)).not.toContain("written by a cell");
      expect(JSON.stringify(audit)).not.toContain("hello from the workspace");
      // Operations shows the nested calls as the children of the eval call.
      const got = await w.co.request("operations.get", { id: evalOp });
      expect((got["children"] as any[]).map((k) => k.tool).sort()).toEqual(expect.arrayContaining(["read_file", "write_file"]));
    });

    it("follows Full Control exactly like a direct call: no prompt, the mode named in the audit", async () => {
      const { env, state } = setup();
      const w = await window(env);
      await w.co.request("policy.set", { mode: "full_control", confirmed: true });
      const out = await rpc(state, "execute", { language: c.language, code: c.code, sessionId: "e2e" });
      expect(out.structuredContent.state, JSON.stringify(out.structuredContent)).toBe("completed");
      // The command ran this time: no ApprovalDenied line, only the refused recursion is reported.
      expect(out.structuredContent.stdout.trim().split("\n")).toEqual(["read: hello from the workspace", "wrote", "execute InvalidRequest"]);
      expect(w.prompts).toEqual([]);
      const audit = (await w.co.request("audit.list", { limit: 50 }))["events"] as any[];
      expect(audit.find((e) => e.tool === "write_file")).toMatchObject({ approval: "auto", mode: "full_control" });
    }, 120_000);

    it("stops a call that waits for the person when the eval operation is stopped: the prompt is withdrawn, nothing runs, no worker stays", async () => {
      const { env, state } = setup();
      const w = await window(env);
      // The person never answers the write's prompt.
      w.decide.current = (p) => (p.tool === "write_file" ? new Promise(() => undefined) : Promise.resolve("allowOnce"));
      const running = rpc(state, "execute", { language: c.language, code: c.loop, sessionId: "e2e" });
      await until(() => w.prompts.some((p) => p.tool === "write_file"), "the nested write to ask");
      const list = await w.co.request("operations.list", { kind: "call" });
      const evalRow = (list["items"] as any[]).find((i) => i.tool === "execute" && i.state === "running");
      expect(evalRow, JSON.stringify(list)).toBeDefined();
      const stop = await w.co.request("operations.stop", { id: evalRow.id });
      expect(stop["state"]).toBeDefined();
      const out = await running;
      expect(out.structuredContent.state, JSON.stringify(out)).toBe("cancelled");
      const asked = w.prompts.find((p) => p.tool === "write_file").approvalId as string;
      await until(() => w.withdrawn.includes(asked), "the prompt to be withdrawn");
      expect(existsSync(join(w.dir, "loop-0.txt"))).toBe(false);
      const blockers = await w.co.request("operations.blockers", {});
      expect(blockers["canDeactivate"], JSON.stringify(blockers)).toBe(true);
    }, 120_000);
  });
}

async function method(state: string, name: string, params: Record<string, unknown>): Promise<any> {
  const ep = JSON.parse(readFileSync(join(state, "mcp-endpoint.json"), "utf8")) as { url: string; token: string };
  const res = await fetch(ep.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ep.token}`, "mcp-protocol-version": MODERN, "mcp-method": name },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } } }),
  });
  return ((await res.json()) as any).result;
}

describe("code mode through the real gateway and kernels", () => {
  it("searches, calls one tool without a runtime, and runs persistent Python, JavaScript and TypeScript cells", { timeout: 180_000, retry: process.env["CI"] ? 1 : 0 }, async () => {
    const { env, state } = setup("code");
    const w = await window(env);
    const listed = await method(state, "tools/list", {});
    expect((listed.tools as any[]).map((t) => t.name)).toEqual(["search", "execute", "approval_wait"]);
    const found = await rpc(state, "search", { query: "read_file" });
    expect(found.structuredContent.results[0].inputSchema.required).toEqual(["path"]);
    const read = await rpc(state, "execute", { action: "call", tool: "read_file", args: { path: "hello.txt" } });
    expect(read.content[0].text).toContain("hello from the workspace");
    const call = async (tool: string, args: Record<string, unknown>): Promise<any> => (await rpc(state, "execute", { action: "call", tool, args })).structuredContent;
    expect((await call("execute_sessions", {})).sessions).toEqual([]);

    const cells: [string, string, string][] = [["py", "n = len((await tool.read_file(path='hello.txt')).text.split())", "print(n)"]];
    if (bunPath) cells.push(["js", "globalThis.n = (await tool.read_file({ path: 'hello.txt' })).text.trim().split(' ').length;", "console.log(n)"], ["ts", "const m: number = (await tool.read_file({ path: 'hello.txt' })).text.trim().split(' ').length; globalThis.m = m;", "console.log(m)"]);
    for (const [language, define, use] of cells) {
      const first = await rpc(state, "execute", { action: "run", language, code: define, sessionId: `cm-${language}` });
      expect(first.structuredContent.state, JSON.stringify(first)).toBe("completed");
      const second = await rpc(state, "execute", { language, code: use, sessionId: `cm-${language}` });
      expect(second.structuredContent.stdout.trim(), JSON.stringify(second)).toBe("4");
    }
    expect((await call("execute_sessions", {})).sessions.length).toBeGreaterThan(0);
    const reset = await rpc(state, "execute", { action: "call", tool: "execute_reset", args: { language: "py", sessionId: "cm-py" } });
    expect(reset.isError, JSON.stringify(reset)).toBe(false);
    const gone = await rpc(state, "execute", { language: "py", code: "print(n)", sessionId: "cm-py" });
    expect(JSON.stringify(gone.structuredContent)).toContain("NameError");
    expect(w.prompts.every((p) => p.tool === "execute" || p.tool === "execute_reset")).toBe(true);
  });
});
