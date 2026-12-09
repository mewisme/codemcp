// Contract tests: the UI client is wired straight to the REAL WorkspaceHost (no VS Code). Labelled fakes: the
// command transport and the clock only.
const PAIR = `secret-${"0123456789abcdef".repeat(4)}`;
import { describe, expect, it } from "vitest";
import { BRIDGE_COMMANDS, PROTOCOL_VERSION, ProtocolError, encodeEnvelope, makeRequest, parseEnvelope, type BuildIdentity } from "@codemcp/protocol";
import { WorkspaceHost } from "../../extensions/codemcp/src/workspace/host.js";
import { nodeFileAccess } from "../../extensions/codemcp/src/workspace/files-node.js";
import { fakeEditor } from "../../extensions/codemcp/test/support/fake-editor.js";
import { BridgeClient, type BridgeDeps } from "../../extensions/codemcp/src/ui/bridge.js";

const ID: BuildIdentity = { componentVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION };
const FACTS = { remoteName: "wsl", platform: "linux", arch: "x64", isTrusted: () => true, workspaceFolderCount: () => 1, workspaceRoots: () => [] };

function makeHost(identity = ID, native: { state: "loaded" | "unavailable"; version?: string; reason?: string } = { state: "loaded", version: "0.1.0" }): WorkspaceHost {
  return new WorkspaceHost({ identity, native: { state: native }, facts: FACTS, files: nodeFileAccess(), editor: fakeEditor(new Map()), memory: () => undefined, agents: { open: () => undefined, fenceAll: () => undefined }, home: undefined, now: () => Date.now() });
}

let counter = 0;
function deps(host: WorkspaceHost | undefined, over: Partial<BridgeDeps> = {}): BridgeDeps {
  return {
    executeCommand: async (command, ...args) => {
      if (!host) throw new Error(`command '${command}' not found`);
      return host.handle(args[0]);
    },
    getCommands: async () => (host ? [BRIDGE_COMMANDS.hello, BRIDGE_COMMANDS.call] : []),
    now: () => Date.now(),
    newId: () => `n${++counter}`,
    newSecret: () => `secret-${"0123456789abcdef".repeat(4)}`,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    ...over,
  };
}

describe("BridgeClient ↔ WorkspaceHost", () => {
  it("connects, negotiates versions and round-trips ping/status", async () => {
    const c = new BridgeClient(deps(makeHost()), ID, "win-1");
    const hello = await c.connect(1000);
    expect(hello.remoteName).toBe("wsl");
    expect(hello.native.state).toBe("loaded");
    expect(await c.call("ping", { n: 7 })).toEqual({ pong: true, echo: { n: 7 } });
    const status = await c.call("status");
    expect(status).toMatchObject({ component: "workspace", trusted: true, workspaceFolders: 1 });
  });

  it("reports a missing companion after the bounded wait (typed, not a hang)", async () => {
    let t = 0;
    const c = new BridgeClient(deps(undefined, { now: () => (t += 300) }), ID, "win-1");
    await expect(c.connect(1000)).rejects.toMatchObject({ code: "TransportUnavailable" });
  });

  it("refuses to proceed on component version skew", async () => {
    const c = new BridgeClient(deps(makeHost({ ...ID, componentVersion: "0.2.0" })), ID, "win-1");
    await expect(c.connect(1000)).rejects.toMatchObject({ code: "ProtocolMismatch" });
    await expect(c.call("ping")).rejects.toMatchObject({ code: "TransportUnavailable" });
  });

  it("detects a reply from a different host instance (command impostor / wrong host)", async () => {
    const real = makeHost();
    const impostor = makeHost();
    let calls = 0;
    const c = new BridgeClient(deps(real, { executeCommand: async (_cmd, ...a) => (++calls === 1 ? real : impostor).handle(a[0]) }), ID, "win-1");
    await c.connect(1000);
    await expect(c.call("ping")).rejects.toMatchObject({ code: "WorkspaceChanged" });
  });

  it("rejects a forged window id and unbound requests at the host", async () => {
    const host = makeHost();
    const c = new BridgeClient(deps(host), ID, "win-1");
    const forged = encodeEnvelope(makeRequest("x1", "ping", {}, { proof: PAIR, windowInstanceId: "forged" }));
    expect(parseEnvelope((await host.handle(forged)).frame).error?.code).toBe("InvalidRequest");
    const unbound = encodeEnvelope(makeRequest("x2", "ping", {}, { proof: PAIR, windowInstanceId: "win-1" }));
    expect(parseEnvelope((await host.handle(unbound)).frame).error?.code).toBe("InvalidRequest");
    c.dispose();
  });

  it("fences the previous window when a new window binds (latest hello wins)", async () => {
    const host = makeHost();
    const a = new BridgeClient(deps(host), ID, "win-a");
    await a.connect(1000);
    const b = new BridgeClient(deps(host), ID, "win-b");
    await b.connect(1000);
    await expect(a.call("ping")).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(await b.call("ping")).toMatchObject({ pong: true });
  });

  it("enforces deadlines both ways", async () => {
    const host = makeHost();
    const slow = new BridgeClient(deps(host, { executeCommand: () => new Promise(() => undefined) }), ID, "win-1");
    await expect(slow.connect(300)).rejects.toMatchObject({ code: "DeadlineExceeded" });
    const expired = encodeEnvelope(makeRequest("d1", "hello", {}, { proof: PAIR, windowInstanceId: "w", deadlineUnixMs: Date.now() - 1 }));
    expect(parseEnvelope((await host.handle(expired)).frame).error?.code).toBe("DeadlineExceeded");
  });

  it("rejects oversize requests before they reach the command", async () => {
    const host = makeHost();
    const c = new BridgeClient(deps(host), ID, "win-1");
    await c.connect(1000);
    await expect(c.call("ping", { blob: "x".repeat(2 * 1024 * 1024) })).rejects.toMatchObject({ code: "PayloadTooLarge" });
  });

  it("rejects malformed and non-string frames with typed errors (no throw across the bridge)", async () => {
    const host = makeHost();
    expect(parseEnvelope((await host.handle(12345)).frame).error?.code).toBe("InvalidRequest");
    expect(parseEnvelope((await host.handle("not json")).frame).error?.code).toBe("InvalidRequest");
    expect(parseEnvelope((await host.handle('{"v":9}')).frame).error?.code).toBe("ProtocolMismatch");
    const unknown = encodeEnvelope(makeRequest("u1", "nope", {}, { proof: PAIR, windowInstanceId: "w" }));
    await host.handle(encodeEnvelope(makeRequest("h", "hello", {}, { proof: PAIR, windowInstanceId: "w" })));
    expect(parseEnvelope((await host.handle(unknown)).frame).error?.code).toBe("UnknownMethod");
  });

  it("is unusable after dispose and surfaces reply-shape violations", async () => {
    const c = new BridgeClient(deps(makeHost(), { executeCommand: async () => ({ nope: 1 }) }), ID, "win-1");
    await expect(c.connect(1000)).rejects.toBeInstanceOf(ProtocolError);
    const d = new BridgeClient(deps(makeHost()), ID, "win-1");
    d.dispose();
    await expect(d.connect(1000)).rejects.toMatchObject({ code: "Cancelled" });
  });
});
