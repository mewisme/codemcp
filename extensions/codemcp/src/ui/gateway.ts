import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import {
  MAX_FRAME_BYTES, ProtocolError, encodeEnvelope, makeRequest, parseEnvelope, unwrapResponse, type Envelope,
} from "@codemcp/protocol";
import { t } from "../i18n.js";

export type GatewayState =
  | { state: "stopped" }
  | { state: "busy" }
  | { state: "starting" }
  | { state: "ready"; pid: number; version: string; endpoint?: string }
  | { state: "failed"; reason: string; code?: StartFailureCode };

const START_FAILURES = ["state_dir", "storage", "schema_newer", "bind", "other"] as const;
/** The codes of the gateway's `start_failed` event (`StartError::code` in crates/gateway/src/run.rs). */
export type StartFailureCode = (typeof START_FAILURES)[number];

/** The gateway said why it cannot start. */
export class GatewayStartError extends ProtocolError {
  constructor(readonly startCode: StartFailureCode, message: string) {
    super("TransportUnavailable", message);
  }
}

interface Pending {
  resolve(v: Record<string, unknown>): void;
  reject(e: ProtocolError): void;
  timer: ReturnType<typeof setTimeout>;
  /** The child this request was written to: only its exit may fail it. */
  child: ChildProcessWithoutNullStreams;
}

/** What a gateway that could not start says about it, by the code of its `start_failed` event. */
function startFailure(code: StartFailureCode): string {
  switch (code) {
    case "state_dir": return t("ui.gateway.state_folder_not_usable");
    case "storage": return t("ui.gateway.database_not_usable");
    case "schema_newer": return t("ui.gateway.database_of_a_newer_version");
    case "bind": return t("ui.gateway.cannot_listen_for_windows");
    case "other": return t("ui.supervisor.gateway_did_not_start");
  }
}

/**
 * Supervises the Rust gateway as a child of the extension host. The child exits on stdin EOF, so stopping is
 * "close stdin", escalated to a kill after a grace period. There is no restart loop here; the caller decides when to start it again.
 */
export class GatewayProcess {
  private child: ChildProcessWithoutNullStreams | undefined;
  private current: GatewayState = { state: "stopped" };
  private pending = new Map<string, Pending>();
  private seq = 0;
  private buffer = "";
  private overflow = false;
  private listeners = new Set<(s: GatewayState) => void>();
  /** Exit code of the last child (3 = another gateway owns the state directory). */
  lastExitCode: number | null = null;

  constructor(
    private readonly binary: string,
    private readonly log: (line: string) => void = () => undefined,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  get state(): GatewayState {
    return this.current;
  }

  onDidChange(fn: (s: GatewayState) => void): { dispose(): void } {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private set(s: GatewayState): void {
    this.current = s;
    for (const l of this.listeners) l(s);
  }

  start(readyTimeoutMs = 10_000): Promise<GatewayState> {
    if (this.child) return Promise.resolve(this.current);
    if (!existsSync(this.binary)) {
      this.set({ state: "failed", reason: t("ui.gateway.gateway_binary_not_found_for_this") });
      return Promise.resolve(this.current);
    }
    // VSIX archives do not reliably preserve the executable bit on Linux/macOS.
    if (process.platform !== "win32") {
      try { chmodSync(this.binary, 0o755); } catch { /* read-only install: spawn will report it */ }
    }
    this.set({ state: "starting" });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.binary, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: this.env });
    } catch {
      this.set({ state: "failed", reason: t("ui.gateway.gateway_could_not_be_spawned") });
      return Promise.resolve(this.current);
    }
    this.child = child;
    this.buffer = "";
    this.overflow = false;
    child.stdout.setEncoding("utf8");
    // Every handler is bound to ITS child: a late event of an older child must never touch the current one.
    child.stdout.on("data", (chunk: string) => {
      if (this.child === child) this.onData(chunk);
    });
    // stderr is drained and never forwarded raw (it could contain paths or secrets); only its size is logged.
    child.stderr.on("data", (d: Buffer) => this.log(`gateway stderr: ${d.length} bytes`));
    child.on("error", () => this.onExit(child, t("ui.gateway.gateway_process_error")));
    child.on("exit", (code) => {
      if (this.child === child) this.lastExitCode = code;
      this.onExit(child, t("ui.gateway.gateway_exited", { value: code ?? "signal" }));
    });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.current.state === "starting") {
          this.set({ state: "failed", reason: t("ui.gateway.gateway_did_not_become_ready") });
          this.kill(child);
        }
        sub.dispose();
        resolve(this.current);
      }, readyTimeoutMs);
      const sub = this.onDidChange((s) => {
        if (s.state !== "starting") {
          clearTimeout(timer);
          sub.dispose();
          resolve(s);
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
      if (this.overflow) {
        this.overflow = false;
        continue;
      }
      this.onLine(line);
    }
    if (this.buffer.length > MAX_FRAME_BYTES) {
      this.buffer = "";
      this.overflow = true;
      this.log("gateway produced an oversize line; dropped");
    }
  }

  private onLine(line: string): void {
    let env: Envelope;
    try {
      env = parseEnvelope(line);
    } catch {
      this.log("gateway produced an invalid frame; dropped");
      return;
    }
    if (env.kind === "event" && env.method === "owner_busy" && this.current.state === "starting") {
      // Another gateway already owns this machine's coordination state; the caller attaches to it instead.
      this.set({ state: "busy" });
      return;
    }
    if (env.kind === "event" && env.method === "start_failed" && this.current.state === "starting") {
      const code = START_FAILURES.find((c) => c === env.payload["code"]) ?? "other";
      this.set({ state: "failed", reason: startFailure(code), code });
      return;
    }
    if (env.kind === "event" && env.method === "ready" && this.current.state === "starting") {
      const version = typeof env.payload["version"] === "string" ? env.payload["version"] : "unknown";
      const pid = typeof env.payload["pid"] === "number" ? env.payload["pid"] : -1;
      const endpoint = typeof env.payload["endpoint"] === "string" ? env.payload["endpoint"] : undefined;
      this.set(endpoint === undefined ? { state: "ready", pid, version } : { state: "ready", pid, version, endpoint });
      return;
    }
    if (env.kind === "response" && env.correlationId !== undefined) {
      const p = this.pending.get(env.correlationId);
      if (!p) return;
      this.pending.delete(env.correlationId);
      clearTimeout(p.timer);
      try {
        p.resolve(unwrapResponse(env, env.correlationId));
      } catch (e) {
        p.reject(e instanceof ProtocolError ? e : new ProtocolError("Internal", "invalid response"));
      }
    }
  }

  request(method: string, payload: Record<string, unknown> = {}, timeoutMs = 5000): Promise<Record<string, unknown>> {
    const child = this.child;
    if (!child || this.current.state !== "ready") {
      return Promise.reject(new ProtocolError("TransportUnavailable", "gateway is not running"));
    }
    this.seq += 1;
    const id = `gw-${this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ProtocolError("DeadlineExceeded", "gateway did not answer in time"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, child });
      child.stdin.write(`${encodeEnvelope(makeRequest(id, method, payload))}\n`, (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new ProtocolError("TransportUnavailable", "gateway pipe closed"));
        }
      });
    });
  }

  private onExit(child: ChildProcessWithoutNullStreams, reason: string): void {
    for (const [id, p] of this.pending) {
      if (p.child !== child) continue;
      clearTimeout(p.timer);
      p.reject(new ProtocolError("TransportUnavailable", "gateway exited"));
      this.pending.delete(id);
    }
    // An older child that exits after a newer one started changes nothing about the newer one.
    if (this.child !== child) return;
    this.child = undefined;
    if (this.current.state !== "stopped") {
      this.set(this.current.state === "failed" || this.current.state === "busy" ? this.current : { state: "failed", reason });
    }
  }

  private kill(child: ChildProcessWithoutNullStreams | undefined = this.child): void {
    try {
      child?.kill();
    } catch { /* already gone */ }
  }

  /** Graceful stop: close stdin (the child exits on EOF), then kill after `graceMs`. */
  async stop(graceMs = 2000): Promise<void> {
    const child = this.child;
    this.set({ state: "stopped" });
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.kill(child);
        resolve();
      }, graceMs);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.stdin.end();
      } catch {
        this.kill(child);
      }
    });
    if (this.child === child) this.child = undefined;
  }
}
