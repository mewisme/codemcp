/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC replies are inspected structurally in these tests */
// MCP clients → real gateway binary → real coordination → real WorkspaceHost → REAL native conversation-task engine.
// Substituted pieces: the VS Code command transport, the approval modal (auto-allows once) and the PERSON who sends a
// chat prompt and hands the reply back (played through the engine's user-only editor method). No program is started.
const PAIR = "0123456789abcdef".repeat(4);
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, encodeEnvelope, makeRequest, parseEnvelope, type BuildIdentity, type ErrorCode } from "@codemcp/protocol";
import { Coordination } from "../../extensions/codemcp/src/ui/coordination.js";
import { resolveStateDir } from "../../extensions/codemcp/src/ui/endpoint.js";
import { GatewaySupervisor } from "../../extensions/codemcp/src/ui/supervisor.js";
import { nodeFileAccess } from "../../extensions/codemcp/src/workspace/files-node.js";
import { loadNative, type AgentEngineHandle } from "../../extensions/codemcp/src/workspace/native.js";
import { fakeEditor } from "../../extensions/codemcp/test/support/fake-editor.js";
import { WorkspaceHost } from "../../extensions/codemcp/src/workspace/host.js";

const here = dirname(fileURLToPath(import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
const BIN = resolve(here, "../../extensions/codemcp/bin", `codemcp-gateway${exe}`);
const WS_EXT = resolve(here, "../../extensions/codemcp");
const ID: BuildIdentity = { componentVersion: (JSON.parse(readFileSync(resolve(here, "../../package.json"), "utf8")) as { version: string }).version, protocolVersion: PROTOCOL_VERSION };
const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));
const MODERN = "2026-07-28";
const TASKS = "io.modelcontextprotocol/tasks";
const req = createRequire(import.meta.url);

beforeAll(() => {
  if (!existsSync(BIN)) throw new Error(`${BIN} missing: build the native artifacts`);
});

async function until(f: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await sleep(25); }
  throw new Error(`timed out waiting for ${what}`);
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

async function window(name: string, env: NodeJS.ProcessEnv) {
  const dir = mkdtempSync(join(tmpdir(), `cm-ag-${name}-`));
  const store = mkdtempSync(join(tmpdir(), `cm-ag-store-${name}-`));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const api = loadNative(WS_EXT, join(tmpdir(), "cm-agents-e2e-stage"), ID, { load: (f) => req(f) as unknown, platform: process.platform, arch: process.arch }).api;
  if (!api) throw new Error("native module missing");
  const engines = new Map<string, AgentEngineHandle>();
  cleanup.push(() => { for (const h of engines.values()) h.close(); rmSync(store, { recursive: true, force: true }); });
  const rootUri = pathToFileURL(dir).toString();
  const open = new Map<string, { text: string; dirty: boolean; version: number }>();
  const host = new WorkspaceHost({
    identity: ID, native: { state: { state: "loaded", version: ID.componentVersion } }, now: () => Date.now(), files: nodeFileAccess(open), editor: fakeEditor(open), memory: () => undefined, home: undefined,
    agents: {
      open: (identity) => {
        let h = engines.get(identity);
        if (!h) { h = new api.AgentEngine(join(store, `${identity.replace(/:/g, "_")}.sqlite`), identity); engines.set(identity, h); }
        return h;
      },
      fenceAll: () => { for (const h of engines.values()) h.fenceAll(); },
    },
    facts: { remoteName: null, platform: process.platform, arch: process.arch, isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => [{ name, uri: rootUri, scheme: "file", authority: "", index: 0 }] },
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
    folders: () => [{ scheme: "file", authority: "", path: decodeURIComponent(pathToFileURL(dir).pathname) }], bridgeCall: (m, p) => callHost(m, p),
    approve: (p: any) => Promise.resolve({ approvalId: p.approvalId, fingerprint: p.fingerprint, decision: "allowOnce" }), log: () => undefined,
  });
  const sup = new GatewaySupervisor({ stateDir: () => resolveStateDir(BIN, env), gatewayBinary: BIN, identity: ID, windowInstanceId: id, editor: "test", env, sleep: (ms) => sleep(Math.min(ms, 60)) });
  sup.onAttached((c) => void co.attach(c, c.helloInfo.snapshot));
  await sup.start();
  await co.setHostConnected(true);
  await until(() => co.view().state !== "unknown", "initial snapshot");
  cleanup.push(() => sup.stop());
  /** The person at this window: hands the reply of a task back (user-only engine method). */
  const handBack = (agentId: string, text: string): void => {
    const h = [...engines.values()][0];
    if (!h) throw new Error("no engine");
    h.call("monitor_deliver", JSON.stringify({ agentId, text, chatMode: "temporary-chat-unpersonalized" }), "editor-user");
  };
  return { co, host, dir, handBack };
}

function setup(): { env: NodeJS.ProcessEnv; state: string } {
  const state = mkdtempSync(join(tmpdir(), "cm-ag-state-"));
  cleanup.push(() => rmSync(state, { recursive: true, force: true }));
  return { state, env: { ...process.env, CODEMCP_STATE_DIR: state, CODEMCP_LOCAL_HTTP: "1", CODEMCP_MCP_MODE: "direct", CODEMCP_TRANSFER_DEADLINE_MS: "800" } };
}
const endpoint = (state: string): { url: string; token: string } => JSON.parse(readFileSync(join(state, "mcp-endpoint.json"), "utf8")) as { url: string; token: string };

async function rpc(ep: { url: string; token: string }, method: string, params: Record<string, unknown>, tasks: boolean): Promise<Record<string, any>> {
  const key = (params["name"] ?? params["uri"] ?? params["taskId"]) as string | undefined;
  const res = await fetch(ep.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ep.token}`, "mcp-protocol-version": MODERN, "mcp-method": method, ...(key ? { "mcp-name": key } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1" }, "io.modelcontextprotocol/clientCapabilities": tasks ? { extensions: { [TASKS]: {} } } : {} } } }),
  });
  return (await res.json()) as Record<string, any>;
}

describe("browser chat tasks through the whole chain", () => {
  it("a Tasks client sees a task that waits for the person, then completes it once the person hands the reply back; a plain client gets a normal result", async () => {
    const { env, state } = setup();
    const a = await window("alpha", env);
    await a.co.activate();
    await until(() => a.co.view().role === "holder", "alpha active");
    const ep = endpoint(state);

    const started = await rpc(ep, "tools/call", { name: "agent_spawn", arguments: { backend: "chatgpt-web", prompt: "summarise the repo" } }, true);
    expect(started["result"].resultType).toBe("task");
    const taskId = started["result"].taskId as string;
    let last: Record<string, any>;
    const end = Date.now() + 20_000;
    for (;;) {
      last = (await rpc(ep, "tasks/get", { taskId }, true))["result"];
      if (last["status"] === "input_required") break;
      if (Date.now() > end) throw new Error(`task never waited for the person: ${JSON.stringify(last)}`);
      await sleep(50);
    }
    a.handBack(taskId, "the person's pasted reply");
    for (;;) {
      last = (await rpc(ep, "tasks/get", { taskId }, true))["result"];
      if (last["status"] !== "input_required" && last["status"] !== "working") break;
      if (Date.now() > end) throw new Error(`task never settled: ${JSON.stringify(last)}`);
      await sleep(50);
    }
    expect(last).toMatchObject({ resultType: "complete", taskId });
    expect(["completed", "working"]).toContain(last["status"]);

    const plain = await rpc(ep, "tools/call", { name: "agent_spawn", arguments: { backend: "chatgpt-web", prompt: "second" } }, false);
    expect(plain["result"].resultType).toBe("complete");
    const agentId = plain["result"].structuredContent.agentId as string;
    expect(plain["result"].structuredContent._task).toBeUndefined();
    const waiting = await rpc(ep, "tools/call", { name: "agent_poll", arguments: { agentIds: [agentId], timeoutMs: 20000 } }, false);
    expect(waiting["result"].structuredContent).toMatchObject({ waitingForPerson: true, allDone: false });
    expect(waiting["result"].structuredContent.agents[0]).toMatchObject({ state: "needs_user_action", waitingForPerson: true });
    a.handBack(agentId, "second reply");
    const waited = await rpc(ep, "tools/call", { name: "agent_poll", arguments: { agentIds: [agentId], timeoutMs: 20000 } }, false);
    expect(waited["result"].structuredContent).toMatchObject({ allDone: true });
    expect(waited["result"].structuredContent.agents[0]).toMatchObject({ state: "idle", result: "second reply", untrusted: true });
    expect(waited["result"].content[0].text).toContain("UNTRUSTED CHAT REPLY");
  }, 90_000);

  it("the official SDK (legacy) creates, waits on and cancels a task; unattended use is blocked by the provider's terms", async () => {
    const { env, state } = setup();
    const a = await window("alpha", env);
    await a.co.activate();
    await until(() => a.co.view().role === "holder", "alpha active");
    const ep = endpoint(state);
    const client = new Client({ name: "sdk-e2e", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(ep.url), { requestInit: { headers: { authorization: `Bearer ${ep.token}` } } }));
    cleanup.push(() => client.close());
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["agent_spawn", "agent_poll", "agent_cancel", "agent_send"]));
    expect(names).not.toContain("agent_integrate");
    expect(names).not.toContain("agent_discard");
    const sp = await client.callTool({ name: "agent_spawn", arguments: { backend: "chatgpt-web", prompt: "needs a human" } });
    expect(sp.isError).toBe(false);
    const agentId = (sp.structuredContent as any).agentId as string;
    const waiting = await client.callTool({ name: "agent_poll", arguments: { agentIds: [agentId], timeoutMs: 5000 } });
    expect(waiting.structuredContent).toMatchObject({ waitingForPerson: true, agents: [{ state: "needs_user_action" }] });
    const c = await client.callTool({ name: "agent_cancel", arguments: { agentId } });
    expect(c.isError).toBe(false);
    const done = await client.callTool({ name: "agent_poll", arguments: { agentIds: [agentId], timeoutMs: 15000 } });
    expect(done.structuredContent).toMatchObject({ agents: [{ state: "cancelled" }] });
    const blocked = await client.callTool({ name: "agent_spawn", arguments: { backend: "claude-web", prompt: "alone", automation: "unattended" } });
    // claude-web is not a backend: the spawn is refused by name, not recorded.
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).toContain("is not a managed agent backend");
    const none = await client.callTool({ name: "agent_get", arguments: { agentId: "agent-doesnotexist" } });
    expect(none.isError).toBe(true);
  }, 90_000);

  it("handing the workspace to another window interrupts tasks and hides them", async () => {
    const { env, state } = setup();
    const a = await window("alpha", env);
    const b = await window("beta", env);
    await a.co.activate();
    await until(() => a.co.view().role === "holder", "alpha active");
    const ep = endpoint(state);
    const sp = await rpc(ep, "tools/call", { name: "agent_spawn", arguments: { backend: "chatgpt-web", prompt: "waiting" } }, true);
    const taskId = sp["result"].taskId as string;
    await b.co.activate();
    await until(() => b.co.view().role === "holder", "beta active");
    // beta does not know alpha's task
    expect((await rpc(ep, "tasks/get", { taskId }, true))["error"]?.code).toBe(-32602);
    // back to alpha: the task still exists but was interrupted, never resumed
    await a.co.activate();
    await until(() => a.co.view().role === "holder", "alpha active again");
    let t: Record<string, any>;
    const stop = Date.now() + 10_000;
    do {
      t = (await rpc(ep, "tasks/get", { taskId }, true))["result"];
      if (t["status"] === "failed") break;
      await sleep(100);
    } while (Date.now() < stop);
    expect(t["status"], JSON.stringify(t)).toBe("failed");
    expect(String(t["statusMessage"])).toMatch(/interrupted|deactivated/);
  }, 90_000);
});
