// End-to-end in Node: several "windows" (real Supervisor + Coordination + real WorkspaceHost) against the REAL gateway
// binary over the real local pipe. Only the VS Code command transport is replaced by a direct call into the host.
const PAIR = "0123456789abcdef".repeat(4);
import { existsSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, encodeEnvelope, makeRequest, parseEnvelope, type BuildIdentity } from "@codemcp/protocol";
import { nodeFileAccess } from "../../extensions/codemcp/src/workspace/files-node.js";
import { fakeEditor } from "../../extensions/codemcp/test/support/fake-editor.js";
import { WorkspaceHost } from "../../extensions/codemcp/src/workspace/host.js";
import { Coordination } from "../../extensions/codemcp/src/ui/coordination.js";
import { resolveStateDir } from "../../extensions/codemcp/src/ui/endpoint.js";
import { GatewaySupervisor } from "../../extensions/codemcp/src/ui/supervisor.js";

const here = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(here, "../../extensions/codemcp/bin", process.platform === "win32" ? "codemcp-gateway.exe" : "codemcp-gateway");
const ID: BuildIdentity = { componentVersion: JSON.parse(await import("node:fs").then((f) => f.readFileSync(resolve(here, "../../package.json"), "utf8"))).version as string, protocolVersion: PROTOCOL_VERSION };

beforeAll(() => {
  if (!existsSync(BIN)) throw new Error("gateway binary missing: run `node scripts/build-native.mjs --debug`");
});

const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));
async function until(f: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await sleep(25); }
  throw new Error(`timed out waiting for ${what}`);
}

interface Win {
  id: string;
  sup: GatewaySupervisor;
  co: Coordination;
  host: WorkspaceHost;
  folder: string;
  /** Runs a tool on this window's workspace host under the lease it holds. */
  exec(tool: string, category: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const dirs: string[] = [];
const wins: Win[] = [];
afterEach(async () => {
  await Promise.all(wins.splice(0).map((w) => w.sup.stop()));
  // Not `rmSync`: Windows frees the folder of an ended process a moment after it, and only `rm` retries.
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function stateEnv(): { env: NodeJS.ProcessEnv; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "cm-e2e-"));
  dirs.push(dir);
  return { dir, env: { ...process.env, CODEMCP_STATE_DIR: dir, CODEMCP_LOCAL_HTTP: "1", CODEMCP_MCP_MODE: "direct", CODEMCP_TRANSFER_DEADLINE_MS: "800", CODEMCP_HOLDER_GRACE_MS: "800" } };
}

async function window(name: string, env: NodeJS.ProcessEnv, folder: string, detachedHoldMs?: number): Promise<Win> {
  const host = new WorkspaceHost({
    identity: ID, native: { state: { state: "loaded", version: ID.componentVersion } }, now: () => Date.now(), files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, home: undefined,
    facts: { remoteName: null, platform: "win32", arch: "x64", isTrusted: () => true, workspaceFolderCount: () => 1,
      workspaceRoots: () => [{ name: name, uri: `file:///${folder}`, scheme: "file", authority: "", index: 0 }] },
  });
  const id = `win-${name}`;
  const callHost = async (method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const r = parseEnvelope((await host.handle(encodeEnvelope(makeRequest(`b-${method}-${Math.random().toString(36).slice(2)}`, method, payload, { proof: PAIR, windowInstanceId: id })))).frame);
    if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code });
    return r.payload;
  };
  await host.handle(encodeEnvelope(makeRequest("hello", "hello", {}, { proof: PAIR, windowInstanceId: id }))); // bind, as the bridge does
  const co = new Coordination({
    windowInstanceId: id, editor: "test", environment: () => "local", label: () => name,
    folders: () => [{ scheme: "file", authority: "", path: `/${folder}` }], bridgeCall: (m, p) => callHost(m, p), approve: () => Promise.reject(new Error("no approval UI in this test window")), log: () => undefined,
    ...(detachedHoldMs !== undefined ? { detachedHoldMs } : {}),
  });
  const sup = new GatewaySupervisor({
    stateDir: () => resolveStateDir(BIN, env), gatewayBinary: BIN, identity: ID, windowInstanceId: id, editor: "test", env, sleep: (ms) => sleep(Math.min(ms, 60)),
  });
  sup.onAttached((c) => void co.attach(c, c.helloInfo.snapshot).catch(() => undefined));
  await sup.start();
  await co.setHostConnected(true);
  let ops = 0;
  const exec: Win["exec"] = async (tool, category, args) => {
    const v = co.view();
    const r = await callHost("exec", {
      requestId: "r", operationId: `op-${id}-${ops += 1}`, callerId: "c", windowInstanceId: id, workspaceIdentity: v.windows.find((x) => x.windowId === id)?.workspaceIdentity ?? "none",
      activationGeneration: v.generation, tool, category, args, deadlineUnixMs: Date.now() + 10_000,
    });
    return r["structuredContent"] as Record<string, unknown>;
  };
  const w = { id, sup, co, host, folder, exec };
  wins.push(w);
  await until(() => co.view().state !== "unknown", "initial snapshot");
  return w;
}

describe("gateway election across windows", () => {
  it("six windows starting at once end with exactly one owner and one shared gateway", async () => {
    const { env } = stateEnv();
    const ws = await Promise.all(Array.from({ length: 6 }, (_, i) => window(`w${i}`, env, `proj${i}`)));
    const links = ws.map((w) => w.sup.link);
    expect(links.every((l) => l.state === "attached")).toBe(true);
    expect(links.filter((l) => l.state === "attached" && l.owner)).toHaveLength(1);
    expect(new Set(links.map((l) => (l.state === "attached" ? l.pid : 0))).size).toBe(1);
  }, 60_000);

  it("closing the owner window re-elects a new gateway and keeps generations increasing", async () => {
    const { env } = stateEnv();
    const a = await window("a", env, "projA");
    const b = await window("b", env, "projB");
    expect(a.sup.link).toMatchObject({ state: "attached", owner: true });
    expect(b.sup.link).toMatchObject({ state: "attached", owner: false });
    await b.co.activate();
    await until(() => b.co.view().role === "holder", "b to hold the lease");
    const g1 = b.co.view().generation;
    await a.sup.stop(); // owner window closes: its gateway child exits
    await until(() => b.sup.link.state === "attached" && b.sup.link.owner, "b to become the new owner", 30_000);
    // b held the lease across the gateway restart and resumes it (it reconnected within the grace period)
    await until(() => b.co.view().role === "holder", "b to resume holding", 30_000);
    expect(b.co.view().generation).toBeGreaterThanOrEqual(g1);
    const info = await b.co.workspaceInfo();
    expect(info["tool"]).toBe("workspace_info");
  }, 90_000);

  it("work of the active window goes on when the window that owns the gateway closes, and ends when no gateway comes back", async () => {
    const { env } = stateEnv();
    const work = mkdtempSync(join(tmpdir(), "cm-e2e-work-"));
    dirs.push(work);
    const a = await window("a", env, "projA");
    const b = await window("b", env, work.replace(/\\/g, "/").replace(/^\//, ""), 3000);
    await b.co.activate();
    await until(() => b.co.view().role === "holder", "b to hold the lease");
    await b.co.request("coordinator.getState", {});
    const started = await b.exec("process_start", "execute", { shell: "native", command: `"${process.execPath}" -e "setInterval(()=>{},1000)"` });
    const processId = String(started["processId"]);
    const pid = Number((await b.exec("process_status", "read", { processId }))["pid"]);
    expect(pid).toBeGreaterThan(0);
    const alive = (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect(alive()).toBe(true);

    await a.sup.stop();
    await until(() => b.sup.link.state === "attached" && b.sup.link.owner, "b to become the new owner", 30_000);
    await until(() => b.co.view().role === "holder", "b to resume holding", 30_000);
    await sleep(3500); // past the time work may go on without a gateway
    expect(alive()).toBe(true);
    expect((await b.exec("process_status", "read", { processId }))["state"]).toBe("running");

    await b.sup.stop();
    expect(alive()).toBe(true);
    await until(() => !alive(), "the process to be stopped", 20_000);
  }, 90_000);

  it("a window that did not start the gateway can restart it, and keeps the workspace it holds", async () => {
    const { env } = stateEnv();
    const a = await window("a", env, "projA");
    const b = await window("b", env, "projB");
    await b.co.activate();
    await until(() => b.co.view().role === "holder", "b to hold the lease");
    const { generation } = b.co.view();
    const before = b.sup.link.state === "attached" ? b.sup.link.pid : -1;
    expect(b.sup.link).toMatchObject({ owner: false });
    await b.sup.restart();
    await until(() => b.co.view().role === "holder" && a.sup.link.state === "attached", "both windows to be back", 30_000);
    const after = [a, b].map((w) => (w.sup.link.state === "attached" ? w.sup.link.pid : -1));
    expect(after[0]).toBe(after[1]);
    expect(after[0]).not.toBe(before);
    expect(b.co.view().generation).toBe(generation);
  }, 90_000);

  it("the last window closing ends the gateway", async () => {
    const { env, dir } = stateEnv();
    const a = await window("a", env, "projA");
    const pid = a.sup.link.state === "attached" ? a.sup.link.pid : -1;
    await a.sup.stop();
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, "the gateway to exit");
    expect(existsSync(join(dir, "endpoint.json"))).toBe(false);
  }, 30_000);
});

describe("routing through the real chain gateway → UI → workspace host", () => {
  it("workspace_info is answered by the active window's host with its exact roots, and follows the handoff", async () => {
    const { env } = stateEnv();
    const a = await window("alpha", env, "projA");
    const b = await window("beta", env, "projB");
    await expect(b.co.workspaceInfo()).rejects.toMatchObject({ code: "NotActive" });
    await a.co.activate();
    const ia = await b.co.workspaceInfo(); // asked from the OTHER window
    expect((ia["roots"] as { name: string }[])[0]?.name).toBe("alpha");
    expect(ia["generation"]).toBe(a.co.view().generation);
    await b.co.activate();
    await until(() => a.co.view().role === "other", "a to learn it lost the lease");
    const ib = await a.co.workspaceInfo();
    expect((ib["roots"] as { name: string }[])[0]?.name).toBe("beta");
    expect(Number(ib["generation"])).toBeGreaterThan(Number(ia["generation"]));
    // the demoted window's host has been fenced: a direct, late call authorized for the old generation fails
    const stale = parseEnvelope((await a.host.handle(encodeEnvelope(makeRequest("late", "exec", {
      requestId: "r", operationId: "op-late", callerId: "c", windowInstanceId: a.id, workspaceIdentity: String(ia["workspaceIdentity"]),
      activationGeneration: Number(ia["generation"]), tool: "workspace_info", category: "read", args: {}, deadlineUnixMs: Date.now() + 5000,
    }, { proof: PAIR, windowInstanceId: a.id })))).frame);
    expect(stale.error?.code).toBe("NotActive");
  }, 60_000);

  it("96 randomized activations from three windows never yield two holders", async () => {
    const { env } = stateEnv();
    const ws = await Promise.all(["x", "y", "z"].map((n) => window(n, env, `proj-${n}`)));
    for (let round = 0; round < 32; round++) {
      await Promise.all(ws.map(async (w) => { await sleep(Math.floor(Math.random() * 20)); await w.co.activate().catch(() => undefined); }));
      await until(() => ws.every((w) => w.co.view().generation === ws[0]!.co.view().generation), "views to converge");
      const holders = ws.filter((w) => w.co.view().role === "holder");
      expect(holders).toHaveLength(1);
      const info = await ws[(round + 1) % 3]!.co.workspaceInfo();
      expect((info["roots"] as { name: string }[])[0]?.name).toBe(holders[0]!.id.replace("win-", ""));
    }
  }, 120_000);
});
