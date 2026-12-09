// Unit tests with labelled fakes for the supervisor, coordination and timers.
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, type HelloResult } from "@codemcp/protocol";
import type { BridgeClient } from "../src/ui/bridge.js";
import type { Coordination } from "../src/ui/coordination.js";
import { Runtime } from "../src/ui/runtime.js";
import type { GatewaySupervisor, Link } from "../src/ui/supervisor.js";

const HELLO: HelloResult = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION, remoteName: null, platform: "linux", arch: "x64", native: { state: "loaded", version: "0.1.0" } };

function fakes() {
  const log = { stops: 0, starts: 0, disposed: false, connects: 0, pings: 0, cleared: 0, hostStates: [] as boolean[], attached: 0 };
  let pingFails = false;
  let connectFails: ProtocolError | undefined;
  let attachCb: ((c: unknown) => void) | undefined;
  const supervisor = {
    link: { state: "connecting" } as Link,
    onAttached: (cb: (c: unknown) => void) => { attachCb = cb; return { dispose: () => undefined }; },
    onLink: () => ({ dispose: () => undefined }),
    start: async () => { log.starts++; (supervisor as { link: Link }).link = { state: "attached", owner: true, gatewayVersion: "0.1.0", pid: 1 }; attachCb?.({ helloInfo: { snapshot: {} } }); },
    stop: async () => { log.stops++; },
    restartOwned: async () => undefined,
  };
  const coordination = {
    onDidChange: () => ({ dispose: () => undefined }),
    view: () => ({ state: "none", role: "nobody", holderLabel: null, generation: 0, blockedReason: null, windows: [], youId: "w" }),
    attach: async () => { log.attached++; },
    setHostConnected: async (b: boolean) => { log.hostStates.push(b); },
    dispose: () => undefined,
  };
  const bridge = {
    windowInstanceId: "w",
    connect: async () => { log.connects++; if (connectFails) throw connectFails; return HELLO; },
    call: async () => { log.pings++; if (pingFails) throw new ProtocolError("TransportUnavailable", "workspace command failed"); return {}; },
    dispose: () => { log.disposed = true; },
  };
  const rt = new Runtime({
    bridge: bridge as unknown as BridgeClient, supervisor: supervisor as unknown as GatewaySupervisor, coordination: coordination as unknown as Coordination,
    identity: { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION },
    companionTimeoutMs: () => 100, healthIntervalMs: 10_000,
    setInterval: () => 1, clearInterval: () => { log.cleared++; }, log: () => undefined,
  });
  return { rt, log, setPingFails: (v: boolean) => { pingFails = v; }, setConnectFails: (e: ProtocolError | undefined) => { connectFails = e; } };
}

describe("Runtime", () => {
  it("starts connected, attaches coordination and reports the workspace host reachable", async () => {
    const { rt, log } = fakes();
    await rt.start();
    expect(rt.snapshot().companion.state).toBe("connected");
    expect(rt.snapshot().link.state).toBe("attached");
    expect(log.attached).toBe(1);
    expect(log.hostStates).toEqual([true]);
  });

  it("maps connect failures: missing vs incompatible", async () => {
    const a = fakes(); a.setConnectFails(new ProtocolError("TransportUnavailable", "not installed"));
    await a.rt.start();
    expect(a.rt.snapshot().companion.state).toBe("missing");
    const b = fakes(); b.setConnectFails(new ProtocolError("ProtocolMismatch", "skew"));
    await b.rt.start();
    expect(b.rt.snapshot().companion.state).toBe("incompatible");
  });

  it("detects a dropped workspace host, tells the gateway, and reconnects when it returns", async () => {
    const f = fakes();
    await f.rt.start();
    f.setPingFails(true);
    await f.rt.health();
    expect(f.rt.snapshot().companion.state).toBe("disconnected");
    expect(f.log.hostStates.at(-1)).toBe(false);
    f.setPingFails(false);
    await f.rt.health();
    expect(f.rt.snapshot().companion.state).toBe("connected");
    expect(f.log.hostStates.at(-1)).toBe(true);
  });

  it("dispose is idempotent, stops the gateway link, clears the timer and silences events (no leak on reactivation)", async () => {
    const f = fakes();
    await f.rt.start();
    let events = 0;
    f.rt.onDidChange(() => { events++; });
    await f.rt.dispose();
    await f.rt.dispose();
    expect(f.log).toMatchObject({ stops: 1, cleared: 1, disposed: true });
    await f.rt.health();
    expect(events).toBe(0);
    expect(f.log.pings).toBe(0);
  });
});
