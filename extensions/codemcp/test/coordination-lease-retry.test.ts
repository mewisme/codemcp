import { afterEach, describe, expect, it, vi } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import type { IpcClient } from "../src/ui/ipc-client.js";
import { Coordination } from "../src/ui/coordination.js";

const snapshot = { lease: { state: "active", windowId: "me", generation: 3, workspaceIdentity: "ws" } };
const client = { request: async () => ({}), handle: () => undefined, onEvent: () => undefined, onClose: () => undefined } as unknown as IpcClient;

function coordination(bridgeCall: (m: string, p: Record<string, unknown>) => Promise<Record<string, unknown>>): Coordination {
  return new Coordination({ windowInstanceId: "me", editor: "Code", environment: () => "local", label: () => "x", folders: () => [], bridgeCall, approve: async () => ({}), log: () => undefined });
}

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
