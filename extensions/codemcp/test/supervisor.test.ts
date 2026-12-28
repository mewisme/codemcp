// The supervisor against a fake gateway on a real local socket. The gateway binary does not exist, so this window can never own one.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeEnvelope, errorResponse, okResponse, parseEnvelope, type Envelope } from "@codemcp/protocol";
import { GatewaySupervisor, type Link } from "../src/ui/supervisor.js";

const VERSION = "2.0.0";
let dir: string;
let gateways: FakeGateway[];
let supervisors: GatewaySupervisor[];

class FakeGateway {
  readonly requests: string[] = [];
  private readonly sockets = new Set<net.Socket>();
  private readonly server: net.Server;

  constructor(readonly pid: number, private readonly version: string, private readonly answer: (gateway: FakeGateway, request: Envelope) => Envelope | undefined = (_g, r) => okResponse(r, "r", {})) {
    gateways.push(this);
    this.server = net.createServer((s) => {
      this.sockets.add(s);
      s.on("error", () => undefined);
      s.setEncoding("utf8");
      let buffer = "";
      s.on("data", (chunk: string) => {
        buffer += chunk;
        for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
          const reply = this.reply(parseEnvelope(buffer.slice(0, i)));
          buffer = buffer.slice(i + 1);
          if (reply) s.write(`${encodeEnvelope(reply)}\n`);
        }
      });
    });
  }

  private reply(req: Envelope): Envelope | undefined {
    if (req.method !== "auth") {
      this.requests.push(req.method!);
      return this.answer(this, req);
    }
    return req.payload["componentVersion"] === this.version
      ? okResponse(req, "h", { gatewayVersion: this.version, pid: this.pid, snapshot: {} })
      : errorResponse(req, "h", { code: "ProtocolMismatch", message: `gateway ${this.version} does not match client ${String(req.payload["componentVersion"])}` });
  }

  async listen(): Promise<this> {
    const name = `codemcp-sup-${process.pid}-${this.pid}-${Math.random().toString(36).slice(2)}`;
    const endpoint = process.platform === "win32" ? name : join(dir, `${this.pid}.sock`);
    await new Promise<void>((resolve) => this.server.listen(process.platform === "win32" ? `\\\\.\\pipe\\${name}` : endpoint, resolve));
    writeFileSync(join(dir, "endpoint.json"), JSON.stringify({ endpoint, token: "t", pid: this.pid, version: this.version, protocolVersion: 1 }));
    return this;
  }

  /** The process ends: its connections drop. */
  end(): void {
    for (const s of this.sockets) s.destroy();
    this.server.close();
  }
}

/** Pauses take no time, except those `held` keeps until {@link GatewaySupervisor.restart} or the test ends them. */
function supervisor(maxAttempts = 2, held: (ms: number) => boolean = () => false) {
  const pauses: { ms: number; end(): void }[] = [];
  const s = new GatewaySupervisor({
    stateDir: async () => dir, gatewayBinary: join(dir, "no-such-gateway"), identity: { componentVersion: VERSION, protocolVersion: 1 },
    windowInstanceId: "w", editor: "Code", maxAttempts, random: () => 0,
    sleep: (ms) => (held(ms) ? new Promise((resolve) => { pauses.push({ ms, end: resolve }); }) : new Promise((resolve) => setTimeout(resolve, 1))),
  });
  const links: Link["state"][] = [];
  s.onLink((l) => links.push(l.state));
  supervisors.push(s);
  return { s, links, pauses };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codemcp-sup-"));
  gateways = [];
  supervisors = [];
});
afterEach(async () => {
  await Promise.all(supervisors.map((s) => s.stop()));
  for (const g of gateways) g.end();
  rmSync(dir, { recursive: true, force: true });
});

describe("a window that gave up", () => {
  it("tries again on Restart, says why when that fails too, and attaches once the cause is gone", async () => {
    const { s } = supervisor();
    await s.start();
    expect(s.link.state).toBe("failed");
    await expect(s.restart()).rejects.toThrow(/gave up after 2 attempts/);
    expect(s.link.state).toBe("failed");
    await new FakeGateway(7, VERSION).listen();
    await s.restart();
    expect(s.link).toMatchObject({ state: "attached", owner: false, pid: 7 });
  });
});

describe("a window that lost its gateway", () => {
  it("says it is reconnecting and attaches to the next one by itself", async () => {
    const { s, links } = supervisor(200);
    const first = await new FakeGateway(1, VERSION).listen();
    await s.start();
    first.end();
    await vi.waitFor(() => expect(s.link.state).toBe("reconnecting"));
    await new FakeGateway(2, VERSION).listen();
    await vi.waitFor(() => expect(s.link).toMatchObject({ state: "attached", pid: 2 }));
    expect(links).not.toContain("failed");
  });
});

describe("a window that meets a gateway of another version", () => {
  it("attaches by itself once a gateway of its own version is there, without flickering meanwhile", async () => {
    const { s, links, pauses } = supervisor(2, (ms) => ms >= 10_000);
    const old = await new FakeGateway(1, "1.0.0").listen();
    await s.start();
    expect(s.link).toMatchObject({ state: "failed", reason: expect.stringContaining("reload or close") });
    for (let look = 1; look <= 2; look += 1) {
      await vi.waitFor(() => expect(pauses).toHaveLength(look));
      pauses.at(-1)!.end();
    }
    await vi.waitFor(() => expect(pauses).toHaveLength(3));
    expect(links).toEqual(["connecting", "failed"]);
    old.end();
    await new FakeGateway(2, VERSION).listen();
    pauses.at(-1)!.end();
    await vi.waitFor(() => expect(s.link).toMatchObject({ state: "attached", pid: 2 }));
  });

  it("looks at once on Restart, and reports that the old one is still there", async () => {
    const { s } = supervisor(2, (ms) => ms >= 10_000);
    const old = await new FakeGateway(1, "1.0.0").listen();
    await s.start();
    await expect(s.restart()).rejects.toThrow(/1\.0\.0 does not match/);
    old.end();
    await new FakeGateway(2, VERSION).listen();
    await s.restart();
    expect(s.link).toMatchObject({ state: "attached", pid: 2 });
  });
});

describe("Restart in a window that did not start the gateway", () => {
  it("asks that gateway to end and attaches to the next one", async () => {
    const { s } = supervisor(20);
    const first = await new FakeGateway(1, VERSION, (g, r) => {
      void new FakeGateway(2, VERSION).listen().then(() => g.end());
      return okResponse(r, "r", {});
    }).listen();
    await s.start();
    await s.restart();
    expect(first.requests).toEqual(["gateway.restart"]);
    expect(s.link).toMatchObject({ state: "attached", pid: 2 });
  });

  it("keeps its connection when the gateway refuses", async () => {
    const { s, links } = supervisor();
    await new FakeGateway(1, VERSION, (_g, r) => errorResponse(r, "r", { code: "Internal", message: "not now" })).listen();
    await s.start();
    const client = s.current;
    await expect(s.restart()).rejects.toThrow("not now");
    expect(s.current).toBe(client);
    expect(links).toEqual(["connecting", "attached"]);
  });
});
