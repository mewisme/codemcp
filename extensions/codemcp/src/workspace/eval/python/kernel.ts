// One retained CPython process (runner.py) driven over a private control channel.
//
// Transport: two inherited pipes carry NDJSON control frames, descriptor 3 host to kernel and 4 kernel to host. stdin is the
// null device and stdout/stderr are separate pipes that are never parsed as frames, so text printed by user code, by child
// processes or by `input()` cannot forge, steal or reorder a frame. The per-kernel nonce travels in the first frame on that
// private channel, not in argv or the environment. Output of child processes (which inherit the raw pipes) is cut into cells by a
// random marker the runner writes to both pipes right before `done`.
import { spawn, type ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { join } from "node:path";
import { ProtocolError } from "@codemcp/protocol";
import { terminateTree, trackRoot, type Termination, type TreeRoot } from "../../proctree.js";
import { FrameDecoder, FrameError, encodeFrame, type Frame, type HostFrameType } from "../frames.js";
import { ToolFailedError, type EvalCell, type EvalCellResult, type EvalDisplay, type KernelEvents, type KernelHandle, type KernelSpec, type KernelToolSpec } from "../types.js";
import type { Interpreter } from "./resolver.js";
import { anySignal } from "../../abort-any.js";

export interface KernelConfig {
  interpreter: Interpreter;
  runnerPath: string;
  spec: KernelSpec;
  roots: readonly string[];
  allowProjectPip: boolean;
  /** Per cell, text beyond this many bytes is dropped (and reported) instead of buffered or forwarded. */
  maxOutputBytes: number;
  /** How long a cooperative interrupt may take before the process tree is killed. */
  interruptGraceMs: number;
  /** Largest host → kernel frame (a cell's source travels in one). */
  hostMaxFrameBytes: number;
  startupTimeoutMs: number;
  /** Releases what protects the interpreter from cleanup; called once the kernel process is gone. */
  release?: () => Promise<void>;
}

const MARKER_PREFIX = Buffer.from([0x00, 0x1e, 0x43, 0x4d, 0x58, 0x3a]); // NUL RS "CMX:"
const MARKER_SUFFIX = Buffer.from([0x1e, 0x00]);
const MARKER_HEX = 32;
const MARKER_LEN = MARKER_PREFIX.length + MARKER_HEX + MARKER_SUFFIX.length;
const HEX = /^[0-9a-f]+$/;
const MARKER_WAIT_MS = 2000;
const DISPLAY_TYPES = new Set(["text", "json", "markdown", "table", "image"]);

/** Cuts the end-of-cell markers out of a raw output stream. Bytes that merely look like the start of one are released unchanged. */
export class RawScanner {
  readonly seen = new Set<string>();
  private held: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    const buf = this.held.length > 0 ? Buffer.concat([this.held, chunk]) : chunk;
    this.held = Buffer.alloc(0);
    const out: Buffer[] = [];
    let pos = 0;
    for (;;) {
      const i = buf.indexOf(MARKER_PREFIX, pos);
      if (i < 0) {
        let k = Math.min(MARKER_PREFIX.length - 1, buf.length - pos);
        while (k > 0 && !buf.subarray(buf.length - k).equals(MARKER_PREFIX.subarray(0, k))) k--;
        if (buf.length - pos - k > 0) out.push(buf.subarray(pos, buf.length - k));
        if (k > 0) this.held = Buffer.from(buf.subarray(buf.length - k));
        return out;
      }
      if (buf.length - i < MARKER_LEN) {
        if (i > pos) out.push(buf.subarray(pos, i));
        this.held = Buffer.from(buf.subarray(i));
        return out;
      }
      const hex = buf.subarray(i + MARKER_PREFIX.length, i + MARKER_PREFIX.length + MARKER_HEX).toString("latin1");
      const tail = buf.subarray(i + MARKER_LEN - MARKER_SUFFIX.length, i + MARKER_LEN);
      if (HEX.test(hex) && tail.equals(MARKER_SUFFIX)) {
        if (i > pos) out.push(buf.subarray(pos, i));
        this.seen.add(hex);
        pos = i + MARKER_LEN;
      } else {
        out.push(buf.subarray(pos, i + 1));
        pos = i + 1;
      }
    }
  }

  /** Whatever is still held back at the end of the stream. */
  end(): Buffer {
    const h = this.held;
    this.held = Buffer.alloc(0);
    return h;
  }
}

interface DoneFrame {
  state: string;
  exitCode?: number;
  dropped: number;
  marker: string;
}

interface Active {
  id: string;
  events: KernelEvents;
  bytes: number;
  dropped: number;
  error?: { name: string; message: string; traceback?: string };
  done?: DoneFrame;
  stopKind?: "cancelled" | "timedOut";
  escalating: boolean;
  /** Aborted when the cell ends or is stopped: it ends the tool calls of the cell that are still waiting. */
  life: AbortController;
  /** The tool requests of the cell still waiting, by request id: the cell can abandon one (`kind: "cancel"`) without ending the others. */
  requests: Map<string, AbortController>;
  finish(r: EvalCellResult): void;
}

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/** A kernel that has started and said `ready`. */
export class PythonKernel implements KernelHandle {
  readonly runtime = "python" as const;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  private readonly decoder: FrameDecoder;
  private readonly out = new RawScanner();
  private readonly err = new RawScanner();
  private readonly outText = new StringDecoder("utf8");
  private readonly errText = new StringDecoder("utf8");
  private hostSeq = 0;
  private active: Active | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private killing: Promise<Termination> | undefined;
  private disposing: Promise<Termination | undefined> | undefined;
  private exitInfo: { code: number | null; signal: string | null } | undefined;
  private violation: string | undefined;
  private resets = new Map<string, () => void>();
  private resetCount = 0;
  private markerCheck: (() => void) | undefined;

  /** The interpreter itself when `child` is only the launcher of a Windows virtual environment, which starts it as its child. */
  private launched: Pick<TreeRoot, "pid" | "spawnedAt"> | undefined;

  private constructor(private readonly child: ChildProcess, private readonly root: TreeRoot | undefined, private readonly cfg: KernelConfig, readonly info: { python: string; features: Record<string, boolean> }, decoder: FrameDecoder, exited: PythonKernel["exited"]) {
    this.decoder = decoder;
    this.exited = exited;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** Spawns the runner, performs the handshake and returns the live kernel. */
  static async launch(cfg: KernelConfig, signal: AbortSignal): Promise<PythonKernel> {
    const { spec, interpreter } = cfg;
    const env: NodeJS.ProcessEnv = { ...spec.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" };
    if (process.platform === "win32") for (const k of ["SystemRoot", "SYSTEMROOT"]) if (env[k] === undefined && process.env[k] !== undefined) env[k] = process.env[k];
    // The interpreter reads its own location, and the runner never needs a startup hook of the user's.
    delete env["PYTHONSTARTUP"];
    const spawnedAt = Date.now();
    const child = spawn(interpreter.executable, ["-u", "-X", "utf8", cfg.runnerPath], {
      cwd: spec.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
      detached: process.platform !== "win32", // its own process group: the whole tree can be signalled without touching the host
      windowsHide: true,
    });
    const root = trackRoot(child, spawnedAt);
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.once("exit", (code, sig) => resolve({ code, signal: sig }));
      child.once("error", () => resolve({ code: null, signal: null }));
    });
    if (child.pid === undefined || !child.stdio[3] || !child.stdio[4]) {
      throw new ProtocolError("UnsupportedCapability", "the Python interpreter could not be started");
    }
    const kernel = new PythonKernel(child, root, cfg, { python: interpreter.version, features: {} }, new FrameDecoder(spec.nonce, spec.maxFrameBytes), exited);
    let readyFrame: Frame | undefined;
    const ready = new Promise<void>((resolve, reject) => {
      kernel.onReady = (f) => {
        readyFrame = f;
        resolve();
      };
      void exited.then(() => reject(new ProtocolError("Internal", "the Python kernel exited during startup")));
    });
    ready.catch(() => undefined);
    kernel.attach();
    kernel.sendHost("hello", {
      roots: [...cfg.roots],
      siteDir: join(spec.dir, "site"),
      cwd: spec.cwd,
      maxFrame: spec.maxFrameBytes,
      hostMaxFrame: cfg.hostMaxFrameBytes,
      allowProjectPip: cfg.allowProjectPip,
      bridge: spec.bridge ?? { enabled: false },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        ready,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ProtocolError("DeadlineExceeded", "the Python kernel did not become ready in time")), cfg.startupTimeoutMs);
        }),
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(new ProtocolError("Cancelled", "startup was cancelled"));
          signal.addEventListener("abort", () => reject(new ProtocolError("Cancelled", "startup was cancelled")), { once: true });
        }),
      ]);
    } catch (e) {
      await kernel.kill();
      throw e instanceof ProtocolError ? e : new ProtocolError("Internal", "the Python kernel failed to start");
    } finally {
      clearTimeout(timer);
    }
    const feats = (readyFrame as Frame | undefined)?.["features"];
    if (feats && typeof feats === "object") kernel.info.features = Object.fromEntries(Object.entries(feats as Record<string, unknown>).map(([k, v]) => [k, v === true]));
    const v = (readyFrame as Frame | undefined)?.["python"];
    if (typeof v === "string") kernel.info.python = v;
    const pid = (readyFrame as Frame | undefined)?.["pid"];
    // No cell has run yet: whatever a cell starts is younger than this moment.
    if (process.platform === "win32" && typeof pid === "number" && Number.isSafeInteger(pid) && pid !== child.pid) kernel.launched = { pid, spawnedAt: Date.now() };
    return kernel;
  }

  private onReady: ((f: Frame) => void) | undefined;

  private attach(): void {
    const control = this.child.stdio[4] as unknown as Readable;
    control.on("data", (chunk: Buffer) => this.onControl(chunk));
    control.on("error", () => undefined);
    const raw = (scanner: RawScanner, dec: StringDecoder, kind: "stdout" | "stderr") => (chunk: Buffer) => {
      for (const piece of scanner.push(chunk)) this.deliver(kind, dec.write(piece));
      this.markerCheck?.();
    };
    this.child.stdout?.on("data", raw(this.out, this.outText, "stdout"));
    this.child.stderr?.on("data", raw(this.err, this.errText, "stderr"));
    this.child.stdout?.on("error", () => undefined);
    this.child.stderr?.on("error", () => undefined);
    void this.exited.then((info) => {
      void this.cfg.release?.();
      this.onExit(info);
    });
  }

  private sendHost(type: HostFrameType, body: Record<string, unknown>): void {
    if (this.exitInfo !== undefined) return;
    const control = this.child.stdio[3] as unknown as Writable;
    this.hostSeq += 1;
    control.write(encodeFrame(this.cfg.spec.nonce, this.hostSeq, type, body));
  }

  // ---- incoming ---------------------------------------------------------------------------------------------------
  private onControl(chunk: Buffer): void {
    let frames: Frame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (e) {
      this.violation = e instanceof FrameError ? `control channel violation (${e.reason})` : "control channel violation";
      void this.kill();
      return;
    }
    for (const f of frames) this.onFrame(f);
  }

  private deliver(kind: "stdout" | "stderr", text: string): void {
    const a = this.active;
    if (a === undefined || text.length === 0) return;
    const cost = Buffer.byteLength(text, "utf8");
    const room = this.cfg.maxOutputBytes - a.bytes;
    if (cost > room) {
      a.dropped += cost - Math.max(room, 0);
      if (room <= 0) return;
      text = Buffer.from(text, "utf8").subarray(0, room).toString("utf8").replace(/\uFFFD+$/, "");
      a.bytes = this.cfg.maxOutputBytes;
    } else {
      a.bytes += cost;
    }
    a.events[kind](text);
  }

  private onFrame(f: Frame): void {
    if (f.t === "ready") return this.onReady?.(f);
    const a = this.active;
    if (f.t === "tool_request") {
      // A request that no running cell owns (a thread of an earlier cell) is answered, so nothing waits for it forever.
      if (a === undefined || f["id"] !== a.id) this.replyTool(f, { ok: false, error: { code: "Cancelled", message: "no cell is running; the tool call was dropped" } });
      else if (f["kind"] === "cancel") a.requests.get(str(f["target"], 64))?.abort();
      else void this.toolRequest(a, f);
      return;
    }
    if (f.t === "done" && typeof f["id"] === "string" && this.resets.has(f["id"])) {
      this.resets.get(f["id"])?.();
      return;
    }
    if (a === undefined || f["id"] !== a.id) return;
    switch (f.t) {
      case "stdout":
      case "stderr":
        if (typeof f["text"] === "string") this.deliver(f.t, f["text"]);
        return;
      case "display": {
        const d = f["display"] as Record<string, unknown> | undefined;
        if (d && typeof d["type"] === "string" && DISPLAY_TYPES.has(d["type"])) {
          const display: EvalDisplay = { type: d["type"] as EvalDisplay["type"] };
          if ("data" in d) display.data = d["data"];
          if (typeof d["mime"] === "string") display.mime = d["mime"];
          if (typeof d["title"] === "string") display.title = d["title"];
          if (typeof d["summary"] === "string") display.summary = d["summary"].slice(0, 300);
          a.events.display(display);
        }
        return;
      }
      case "status":
        if (typeof f["op"] === "string") {
          const s: { op: string; message?: string; data?: unknown } = { op: f["op"].slice(0, 64) };
          if (typeof f["message"] === "string") s.message = f["message"];
          if ("data" in f) s.data = f["data"];
          a.events.status(s);
        }
        return;
      case "error": {
        const e: { name: string; message: string; traceback?: string } = { name: str(f["name"], 200) || "Error", message: str(f["message"], 16000) };
        if (typeof f["traceback"] === "string") e.traceback = f["traceback"].slice(0, 131072);
        a.error = e;
        return;
      }
      case "done":
        a.done = { state: str(f["state"], 32), dropped: typeof f["dropped"] === "number" ? f["dropped"] : 0, marker: str(f["marker"], 64), ...(typeof f["exitCode"] === "number" ? { exitCode: f["exitCode"] } : {}) };
        this.afterDone(a);
        return;
      default:
        return;
    }
  }

  private replyTool(f: Frame, body: Record<string, unknown>): void {
    const rid = f["rid"];
    if (typeof rid === "string" && rid.length > 0 && rid.length <= 64) this.sendHost("tool_reply", { rid, ...body });
  }

  /**
   * A cell asks the host for something of the capability bridge. The answer is typed (`ok` or an error code); a cell that ended or
   * was stopped meanwhile gets nothing, and nothing is delivered to a later cell.
   */
  private async toolRequest(a: Active, f: Frame): Promise<void> {
    const own = new AbortController();
    const rid = str(f["rid"], 64);
    a.requests.set(rid, own);
    const signal = anySignal([a.life.signal, own.signal]);
    const ev = a.events;
    const unsupported = (): never => {
      throw new ProtocolError("UnsupportedCapability", "calling CodeMCP tools from eval cells is not available in this host");
    };
    try {
      let result: unknown;
      switch (f["kind"]) {
        case "call": {
          const args = f["args"];
          if (typeof f["tool"] !== "string" || typeof args !== "object" || args === null || Array.isArray(args)) throw new ProtocolError("InvalidRequest", "a tool call needs a tool name and an object of arguments");
          result = await (ev.toolCall ?? unsupported)({ requestId: str(f["rid"], 64), tool: f["tool"], args: args as Record<string, unknown> }, signal);
          break;
        }
        case "list":
          result = { tools: await (ev.toolList ?? unsupported)(signal) };
          break;
        case "register": {
          const spec = f["spec"];
          if (typeof spec !== "object" || spec === null || Array.isArray(spec)) throw new ProtocolError("InvalidRequest", "a tool definition must be an object");
          result = await (ev.toolRegister ?? unsupported)(spec as KernelToolSpec, signal);
          break;
        }
        case "unregister":
          await (ev.toolUnregister ?? unsupported)(str(f["name"], 64), signal);
          result = {};
          break;
        default:
          throw new ProtocolError("InvalidRequest", "unknown bridge request");
      }
      if (signal.aborted || this.active !== a) return;
      this.replyTool(f, { ok: true, result });
    } catch (e) {
      if (signal.aborted || this.active !== a) return;
      const err = e instanceof ProtocolError || e instanceof ToolFailedError ? e : new ProtocolError("Internal", "the tool call failed");
      this.replyTool(f, { ok: false, error: { code: err.code, message: err.message.slice(0, 2000) } });
    } finally {
      a.requests.delete(rid);
    }
  }

  /** `done` arrived on the control channel; the raw pipes may still hold the end of the cell's child output, so wait for the marker. */
  private afterDone(a: Active): void {
    const marker = a.done?.marker ?? "";
    const complete = (): boolean => this.out.seen.has(marker) && this.err.seen.has(marker);
    const finish = (): void => {
      this.markerCheck = undefined;
      clearTimeout(timer);
      this.out.seen.delete(marker);
      this.err.seen.delete(marker);
      this.settleDone(a);
    };
    const timer = setTimeout(finish, MARKER_WAIT_MS);
    if (complete()) return finish();
    this.markerCheck = () => {
      if (complete()) finish();
    };
  }

  private settleDone(a: Active): void {
    const d = a.done as DoneFrame;
    const dropped = a.dropped + d.dropped;
    if (dropped > 0) a.events.status({ op: "output_truncated", message: `${dropped} bytes of output were dropped (limit ${this.cfg.maxOutputBytes} bytes per cell)`, data: { droppedBytes: dropped } });
    const base = { stateLost: false, elapsedMs: 0 };
    if (d.state === "interrupted") return a.finish({ ...base, state: a.stopKind ?? "cancelled" });
    if (d.state === "failed") return a.finish({ ...base, state: "failed", ...(a.error ? { error: a.error } : {}), ...(d.exitCode !== undefined ? { exitCode: d.exitCode } : {}) });
    a.finish({ ...base, state: "completed", ...(d.exitCode !== undefined ? { exitCode: d.exitCode } : {}) });
  }

  private onExit(info: { code: number | null; signal: string | null }): void {
    this.exitInfo = info;
    for (const done of this.resets.values()) done();
    const a = this.active;
    if (a === undefined || a.escalating) return;
    a.escalating = true;
    const message = this.violation ?? `the Python kernel exited unexpectedly (${info.signal ? `signal ${info.signal}` : `exit code ${info.code ?? "unknown"}`}); its variables are lost`;
    // What the kernel left running is stopped before its end is reported.
    void this.kill().then((termination) => a.finish({ state: "died", exitCode: info.code, stateLost: true, elapsedMs: 0, error: { name: this.violation ? "ProtocolViolation" : "KernelDied", message }, termination }));
  }

  // ---- running cells ----------------------------------------------------------------------------------------------
  execute(cell: EvalCell, events: KernelEvents, signal: AbortSignal): Promise<EvalCellResult> {
    const run = this.queue.then(() => this.executeNow(cell, events, signal));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private executeNow(cell: EvalCell, events: KernelEvents, signal: AbortSignal): Promise<EvalCellResult> {
    const t0 = Date.now();
    const stamp = (r: EvalCellResult): EvalCellResult => ({ ...r, elapsedMs: Date.now() - t0 });
    if (this.exitInfo !== undefined) {
      return Promise.resolve(stamp({ state: "died", exitCode: this.exitInfo.code, stateLost: true, elapsedMs: 0, error: { name: "KernelDied", message: "the Python kernel is not running; its variables are lost" } }));
    }
    if (signal.aborted) return Promise.resolve(stamp({ state: "cancelled", stateLost: false, elapsedMs: 0 }));
    if (Buffer.byteLength(cell.code, "utf8") > this.cfg.hostMaxFrameBytes - 65536) {
      return Promise.resolve(stamp({ state: "failed", stateLost: false, elapsedMs: 0, error: { name: "CellTooLarge", message: "the cell source is larger than the kernel accepts" } }));
    }
    return new Promise<EvalCellResult>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      let grace: NodeJS.Timeout | undefined;
      let resend: NodeJS.Timeout | undefined;
      const a: Active = {
        id: cell.cellId,
        events,
        bytes: 0,
        dropped: 0,
        escalating: false,
        life: new AbortController(),
        requests: new Map(),
        finish: (r) => {
          if (this.active !== a) return;
          this.active = undefined;
          a.life.abort();
          clearTimeout(timer);
          clearTimeout(grace);
          clearTimeout(resend);
          signal.removeEventListener("abort", onAbort);
          resolve(stamp(r));
        },
      };
      const stop = (kind: "cancelled" | "timedOut"): void => {
        if (a.stopKind !== undefined || this.active !== a) return;
        a.stopKind = kind;
        a.life.abort(); // tool calls still waiting are cancelled; a late answer is dropped
        this.sendHost("interrupt", { id: a.id });
        resend = setTimeout(() => this.sendHost("interrupt", { id: a.id }), Math.floor(this.cfg.interruptGraceMs / 2));
        grace = setTimeout(() => {
          if (this.active !== a || a.done !== undefined) return;
          a.escalating = true;
          void this.kill().then((termination) => a.finish({ state: kind, exitCode: null, stateLost: true, elapsedMs: 0, termination }));
        }, this.cfg.interruptGraceMs);
      };
      const onAbort = (): void => stop("cancelled");
      this.active = a;
      signal.addEventListener("abort", onAbort, { once: true });
      if (cell.timeoutMs > 0) timer = setTimeout(() => stop("timedOut"), cell.timeoutMs);
      this.sendHost("execute", { id: cell.cellId, code: cell.code, ...(cell.title !== undefined ? { title: cell.title } : {}), cwd: cell.cwd, maxOutputBytes: this.cfg.maxOutputBytes });
    });
  }

  reset(): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.exitInfo !== undefined) throw new Error("the Python kernel is not running");
      const id = `reset-${(this.resetCount += 1)}`;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 15000);
        this.resets.set(id, () => {
          clearTimeout(timer);
          resolve();
        });
        this.sendHost("reset", { id });
      });
      this.resets.delete(id);
      if (this.exitInfo !== undefined) throw new Error("the Python kernel exited during reset");
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private kill(): Promise<Termination> {
    // Once the launcher has ended, what the kernel left running is found by the interpreter's pid, not by the launcher's.
    const root = this.launched !== undefined && this.root?.exitedAt !== undefined ? { ...this.launched, exitedAt: this.root.exitedAt } : this.root;
    this.killing ??= root === undefined ? Promise.resolve({ outcome: "gone", survivors: 0, method: process.platform === "win32" ? "taskkill" : "process-group" } as Termination) : terminateTree(root);
    return this.killing;
  }

  dispose(): Promise<Termination | undefined> {
    this.disposing ??= (async () => {
      const t = await this.kill();
      // A tree kill that a loaded machine did not finish in time leaves the kernel running: its own process is ended directly.
      if (this.exitInfo === undefined) this.child.kill("SIGKILL");
      await this.exited;
      return t;
    })();
    return this.disposing;
  }
}
