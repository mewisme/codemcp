// A late event of an older gateway child must never change the state or the pending requests of the current one.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  written: string[] = [];
  stdin = { write: (s: string, cb?: (e?: Error) => void) => { this.written.push(s); cb?.(); return true; }, end: () => undefined };
  killed = false;
  kill(): boolean { this.killed = true; return true; }
  ready(pid: number): void {
    this.stdout.write(`${JSON.stringify({ v: 1, kind: "event", id: `e${pid}`, method: "ready", payload: { version: "t", pid } })}\n`);
  }
}

const children: FakeChild[] = [];
vi.mock("node:child_process", () => ({
  spawn: () => {
    const c = new FakeChild();
    children.push(c);
    return c;
  },
}));
vi.mock("node:fs", async () => ({ ...(await vi.importActual<Record<string, unknown>>("node:fs")), existsSync: () => true, chmodSync: () => undefined }));

const { GatewayProcess } = await import("../src/ui/gateway.js");

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

async function started(g: InstanceType<typeof GatewayProcess>, pid: number): Promise<FakeChild> {
  const p = g.start(5000);
  await tick();
  const c = children[children.length - 1]!;
  c.ready(pid);
  await p;
  return c;
}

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
