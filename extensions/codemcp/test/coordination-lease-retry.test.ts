import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import type { IpcClient } from "../src/ui/ipc-client.js";
import { Coordination } from "../src/ui/coordination.js";

const snapshot = { lease: { state: "active", windowId: "me", generation: 3, workspaceIdentity: "ws" } };
const client = { request: async () => ({}), handle: () => undefined, onEvent: () => undefined, onClose: () => undefined } as unknown as IpcClient;

function coordination(bridgeCall: (m: string, p: Record<string, unknown>) => Promise<Record<string, unknown>>): Coordination {
  return new Coordination({ windowInstanceId: "me", editor: "Code", environment: () => "local", label: () => "x", folders: () => [], bridgeCall, approve: async () => ({}), log: () => undefined });
}

describe("the host lease while the workspace is handed to another window", () => {
  afterEach(() => { vi.useRealTimers(); });
  const lease = (state: string, windowId: string | null, generation: number, blockedReason: string | null = null) => ({ lease: { state, windowId, generation, workspaceIdentity: windowId === null ? null : "ws", blockedReason }, windows: [] });

  async function linked() {
    const calls: { method: string; payload: Record<string, unknown> }[] = [];
    const handlers = new Map<string, (p: Record<string, unknown>) => Promise<unknown>>();
    let event: (method: string, payload: Record<string, unknown>) => void = () => undefined;
    let close: () => void = () => undefined;
    const link = {
      request: async () => ({}),
      handle: (m: string, fn: (p: Record<string, unknown>) => Promise<unknown>) => handlers.set(m, fn),
      onEvent: (fn: typeof event) => { event = fn; },
      onClose: (fn: () => void) => { close = fn; },
    } as unknown as IpcClient;
    const c = coordination(async (method, payload) => { calls.push({ method, payload }); return { ran: true }; });
    onTestFinished(() => c.dispose());
    await c.attach(link, lease("active", "me", 3));
    const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
    await settle();
    expect(calls.map((x) => x.method)).toEqual(["lease.set"]);
    calls.length = 0;
    return {
      c, calls, close: async () => { close(); await settle(); },
      attach: async (s: unknown) => { await c.attach(link, s); await settle(); },
      show: async (s: unknown) => { event("state.changed", { snapshot: s }); await settle(); },
      exec: (generation: number) => handlers.get("host.exec")!({ requestId: "r", operationId: "o", callerId: "alice", windowInstanceId: "me", workspaceIdentity: "ws", activationGeneration: generation, tool: "run_command", category: "execute", args: {}, deadlineUnixMs: Date.now() + 60_000 }),
    };
  }

  it("stays while the handoff waits, and is cleared once another window has the next generation", async () => {
    const w = await linked();
    await w.show(lease("transferring", "me", 3));
    expect(w.calls).toEqual([]);
    await w.show(lease("active", "you", 4));
    expect(w.calls).toEqual([{ method: "lease.clear", payload: {} }]);
  });

  it("is not touched when the handoff is aborted", async () => {
    const w = await linked();
    await w.show(lease("transferring", "me", 3));
    await w.show(lease("active", "me", 3));
    expect(w.calls).toEqual([]);
    expect(w.c.heldLease()).toBeUndefined(); // no window row in this snapshot
  });

  it("stays when the deadline blocks the workspace, until the person reconciles", async () => {
    const w = await linked();
    await w.show(lease("transferring", "me", 3));
    await w.show(lease("blocked", "me", 3, "unknownInflight"));
    expect(w.calls).toEqual([]);
    expect(w.c.heldLease()).toBeUndefined();
    await w.show(lease("none", null, 3));
    expect(w.calls.map((x) => x.method)).toEqual(["lease.clear"]);
  });

  it("is not given again to a host that lost it while the workspace is blocked", async () => {
    vi.useFakeTimers();
    const w = await linked();
    await w.close();
    await vi.advanceTimersByTimeAsync(60_000);
    w.calls.length = 0;
    await w.attach(lease("blocked", "me", 3, "unknownInflight"));
    expect(w.calls).toEqual([]);
    await expect(w.exec(3)).rejects.toMatchObject({ code: "WorkspaceChanged" });
  });

  it.each([["blocked", "me", "remoteDisconnected"], ["blocked", "me", "holderLost"], ["none", null, null]] as const)("is cleared when the handoff ends as %s %s %s", async (state, holder, reason) => {
    const w = await linked();
    await w.show(lease("transferring", "me", 3));
    await w.show(lease(state, holder, 3, reason));
    expect(w.calls.map((x) => x.method)).toEqual(["lease.clear"]);
  });

  it.each(["active", "transferring"])("outlives a gateway that goes away (%s), without running anything new, until the window is attached again", async (state) => {
    vi.useFakeTimers();
    const w = await linked();
    await w.show(lease(state, "me", 3));
    await w.close();
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(w.exec(3)).rejects.toMatchObject({ code: "WorkspaceChanged" });
    await w.attach(lease("active", "me", 3));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.calls).toEqual([]);
    await expect(w.exec(3)).resolves.toEqual({ ran: true });
  });

  it("is cleared when the window is attached again and does not hold the workspace any more", async () => {
    const w = await linked();
    await w.close();
    await w.attach(lease("active", "you", 4));
    expect(w.calls.map((x) => x.method)).toEqual(["lease.clear"]);
  });

  it("is cleared when no gateway comes back in time", async () => {
    vi.useFakeTimers();
    const w = await linked();
    await w.close();
    expect(w.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(w.calls.map((x) => x.method)).toEqual(["lease.clear"]);
  });

  it("still runs a call the gateway admitted before the handoff began, and only of that generation", async () => {
    const w = await linked();
    await w.show(lease("transferring", "me", 3));
    await expect(w.exec(3)).resolves.toEqual({ ran: true });
    await expect(w.exec(2)).rejects.toMatchObject({ code: "WorkspaceChanged" });
    await w.show(lease("active", "you", 4));
    await expect(w.exec(3)).rejects.toMatchObject({ code: "WorkspaceChanged" });
    expect(w.calls.map((x) => x.method)).toEqual(["exec", "lease.clear"]);
  });

  it("offers no lease for new work, and never one another window holds", async () => {
    const w = await linked();
    await w.show({ ...lease("transferring", "me", 3), windows: [{ windowId: "me", workspaceIdentity: "ws", isHolder: true }] });
    expect(w.c.heldLease()).toBeUndefined();
    await w.show(lease("transferring", "you", 4));
    expect(w.calls.map((x) => x.method)).toEqual(["lease.clear"]);
  });
});

describe("the host lease the workspace host refused because the previous activation is still stopping", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("is asked for again, bounded, until the host accepts it", async () => {
    vi.useFakeTimers();
    let refusals = 2;
    const calls: string[] = [];
    const c = coordination(async (m) => {
      calls.push(m);
      if (m === "lease.set" && refusals-- > 0) throw new ProtocolError("Conflict", "the previous activation has not finished stopping");
      return {};
    });
    await c.attach(client, snapshot);
    expect(calls).toEqual(["lease.set"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toEqual(["lease.set", "lease.set"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toEqual(["lease.set", "lease.set", "lease.set"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(3); // accepted: nothing more is asked
    c.dispose();
  });

  it("gets the tries again for a later activation, and is shown as not ready until the host has it", async () => {
    vi.useFakeTimers();
    let stopping = true;
    const calls: unknown[] = [];
    const c = coordination(async (_m, p) => {
      calls.push(p["generation"]);
      if (stopping) throw new ProtocolError("Conflict", "still stopping (terminal t1)");
      return {};
    });
    let event: (method: string, payload: Record<string, unknown>) => void = () => undefined;
    const active = (generation: number) => ({ lease: { state: "active", windowId: "me", generation, workspaceIdentity: "ws", blockedReason: null }, windows: [] });
    await c.attach({ ...client, onEvent: (fn: typeof event) => { event = fn; } } as unknown as IpcClient, active(3));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toEqual([3, 3, 3, 3, 3, 3]);
    expect(c.view()).toMatchObject({ state: "active", role: "holder", problem: { what: "host", reason: expect.stringContaining("terminal t1") } });
    let shown = 0;
    c.onDidChange(() => { shown += 1; });
    event("state.changed", { snapshot: active(4) });
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls.slice(6)).toEqual([4, 4]);
    stopping = false;
    shown = 0;
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls.slice(6)).toEqual([4, 4, 4]);
    expect(c.view().problem).toBeUndefined();
    expect(shown).toBe(1);
    c.dispose();
  });

  it("gives up after a few tries instead of asking forever, and never retries other errors", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const c = coordination(async (m) => { calls.push(m); throw new ProtocolError("Conflict", "still stopping"); });
    await c.attach(client, snapshot);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(6);
    c.dispose();

    const other: string[] = [];
    const d = coordination(async (m) => { other.push(m); throw new ProtocolError("TransportUnavailable", "down"); });
    await d.attach(client, snapshot);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(other).toHaveLength(1);
    d.dispose();
  });
});
