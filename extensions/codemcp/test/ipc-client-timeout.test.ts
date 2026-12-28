import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_FRAME_BYTES, encodeEnvelope, makeRequest, okResponse, parseEnvelope, type Envelope } from "@codemcp/protocol";
import { IpcClient } from "../src/ui/ipc-client.js";
import { deactivateFlow, type FlowDeps } from "../src/ui/operations-flow.js";

describe("the time a request gets", () => {
  it("outlasts what its handler in the gateway waits for; the others keep the short one", async () => {
    const name = `codemcp-ipc-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const endpoint = process.platform === "win32" ? name : path.join(os.tmpdir(), `${name}.sock`);
    const allowed: Record<string, number> = {};
    let peer: net.Socket | undefined;
    const server = net.createServer((s) => {
      peer = s;
      let buffer = "";
      s.setEncoding("utf8");
      s.on("data", (chunk: string) => {
        buffer += chunk;
        for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
          const req = parseEnvelope(buffer.slice(0, i));
          buffer = buffer.slice(i + 1);
          allowed[req.method!] = req.deadlineUnixMs! - Date.now();
          s.write(`${encodeEnvelope(okResponse(req, req.id, {})).trimEnd()}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(process.platform === "win32" ? `\\\\.\\pipe\\${endpoint}` : endpoint, resolve));
    const { client } = await IpcClient.connect({ endpoint, token: "t" } as Parameters<typeof IpcClient.connect>[0], { componentVersion: "1", protocolVersion: 1 } as unknown as Parameters<typeof IpcClient.connect>[1], "w", "Code");
    for (const method of ["model.endpoint.discover", "model.endpoint.test", "model.endpoint.list", "tunnel.cloudflare.configure", "tunnel.cloudflare.quick.start", "coordinator.deactivate", "operations.stop", "capabilities.connect", "capabilities.refresh", "capabilities.oauth.begin", "capabilities.oauth.complete", "capabilities.oauth.revoke", "capabilities.snapshot"]) await client.request(method, {});
    expect(allowed["model.endpoint.discover"]).toBeGreaterThan(600_000);
    expect(allowed["model.endpoint.test"]).toBeGreaterThan(600_000);
    expect(allowed["model.endpoint.list"]).toBeLessThanOrEqual(10_000);
    // 15 s for an address and 20 s for the registration; 8 s to list the work, 15 s to end it, 10 s to confirm and 8 s to look again.
    for (const method of ["tunnel.cloudflare.configure", "tunnel.cloudflare.quick.start"]) expect(allowed[method], method).toBeGreaterThan(35_000);
    for (const method of ["coordinator.deactivate", "operations.stop"]) expect(allowed[method], method).toBeGreaterThan(41_000);
    // Four listings of up to 600 s after 20 s for the first answer, twice; 60 s for a step of an authorization.
    expect(allowed["capabilities.connect"]).toBeGreaterThan(4_840_000 + 60_000);
    expect(allowed["capabilities.refresh"]).toBeGreaterThan(2_400_000);
    for (const method of ["begin", "complete", "revoke"]) expect(allowed[`capabilities.oauth.${method}`], method).toBeGreaterThan(60_000);
    expect(allowed["capabilities.snapshot"]).toBeLessThanOrEqual(10_000);
    client.close();
    peer?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});

describe("an answer too large for a frame", () => {
  it("is sent as an error, so the gateway does not wait for its deadline", async () => {
    const name = `codemcp-ipc-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const endpoint = process.platform === "win32" ? name : path.join(os.tmpdir(), `${name}.sock`);
    let peer: net.Socket | undefined;
    let answered: (e: Envelope) => void = () => undefined;
    const answer = new Promise<Envelope>((resolve) => { answered = resolve; });
    const server = net.createServer((s) => {
      peer = s;
      let buffer = "";
      s.setEncoding("utf8");
      s.on("data", (chunk: string) => {
        buffer += chunk;
        for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
          const env = parseEnvelope(buffer.slice(0, i));
          buffer = buffer.slice(i + 1);
          if (env.kind === "request") s.write(`${encodeEnvelope(okResponse(env, env.id, {}))}\n`);
          else answered(env);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(process.platform === "win32" ? `\\\\.\\pipe\\${endpoint}` : endpoint, resolve));
    const { client } = await IpcClient.connect({ endpoint, token: "t" } as Parameters<typeof IpcClient.connect>[0], { componentVersion: "1", protocolVersion: 1 } as unknown as Parameters<typeof IpcClient.connect>[1], "w", "Code");
    client.handle("host.exec", () => Promise.resolve({ text: "x".repeat(MAX_FRAME_BYTES) }));
    peer?.write(`${encodeEnvelope(makeRequest("g9", "host.exec", {}, {}))}\n`);
    expect(await answer).toMatchObject({ correlationId: "g9", error: { code: "PayloadTooLarge" } });
    client.close();
    peer?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});

describe("deactivating while the owners take their time to stop", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("reports the workspace as deactivated when the gateway answers after more than ten seconds", async () => {
    const name = `codemcp-ipc-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const endpoint = process.platform === "win32" ? name : path.join(os.tmpdir(), `${name}.sock`);
    let answer: (() => void) | undefined;
    const server = net.createServer((s) => {
      s.setEncoding("utf8");
      s.on("data", (chunk: string) => {
        const req = parseEnvelope(chunk.trimEnd());
        const reply = (): void => void s.write(`${encodeEnvelope(okResponse(req, "r", {}))}\n`);
        if (req.method === "auth") reply();
        else answer = reply;
      });
    });
    await new Promise<void>((resolve) => server.listen(process.platform === "win32" ? `\\\\.\\pipe\\${endpoint}` : endpoint, resolve));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { client } = await IpcClient.connect({ endpoint, token: "t" } as Parameters<typeof IpcClient.connect>[0], { componentVersion: "1", protocolVersion: 1 }, "w", "Code");
    const d = { refresh: async () => undefined, ui: { info: () => undefined } } as unknown as FlowDeps;
    const outcome = deactivateFlow(d, { deactivate: () => client.request("coordinator.deactivate", { stopEligible: true }), reconcile: async () => ({}), view: () => ({ state: "active" }) });
    outcome.catch(() => undefined);
    while (answer === undefined) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(41_000);
    answer();
    expect(await outcome).toBe("deactivated");
    client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
