import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { encodeEnvelope, okResponse, parseEnvelope } from "@codemcp/protocol";
import { IpcClient } from "../src/ui/ipc-client.js";

describe("requests that wait for the model provider", () => {
  it("get a deadline beyond the longest profile timeout; the others keep the short one", async () => {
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
    for (const method of ["managed.endpoint.discover", "managed.endpoint.test", "managed.endpoint.list"]) await client.request(method, {});
    expect(allowed["managed.endpoint.discover"]).toBeGreaterThan(600_000);
    expect(allowed["managed.endpoint.test"]).toBeGreaterThan(600_000);
    expect(allowed["managed.endpoint.list"]).toBeLessThanOrEqual(10_000);
    client.close();
    peer?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
