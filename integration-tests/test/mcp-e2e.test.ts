/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC replies are inspected structurally in these tests */
// MCP clients → real gateway binary (loopback HTTP) → real UI-side coordination → real WorkspaceHost → real files.
// Substituted pieces: the VS Code command transport (direct call into the host) and the editor's open-document map.
const PAIR = "0123456789abcdef".repeat(4);
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, encodeEnvelope, makeRequest, parseEnvelope, type BuildIdentity, type ErrorCode } from "@codemcp/protocol";
import { Coordination } from "../../extensions/codemcp/src/ui/coordination.js";
import { resolveStateDir } from "../../extensions/codemcp/src/ui/endpoint.js";
import { GatewaySupervisor } from "../../extensions/codemcp/src/ui/supervisor.js";
import { nodeFileAccess } from "../../extensions/codemcp/src/workspace/files-node.js";
import { fakeEditor } from "../../extensions/codemcp/test/support/fake-editor.js";
import { WorkspaceHost } from "../../extensions/codemcp/src/workspace/host.js";

const here = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(here, "../../extensions/codemcp/bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
const ID: BuildIdentity = { componentVersion: (JSON.parse(readFileSync(resolve(here, "../../package.json"), "utf8")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION };
const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));
const MODERN = "2026-07-28";

beforeAll(() => {
  if (!existsSync(BIN)) throw new Error("gateway binary missing: run `node scripts/build-native.mjs --debug`");
});

async function until(f: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await sleep(25); }
  throw new Error(`timed out waiting for ${what}`);
}

interface Win { id: string; sup: GatewaySupervisor; co: Coordination; open: Map<string, { text: string; dirty: boolean; version: number }>; dir: string }
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

function setup(): { env: NodeJS.ProcessEnv; state: string } {
  const state = mkdtempSync(join(tmpdir(), "cm-mcp-state-"));
  cleanup.push(() => rmSync(state, { recursive: true, force: true }));
  return { state, env: { ...process.env, CODEMCP_STATE_DIR: state, CODEMCP_LOCAL_HTTP: "1", CODEMCP_MCP_MODE: "direct", CODEMCP_TRANSFER_DEADLINE_MS: "800" } };
}

async function window(name: string, env: NodeJS.ProcessEnv, files: Record<string, string>): Promise<Win> {
  const dir = mkdtempSync(join(tmpdir(), `cm-ws-${name}-`));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    const p = join(dir, ...rel.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  const open = new Map<string, { text: string; dirty: boolean; version: number }>();
  const rootUri = pathToFileURL(dir).toString();
  const host = new WorkspaceHost({
    identity: ID, native: { state: { state: "loaded", version: ID.componentVersion } }, now: () => Date.now(), files: nodeFileAccess(open), editor: fakeEditor(open), memory: () => undefined, home: undefined,
    facts: { remoteName: null, platform: process.platform, arch: process.arch, isTrusted: () => true, workspaceFolderCount: () => 1,
      workspaceRoots: () => [{ name, uri: rootUri, scheme: "file", authority: "", index: 0 }] },
  });
  const id = `win-${name}`;
  const callHost = async (method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`b-${Math.random().toString(36).slice(2)}`, method, payload, { proof: PAIR, windowInstanceId: id })))).frame);
    if (r.error) throw new ProtocolError(r.error.code as ErrorCode, r.error.message);
    return r.payload;
  };
  await host.handle(encodeEnvelope(makeRequest("hello", "hello", {}, { proof: PAIR, windowInstanceId: id })));
  const co = new Coordination({
    windowInstanceId: id, editor: "test", environment: () => "local", label: () => name,
    folders: () => [{ scheme: "file", authority: "", path: decodeURIComponent(pathToFileURL(dir).pathname) }], bridgeCall: (m, p) => callHost(m, p), approve: () => Promise.reject(new Error("no approval UI in this test window")), log: () => undefined,
  });
  const sup = new GatewaySupervisor({ stateDir: () => resolveStateDir(BIN, env), gatewayBinary: BIN, identity: ID, windowInstanceId: id, editor: "test", env, sleep: (ms) => sleep(Math.min(ms, 60)) });
  sup.onAttached((c) => void co.attach(c, c.helloInfo.snapshot));
  await sup.start();
  await co.setHostConnected(true);
  await until(() => co.view().state !== "unknown", "initial snapshot");
  cleanup.push(() => sup.stop());
  return { id, sup, co, open, dir };
}

function mcpEndpoint(state: string): { url: string; token: string } {
  return JSON.parse(readFileSync(join(state, "mcp-endpoint.json"), "utf8")) as { url: string; token: string };
}

async function rpc(ep: { url: string; token: string }, method: string, params: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Promise<{ status: number; body: Record<string, any> | undefined }> {
  const name = (params["name"] ?? params["uri"]) as string | undefined;
  const res = await fetch(ep.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ep.token}`, "mcp-protocol-version": MODERN, "mcp-method": method, ...(name ? { "mcp-name": name } : {}), ...extraHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : undefined };
}

describe("a real MCP client reads real files through the whole chain", () => {
  it("is in code mode by default: exactly search and execute are public", async () => {
    const { env, state } = setup();
    delete env["CODEMCP_MCP_MODE"];
    await window("alpha", env, {});
    const list = await rpc(mcpEndpoint(state), "tools/list", {});
    expect((list.body!["result"].tools as { name: string }[]).map((x) => x.name).sort()).toEqual(["execute", "search"]);
  }, 60_000);

  it("official TypeScript SDK (legacy handshake): initialize, list, read the active workspace's file", async () => {
    const { env, state } = setup();
    const a = await window("alpha", env, { "src/hello.txt": "hello from alpha\n" });
    const ep = mcpEndpoint(state);
    const client = new Client({ name: "sdk-e2e", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(ep.url), { requestInit: { headers: { authorization: `Bearer ${ep.token}` } } }));
    cleanup.push(() => client.close());
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["workspace_info", "read_file", "edit_file", "run_command", "git_status"]));

    const none = await client.callTool({ name: "read_file", arguments: { path: "src/hello.txt" } });
    expect(none.isError).toBe(true);
    expect((none.structuredContent as any).error.code).toBe("NotActive");

    await a.co.activate();
    await until(() => a.co.view().role === "holder", "alpha to hold the lease");
    const ok = await client.callTool({ name: "read_file", arguments: { path: "src/hello.txt" } });
    expect(ok.isError).toBe(false);
    expect((ok.content as any[])[0].text).toBe("hello from alpha\n");
    expect(ok.structuredContent).toMatchObject({ source: "disk", dirty: false, path: "src/hello.txt" });
    const info = await client.callTool({ name: "workspace_info", arguments: {} });
    expect(info.structuredContent).toMatchObject({ tool: "workspace_info", trusted: true, generation: a.co.view().generation });
    expect(((info.structuredContent as any).roots as any[])[0].name).toBe("alpha");
  }, 60_000);

  it("modern stateless requests: dirty editor buffers win over disk and escapes are refused", async () => {
    const { env, state } = setup();
    const a = await window("alpha", env, { "notes.txt": "on disk" });
    await a.co.activate();
    await until(() => a.co.view().role === "holder", "alpha active");
    const ep = mcpEndpoint(state);
    a.open.set(`${pathToFileURL(a.dir).toString()}/notes.txt`, { text: "unsaved edit", dirty: true, version: 3 });
    const dirty = await rpc(ep, "tools/call", { name: "read_file", arguments: { path: "notes.txt" } });
    expect(dirty.body!["result"].content[0].text).toBe("unsaved edit");
    expect(dirty.body!["result"].structuredContent).toMatchObject({ source: "editorBuffer", dirty: true });
    expect(dirty.body!["result"].resultType).toBe("complete");

    for (const bad of ["../escape.txt", "/etc/passwd", "C:/Windows/win.ini", "notes.txt/../../x", "%2e%2e/x"]) {
      const r = await rpc(ep, "tools/call", { name: "read_file", arguments: { path: bad } });
      expect(r.body!["result"].isError, bad).toBe(true);
      expect(r.body!["result"].structuredContent.error.code, bad + JSON.stringify(r.body)).toBe("InvalidRequest");
      expect(JSON.stringify(r.body), bad).not.toContain(a.dir);
    }
    const res = await rpc(ep, "resources/read", { uri: "codemcp://workspace/info" });
    expect(JSON.parse(res.body!["result"].contents[0].text).roots[0].name).toBe("alpha");
    const disc = await rpc(ep, "server/discover", {});
    expect(disc.body!["result"].capabilities.tools).toBeDefined();
  }, 60_000);

  it("a call made for workspace A never runs in workspace B after the handoff", async () => {
    const { env, state } = setup();
    const a = await window("alpha", env, { "id.txt": "I am alpha" });
    const b = await window("beta", env, { "id.txt": "I am beta" });
    const ep = mcpEndpoint(state);
    const read = async () => (await rpc(ep, "tools/call", { name: "read_file", arguments: { path: "id.txt" } })).body!["result"];

    expect((await read()).structuredContent.error.code).toBe("NotActive");
    await a.co.activate();
    await until(() => a.co.view().role === "holder", "alpha active");
    expect((await read()).content[0].text).toBe("I am alpha");
    await b.co.activate();
    await until(() => b.co.view().role === "holder" && a.co.view().role === "other", "beta active");
    expect((await read()).content[0].text).toBe("I am beta");
    await b.co.deactivate();
    await until(() => b.co.view().state === "none", "nothing active");
    expect((await read()).structuredContent.error.code).toBe("NotActive");
  }, 60_000);

  it("rejects callers without the token and never touches a workspace for them", async () => {
    const { env, state } = setup();
    const a = await window("alpha", env, { "id.txt": "secret" });
    await a.co.activate();
    await until(() => a.co.view().role === "holder", "alpha active");
    const ep = mcpEndpoint(state);
    const res = await fetch(ep.url, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer wrong" }, body: "{}" });
    expect(res.status).toBe(401);
    const evil = await fetch(ep.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ep.token}`, origin: "https://evil.example" }, body: "{}" });
    expect(evil.status).toBe(403);
  }, 60_000);
});

describe("a command that runs longer than its request is held", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("shows its output with secrets masked, goes on, and is killed with its tree when its own timeout ends it", async () => {
    const { env, state } = setup();
    env["CODEMCP_RUN_INLINE_MS"] = "2500";
    // Prints something shaped like a token, starts a child and outlives its timeout together with it.
    const tree = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "writeFileSync('pids.json', JSON.stringify([process.pid, child.pid]));",
      "console.log('token ' + 'ghp_' + 'a'.repeat(36));",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const a = await window("alpha", env, { "tree.js": tree });
    await a.co.activate();
    await until(() => a.co.view().role === "holder", "alpha active");
    await a.co.request("policy.set", { mode: "full_control", confirmed: true });
    const ep = mcpEndpoint(state);
    const call = async (name: string, args: Record<string, unknown>) => (await rpc(ep, "tools/call", { name, arguments: args })).body!["result"];
    await rpc(ep, "tools/list", {});

    const early = await call("run_command", { command: "node tree.js", timeoutMs: 9000 });
    expect(early.structuredContent, JSON.stringify(early)).toMatchObject({ status: "running", tool: "run_command" });
    expect(early.structuredContent.outputTail).toContain("token ***");
    expect(JSON.stringify(early)).not.toContain("ghp_aaaa");
    const pids = JSON.parse(readFileSync(join(a.dir, "pids.json"), "utf8")) as number[];
    expect(pids.map(alive)).toEqual([true, true]);

    let done = early;
    while (done.structuredContent.status === "running") done = await call("wait", { action: "call", callId: early.structuredContent.callId, timeoutMs: 5000 });
    expect(done.structuredContent, JSON.stringify(done)).toMatchObject({ status: "done", result: { timedOut: true } });
    expect(JSON.stringify(done)).not.toContain("ghp_aaaa");
    await until(() => !pids.some(alive), "the whole process tree to be gone");
  }, 90_000);
});
