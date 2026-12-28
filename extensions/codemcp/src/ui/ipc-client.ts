import * as net from "node:net";
import {
  MAX_FRAME_BYTES, PROTOCOL_VERSION, ProtocolError, encodeEnvelope, errorResponse, makeRequest, okResponse, parseEnvelope,
  type BuildIdentity, type Envelope,
} from "@codemcp/protocol";
import type { EndpointInfo } from "./endpoint.js";

type Handler = (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;

interface Pending {
  resolve(p: Record<string, unknown>): void;
  reject(e: ProtocolError): void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_PENDING = 64;

/** Requests the gateway answers only after the model provider did: they outlast the longest profile timeout (600 s). */
const WAITS_FOR_PROVIDER: ReadonlySet<string> = new Set(["model.endpoint.discover", "model.endpoint.test"]);
const PROVIDER_TIMEOUT_MS = 610_000;

/**
 * Window → gateway connection over the local pipe/socket. Newline-delimited bounded envelopes; the first frame is
 * `auth` with the per-run token; afterwards the gateway may send events and requests (`host.exec`).
 */
export class IpcClient {
  private buffer = "";
  private overflow = false;
  private seq = 0;
  private pending = new Map<string, Pending>();
  private handlers = new Map<string, Handler>();
  private eventListeners = new Set<(method: string, payload: Record<string, unknown>) => void>();
  private closeListeners = new Set<() => void>();
  private closed = false;
  /** Details learned from the `auth` reply (set by the supervisor). */
  helloInfo: { gatewayVersion: string; pid: number; snapshot?: unknown } = { gatewayVersion: "unknown", pid: -1 };

  private constructor(private readonly socket: net.Socket, readonly windowInstanceId: string) {
    socket.setEncoding("utf8");
    socket.on("data", (c: string) => this.onData(c));
    socket.on("close", () => this.handleClosed());
    socket.on("error", () => undefined); // surfaced through "close"
  }

  /** Connects and authenticates. Rejects with a typed error (ProtocolMismatch, InvalidRequest, TransportUnavailable). */
  static async connect(ep: EndpointInfo, identity: BuildIdentity, windowInstanceId: string, editor: string, timeoutMs = 5000): Promise<{ client: IpcClient; hello: Record<string, unknown> }> {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      // Windows pipes are addressed as \\\\.\\pipe\\<name>; the gateway publishes the bare name. Unix publishes the socket path.
      const s = net.createConnection(process.platform === "win32" ? `\\\\.\\pipe\\${ep.endpoint}` : ep.endpoint);
      const t = setTimeout(() => { s.destroy(); reject(new ProtocolError("TransportUnavailable", "gateway did not accept the connection")); }, timeoutMs);
      s.once("connect", () => { clearTimeout(t); resolve(s); });
      s.once("error", () => { clearTimeout(t); reject(new ProtocolError("TransportUnavailable", "gateway is not reachable")); });
    });
    const client = new IpcClient(socket, windowInstanceId);
    try {
      const hello = await client.requestRaw("auth", { token: ep.token, componentVersion: identity.componentVersion, protocolVersion: identity.protocolVersion, editor }, timeoutMs);
      return { client, hello };
    } catch (e) {
      client.close();
      throw e;
    }
  }

  onEvent(fn: (method: string, payload: Record<string, unknown>) => void): { dispose(): void } {
    this.eventListeners.add(fn);
    return { dispose: () => this.eventListeners.delete(fn) };
  }

  onClose(fn: () => void): { dispose(): void } {
    if (this.closed) queueMicrotask(fn);
    this.closeListeners.add(fn);
    return { dispose: () => this.closeListeners.delete(fn) };
  }

  /** Registers the handler for a gateway-initiated request (e.g. `host.exec`). */
  handle(method: string, fn: Handler): void {
    this.handlers.set(method, fn);
  }

  request(method: string, payload: Record<string, unknown> = {}, timeoutMs = WAITS_FOR_PROVIDER.has(method) ? PROVIDER_TIMEOUT_MS : 10_000): Promise<Record<string, unknown>> {
    return this.requestRaw(method, payload, timeoutMs);
  }

  private requestRaw(method: string, payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new ProtocolError("TransportUnavailable", "gateway connection is closed"));
    if (this.pending.size >= MAX_PENDING) return Promise.reject(new ProtocolError("TransportUnavailable", "too many requests in flight"));
    this.seq += 1;
    const id = `u${this.seq}`;
    const frame = encodeEnvelope(makeRequest(id, method, payload, { windowInstanceId: this.windowInstanceId, deadlineUnixMs: Date.now() + timeoutMs }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ProtocolError("DeadlineExceeded", "gateway did not answer in time"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(`${frame}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new ProtocolError("TransportUnavailable", "gateway pipe closed"));
        }
      });
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const i = this.buffer.indexOf("\n");
      if (i < 0) break;
      const line = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 1);
      if (this.overflow) { this.overflow = false; continue; }
      this.onLine(line);
    }
    if (this.buffer.length > MAX_FRAME_BYTES) {
      this.buffer = "";
      this.overflow = true;
    }
  }

  private onLine(line: string): void {
    let env: Envelope;
    try { env = parseEnvelope(line); } catch { return; }
    if (env.kind === "response" && env.correlationId !== undefined) {
      const p = this.pending.get(env.correlationId);
      if (!p) return;
      this.pending.delete(env.correlationId);
      clearTimeout(p.timer);
      if (env.error) p.reject(new ProtocolError(env.error.code, env.error.message));
      else p.resolve(env.payload);
    } else if (env.kind === "event" && env.method !== undefined) {
      for (const l of this.eventListeners) l(env.method, env.payload);
    } else if (env.kind === "request" && env.method !== undefined) {
      void this.serve(env);
    }
  }

  private async serve(req: Envelope): Promise<void> {
    const h = req.method === undefined ? undefined : this.handlers.get(req.method);
    let resp: Envelope;
    if (!h) {
      resp = errorResponse(req, `r${++this.seq}`, { code: "UnknownMethod", message: "unknown method" });
    } else {
      try {
        resp = okResponse(req, `r${++this.seq}`, await h(req.payload));
      } catch (e) {
        const we = e instanceof ProtocolError ? e.toWire() : { code: "Internal" as const, message: "request failed" };
        resp = errorResponse(req, `r${++this.seq}`, we);
      }
    }
    if (this.closed) return;
    let frame: string;
    try { frame = encodeEnvelope(resp); } catch (e) {
      // An answer that cannot be sent is still answered: the gateway would wait for its deadline otherwise.
      frame = encodeEnvelope(errorResponse(req, resp.id, e instanceof ProtocolError ? e.toWire() : { code: "Internal", message: "request failed" }));
    }
    this.socket.write(`${frame}\n`);
  }

  private handleClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new ProtocolError("TransportUnavailable", "gateway connection closed"));
      this.pending.delete(id);
    }
    for (const l of this.closeListeners) l();
  }

  close(): void {
    this.socket.destroy();
    this.handleClosed();
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

export const IPC_PROTOCOL_VERSION = PROTOCOL_VERSION;
