// Two windows on the real gateway: a command that runs in the first one when the second asks for the workspace.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, encodeEnvelope, makeRequest, parseEnvelope } from "@codemcp/protocol";
import { Coordination } from "../src/ui/coordination.js";
import { readEndpoint } from "../src/ui/endpoint.js";
import { GatewayProcess } from "../src/ui/gateway.js";
import { IpcClient } from "../src/ui/ipc-client.js";
import { CATALOG } from "../src/workspace/catalog.js";
import { nodeFileAccess } from "../src/workspace/files-node.js";
import { WorkspaceHost } from "../src/workspace/host.js";
import { fakeEditor } from "./support/fake-editor.js";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
const PAIR = "0123456789abcdef".repeat(4);
const original = CATALOG["run_command"]!;

let dir: string;
let gateway: GatewayProcess;
let clients: IpcClient[];

beforeEach(() => {
  if (!existsSync(BIN)) throw new Error("gateway binary missing: run `node scripts/build-native.mjs --debug` first");
  dir = mkdtempSync(join(tmpdir(), "codemcp-handoff-"));
  clients = [];
});

async function startGateway(deadlineMs: number): Promise<void> {
  gateway = new GatewayProcess(BIN, () => undefined, { ...process.env, CODEMCP_STATE_DIR: dir, CODEMCP_LOCAL_HTTP: "1", CODEMCP_MCP_MODE: "direct", CODEMCP_TRANSFER_DEADLINE_MS: String(deadlineMs) });
  expect((await gateway.start()).state).toBe("ready");
}

afterEach(async () => {
  CATALOG["run_command"] = original;
  for (const c of clients) c.close();
  await gateway.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** The UI half and the workspace host of one editor window, joined as the bridge command joins them. */
async function openWindow(id: string): Promise<Coordination> {
  const ep = readEndpoint(dir)!;
  const identity = { componentVersion: ep.version, protocolVersion: PROTOCOL_VERSION };
  const host = new WorkspaceHost({
    identity, native: { state: { state: "unavailable", reason: "r" } }, facts: { remoteName: null, platform: "linux", arch: "x64", isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => [{ name: id, uri: `file:///proj/${id}`, scheme: "file", authority: "", path: `/proj/${id}`, index: 0 }] },
    files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, now: () => Date.now(),
  });
  let seq = 0;
  const bridge = async (method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`${id}${++seq}`, method, payload, { windowInstanceId: id, proof: PAIR })))).frame);
    if (r.error) throw new ProtocolError(r.error.code, r.error.message);
    return r.payload;
  };
  await bridge("hello", {});
  const c = new Coordination({
    windowInstanceId: id, editor: "Code", environment: () => "local", label: () => id, folders: () => [{ scheme: "file", authority: "", path: `/proj/${id}` }],
    bridgeCall: bridge, approve: async (p: Record<string, unknown>) => ({ approvalId: p["approvalId"], fingerprint: p["fingerprint"], decision: "allowOnce" }), log: () => undefined,
  });
  const { client, hello } = await IpcClient.connect(ep, identity, id, "Code");
  clients.push(client);
  await c.setHostConnected(true);
  await c.attach(client, hello["snapshot"]);
  return c;
}

async function runCommand(): Promise<{ isError?: boolean; content: { text: string }[] }> {
  const { url, token } = JSON.parse(readFileSync(join(dir, "mcp-endpoint.json"), "utf8")) as { url: string; token: string };
  const params = { name: "run_command", arguments: { command: "node build.js" }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } };
  const r = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "mcp-method": "tools/call", "mcp-name": "run_command", "mcp-protocol-version": "2026-07-28" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
  });
  const body = await r.json() as { result?: { isError?: boolean; content: { text: string }[] } };
  if (body.result === undefined) throw new Error(JSON.stringify(body));
  return body.result;
}

/** A command that runs in the first window when the second asks for the workspace. */
async function handoff(deadlineMs: number) {
  await startGateway(deadlineMs);
  const command: { finish?: () => void; aborted: boolean } = { aborted: false };
  CATALOG["run_command"] = { ...original, run: (_a, ctx) => new Promise((done, fail) => {
    ctx.signal.addEventListener("abort", () => { command.aborted = true; fail(new Error("aborted")); });
    command.finish = () => done({ content: [{ type: "text", text: "build finished" }], structuredContent: {} });
  }) };
  const a = await openWindow("wa");
  const b = await openWindow("wb");
  expect((await a.activate())["result"]).toBe("completed");
  await vi.waitFor(() => { expect(a.view().role).toBe("holder"); });
  const call = runCommand();
  const early = await Promise.race([call, vi.waitFor(() => { expect(command.finish).toBeDefined(); }, 10_000)]);
  expect(early, "the command ended before it was told to").toBeUndefined();
  expect((await b.activate())["result"]).toBe("waiting");
  return { a, b, call, command };
}

it("finishes with its result, and only then the workspace changes windows", async () => {
  const { a, b, call, command } = await handoff(20_000);
  await vi.waitFor(() => { expect(a.view().state).toBe("transferring"); });
  await a.request("coordinator.getState", {}); // a round trip later the first window has acted on the snapshot
  expect(command.aborted).toBe(false);
  expect(a.view().role).toBe("holder");

  command.finish!();
  const result = await call;
  expect(result.isError ?? false, JSON.stringify(result)).toBe(false);
  expect(result.content[0]!.text).toContain("build finished");
  await vi.waitFor(() => { expect(b.view()).toMatchObject({ state: "active", role: "holder" }); });
  await vi.waitFor(() => { expect(a.view().role).toBe("other"); });
}, 30_000);

it("goes on when the deadline blocks the workspace, and is stopped only by reconciling", async () => {
  const first = await handoff(500);
  await vi.waitFor(() => { expect(first.a.view().state).toBe("blocked"); }, 10_000);
  await first.a.request("coordinator.getState", {});
  expect(first.command.aborted).toBe(false);
  await expect(first.b.activate()).rejects.toMatchObject({ code: "NotActive" });
  first.command.finish!();
  const result = await first.call;
  expect(result.isError ?? false, JSON.stringify(result)).toBe(false);
  expect(result.content[0]!.text).toContain("build finished");
  expect(first.a.view().state).toBe("blocked");
  await first.b.reconcile(true);
  expect((await first.b.activate())["result"]).toBe("completed");
}, 30_000);

it("is stopped when the person reconciles while it still runs", async () => {
  const { a, call, command } = await handoff(500);
  await vi.waitFor(() => { expect(a.view().state).toBe("blocked"); }, 10_000);
  expect(command.aborted).toBe(false);
  await a.reconcile(true);
  await vi.waitFor(() => { expect(command.aborted).toBe(true); });
  expect((await call).isError).toBe(true);
}, 30_000);
