// The gateway child as the extension sees it: a late event of an older child must never change the state or the pending requests
// of the current one, a child that cannot start says why, and one that takes no connection is replaced.
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  written: string[] = [];
  /** Whether it ends when its stdin does. */
  obedient = false;
  stdin = { write: (s: string, cb?: (e?: Error) => void) => { this.written.push(s); cb?.(); return true; }, end: () => { if (this.obedient) this.emit("exit", 0); } };
  killed = false;
  kill(): boolean { this.killed = true; return true; }
  ready(pid: number): void {
    this.stdout.write(`${JSON.stringify({ v: 1, kind: "event", id: `e${pid}`, method: "ready", payload: { version: "t", pid } })}\n`);
  }
}

const children: FakeChild[] = [];
let onSpawn: (c: FakeChild) => void = () => undefined;
vi.mock("node:child_process", () => ({
  spawn: () => {
    const c = new FakeChild();
    children.push(c);
    onSpawn(c);
    return c;
  },
}));
vi.mock("node:fs", async () => ({ ...(await vi.importActual<Record<string, unknown>>("node:fs")), existsSync: () => true, chmodSync: () => undefined }));

const { GatewayProcess } = await import("../src/ui/gateway.js");
const { GatewaySupervisor } = await import("../src/ui/supervisor.js");

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

async function started(g: InstanceType<typeof GatewayProcess>, pid: number): Promise<FakeChild> {
  const p = g.start(5000);
  await tick();
  const c = children[children.length - 1]!;
  c.ready(pid);
  await p;
  return c;
}

it.each([
  ["state_dir", /state folder/], ["storage", /cannot open its database/], ["schema_newer", /newer CodeMCP/], ["bind", /local connection/], ["something_later", /did not start/],
])("says why the gateway could not start (%s)", async (code, reason) => {
  children.length = 0;
  const g = new GatewayProcess("gateway", () => undefined, {});
  const p = g.start(5000);
  await tick();
  const c = children[0]!;
  c.stdout.write(`${JSON.stringify({ v: 1, kind: "event", id: "e1", method: "start_failed", payload: { code } })}\n`);
  await expect(p).resolves.toMatchObject({ state: "failed", reason: expect.stringMatching(reason) });
  c.emit("exit", 1);
  expect(g.state).toMatchObject({ state: "failed", reason: expect.stringMatching(reason) });
});

it("a ready gateway that takes no connection is ended and replaced, after a bounded number of attempts", async () => {
  children.length = 0;
  const dir = mkdtempSync(join(tmpdir(), "codemcp-hung-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "endpoint.json"), JSON.stringify({ endpoint: join(dir, "nobody-listens"), token: "t", pid: 1, version: "2.0.0", protocolVersion: 1 }));
  let attempts = 0;
  const s = new GatewaySupervisor({
    stateDir: async () => dir, gatewayBinary: "gateway", identity: { componentVersion: "2.0.0", protocolVersion: 1 }, windowInstanceId: "w", editor: "Code",
    maxAttempts: 8, random: () => 0, env: {},
    sleep: async () => { attempts += 1; await tick(); },
  });
  onTestFinished(() => s.stop());
  const ended: number[] = [];
  onSpawn = (c) => {
    c.obedient = true;
    c.once("exit", () => ended.push(attempts));
    c.ready(children.length);
  };
  onTestFinished(() => { onSpawn = () => undefined; });
  await s.start();
  expect(s.link.state).toBe("failed");
  expect(children).toHaveLength(2);
  expect(ended).toEqual([4]);
});

describe("a gateway that cannot start", () => {
  /** A window whose children answer with `says`: a start_failed code, or "ready". */
  function window(says: () => string, maxAttempts = 3) {
    children.length = 0;
    const dir = mkdtempSync(join(tmpdir(), "codemcp-refused-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "coordinator.db"), "of a newer version");
    const s = new GatewaySupervisor({
      stateDir: async () => dir, gatewayBinary: "gateway", identity: { componentVersion: "2.0.0", protocolVersion: 1 }, windowInstanceId: "w", editor: "Code",
      maxAttempts, random: () => 0, env: {}, sleep: tick,
    });
    onTestFinished(() => s.stop());
    onSpawn = (c) => {
      c.obedient = true;
      c.stdout.write(`${JSON.stringify({ v: 1, kind: "event", id: "e1", method: "start_failed", payload: { code: says() } })}\n`);
      setImmediate(() => c.emit("exit", 1));
    };
    onTestFinished(() => { onSpawn = () => undefined; });
    return { s, dir };
  }
  const settle = async (): Promise<void> => { for (let i = 0; i < 50; i += 1) await tick(); };

  it("stops at once for a database of a newer version, tries once more when asked, and leaves the file alone", async () => {
    const { s, dir } = window(() => "schema_newer");
    await s.start();
    expect(s.link).toMatchObject({ state: "failed", code: "schema_newer" });
    await settle();
    expect(children).toHaveLength(1);
    await expect(s.restart()).rejects.toThrow(/newer CodeMCP/);
    await settle();
    expect(children).toHaveLength(2);
    expect(s.link).toMatchObject({ state: "failed", code: "schema_newer" });
    expect(readFileSync(join(dir, "coordinator.db"), "utf8")).toBe("of a newer version");
  });

  it("keeps trying for a cause that can pass, and goes on trying when an asked-for start meets one", async () => {
    let code = "storage";
    const { s } = window(() => code);
    await s.start();
    expect(children).toHaveLength(4);
    expect(s.link).toMatchObject({ state: "failed", code: "storage" });
    code = "schema_newer";
    await expect(s.restart()).rejects.toThrow(/newer CodeMCP/);
    expect(children).toHaveLength(5);
    code = "storage";
    await expect(s.restart()).rejects.toThrow(/gave up after 3 attempts/);
    expect(children).toHaveLength(9);
  });
});

describe("GatewayProcess child identity", () => {
  beforeEach(() => { children.length = 0; });

  it("an old child's late exit does not clear the newer child or its state", async () => {
    const g = new GatewayProcess("gateway", () => undefined, {});
    const first = await started(g, 1);
    first.emit("exit", 0);
    expect(g.state.state).toBe("failed");
    const second = await started(g, 2);
    expect(g.state).toMatchObject({ state: "ready", pid: 2 });
    first.emit("exit", 9);
    first.emit("error", new Error("late"));
    expect(g.state).toMatchObject({ state: "ready", pid: 2 });
    expect(g.lastExitCode).toBe(0);
    const answer = g.request("ping", {});
    const written = JSON.parse(second.written[0]!) as { id: string };
    second.stdout.write(`${JSON.stringify({ v: 1, kind: "response", id: "r1", correlationId: written.id, payload: { ok: true } })}\n`);
    await expect(answer).resolves.toEqual({ ok: true });
  });

  it("an old child's late exit fails only the requests written to that child", async () => {
    const g = new GatewayProcess("gateway", () => undefined, {});
    const first = await started(g, 1);
    const stale = g.request("ping", {}, 60_000);
    const staleSeen = stale.then(() => "answered", (e: Error) => e.message);
    // stop() gives up on the first child after its grace period, before its exit event is delivered.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopping = g.stop(10);
    await vi.advanceTimersByTimeAsync(10);
    await stopping;
    vi.useRealTimers();
    const second = await started(g, 2);
    const fresh = g.request("ping", {}, 60_000);
    const freshSeen = fresh.then(() => "answered", (e: Error) => e.message);
    first.emit("exit", 1);
    expect(await staleSeen).toBe("gateway exited");
    const id = (JSON.parse(second.written[0]!) as { id: string }).id;
    second.stdout.write(`${JSON.stringify({ v: 1, kind: "response", id: "r2", correlationId: id, payload: {} })}\n`);
    expect(await freshSeen).toBe("answered");
    expect(g.state).toMatchObject({ state: "ready", pid: 2 });
  });

  it("output of an old child is not parsed as the current child's", async () => {
    const g = new GatewayProcess("gateway", () => undefined, {});
    const first = await started(g, 1);
    first.emit("exit", 0);
    const p = g.start(5000);
    await tick();
    const second = children[children.length - 1]!;
    // A half line from the old child must not complete with the new child's ready line.
    first.stdout.write(`{"v":1,"kind":"event","id":"x","method":"ready","payl`);
    await tick();
    second.ready(2);
    await p;
    expect(g.state).toMatchObject({ state: "ready", pid: 2 });
  });
});
