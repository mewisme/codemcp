// Unit tests with labelled fakes for the gateway process and timers.
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, ProtocolError, type HelloResult } from "@codemcp/protocol";
import type { BridgeClient } from "../src/bridge.js";
import type { GatewayProcess, GatewayState } from "../src/gateway.js";
import { Runtime } from "../src/runtime.js";

const HELLO: HelloResult = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION, remoteName: null, platform: "linux", arch: "x64", native: { state: "loaded", version: "0.1.0" } };

function fakes() {
  const log = { stops: 0, starts: 0, disposed: false, connects: 0, pings: 0, cleared: 0 };
  let pingFails = false;
  let connectFails: ProtocolError | undefined;
  const gateway = {
    state: { state: "stopped" } as GatewayState,
    onDidChange: () => ({ dispose: () => undefined }),
    start: async () => { log.starts++; (gateway as { state: GatewayState }).state = { state: "ready", pid: 1, version: "0.1.0" }; return gateway.state; },
    stop: async () => { log.stops++; },
  };
  const bridge = {
    windowInstanceId: "w",
    connect: async () => { log.connects++; if (connectFails) throw connectFails; return HELLO; },
    call: async () => { log.pings++; if (pingFails) throw new ProtocolError("TransportUnavailable", "workspace command failed"); return {}; },
    dispose: () => { log.disposed = true; },
  };
  const rt = new Runtime({
    bridge: bridge as unknown as BridgeClient, gateway: gateway as unknown as GatewayProcess,
    identity: { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION },
    companionTimeoutMs: () => 100, healthIntervalMs: 10_000,
    setInterval: () => 1, clearInterval: () => { log.cleared++; }, log: () => undefined,
  });
  return { rt, log, setPingFails: (v: boolean) => { pingFails = v; }, setConnectFails: (e: ProtocolError | undefined) => { connectFails = e; } };
}

describe("Runtime", () => {
  it("starts connected and healthy", async () => {
    const { rt } = fakes();
    await rt.start();
    expect(rt.snapshot().companion.state).toBe("connected");
    expect(rt.snapshot().gateway.state).toBe("ready");
  });

  it("maps connect failures: missing vs incompatible", async () => {
    const a = fakes(); a.setConnectFails(new ProtocolError("TransportUnavailable", "not installed"));
    await a.rt.start();
    expect(a.rt.snapshot().companion.state).toBe("missing");
    const b = fakes(); b.setConnectFails(new ProtocolError("ProtocolMismatch", "skew"));
    await b.rt.start();
    expect(b.rt.snapshot().companion.state).toBe("incompatible");
  });

  it("detects a dropped workspace host and reconnects when it returns", async () => {
    const f = fakes();
    await f.rt.start();
    f.setPingFails(true);
    await f.rt.health();
    expect(f.rt.snapshot().companion.state).toBe("disconnected");
    f.setPingFails(false);
    await f.rt.health();
    expect(f.rt.snapshot().companion.state).toBe("connected");
  });

  it("dispose is idempotent, stops the gateway, clears the timer and silences events (no leak on reactivation)", async () => {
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
