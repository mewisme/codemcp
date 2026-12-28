// One Bun kernel: a retained worker process (`<managed bun> <bundled worker>`) per session plus the host side of its control channel.
//
// Channel choice: Bun's child_process IPC with `serialization: "json"`. It is the same on Windows, Linux and macOS (a private
// pipe/socket that the child cannot inherit by accident: a user's `Bun.spawn`/`child_process` children do not receive it), it is
// message framed so a user's stdout/stderr bytes can never be confused with it, and each message is one string that holds one
// NDJSON frame validated by `FrameDecoder` (nonce, strictly increasing sequence, size, depth). A raw extra pipe (fd 3) was tried
// first: Bun on Windows only supports it for synchronous fs calls, which cannot give backpressure.
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ProtocolError } from "@codemcp/protocol";
import { terminateTree, trackRoot, type Termination, type TreeRoot } from "../../proctree.js";
import { encodeFrame, FrameDecoder, FrameError, type Frame, type HostFrameType } from "../frames.js";
import { ToolFailedError, type EvalCell, type EvalCellResult, type EvalDisplay, type KernelEvents, type KernelHandle, type KernelSpec, type KernelToolSpec } from "../types.js";
import { ensureEnvironment, installPackages, InstallError, type InstallOutcome } from "./packages.js";
import { anySignal } from "../../abort-any.js";

/** What the manager's policy says about an install requested by a cell. */
export type InstallDecision = { allow: true } | { allow: false; reason: string };
export type InstallPolicy = (req: { specs: string[]; scripts: boolean }, signal: AbortSignal) => Promise<InstallDecision>;

export interface KernelOptions {
  bunPath: string;
  workerPath: string;
  installPolicy: InstallPolicy;
  graceMs: number;
  handshakeTimeoutMs: number;
  installTimeoutMs: number;
  maxCellOutputBytes: number;
  /** Called once when the kernel is gone for good (disposed or its worker died on its own). */
  release?: () => Promise<void>;
}

interface Worker {
  child: ChildProcess;
  root: TreeRoot | undefined;
  nonce: string;
  decoder: FrameDecoder;
  seq: number;
  /** We are the ones stopping it: its exit is not a death. */
  expected: boolean;
  ready: boolean;
  exitCode: number | null | undefined;
  exitSignal: string | null;
  exited: Promise<void>;
}

interface Run {
  cell: EvalCell;
  events: KernelEvents;
  worker: Worker;
  bytes: number;
  truncated: boolean;
  settle(r: EvalCellResult): void;
  settled: boolean;
  installs: AbortController;
  /** The bridge requests of the cell still waiting, by request id: the cell can abandon one (`kind: "cancel"`) without ending the others. */
  requests: Map<string, AbortController>;
  interrupted: "cancelled" | "timedOut" | undefined;
  startedAt: number;
}

const DISPLAY_TYPES = new Set(["text", "json", "markdown", "table", "image"]);
const MAX_LATE = 64 * 1024;
const MAX_INSTALL_LINES = 500;

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

export class BunKernel implements KernelHandle {
  readonly runtime = "bun" as const;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  private resolveExited!: (v: { code: number | null; signal: string | null }) => void;
  private worker: Worker | undefined;
  private run: Run | undefined;
  private dead = false;
  /** Set when the worker ended on its own: resolves with what stopping the processes it left behind came to. */
  private ending: Promise<Termination | undefined> | undefined;
  private lastRoot: TreeRoot | undefined;
  private late: { stream: "stdout" | "stderr"; text: string }[] = [];
  private lateBytes = 0;
  private firstNonce: string | undefined;
  private readonly pkgDir: string;
  /** Set as soon as `dispose` is asked for: a reset that is under way must not bring a worker back. */
  private disposing = false;

  private constructor(
    private readonly spec: KernelSpec,
    private readonly opt: KernelOptions,
  ) {
    this.exited = new Promise((r) => (this.resolveExited = r));
    this.pkgDir = join(spec.dir, "pkg");
    this.firstNonce = spec.nonce;
  }

  static async start(spec: KernelSpec, opt: KernelOptions, signal: AbortSignal): Promise<BunKernel> {
    if (spec.nonce.length < 16) throw new ProtocolError("InvalidRequest", "the kernel nonce is too short");
    const k = new BunKernel(spec, opt);
    await ensureEnvironment(k.pkgDir);
    await mkdir(join(spec.dir, "tmp"), { recursive: true, mode: 0o700 });
    await k.spawnWorker(signal);
    return k;
  }

  get pid(): number | undefined {
    return this.lastRoot?.pid;
  }

  // ---- process ------------------------------------------------------------------------------------------------------------------

  private env(): Record<string, string> {
    return {
      ...this.spec.env,
      NO_COLOR: "1",
      BUN_INSTALL_CACHE_DIR: join(this.spec.dir, "cache"),
      BUN_TMPDIR: join(this.spec.dir, "tmp"),
      TMPDIR: join(this.spec.dir, "tmp"),
      TEMP: join(this.spec.dir, "tmp"),
      TMP: join(this.spec.dir, "tmp"),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    };
  }

  /** Refuses a worker nobody waits for any more: asked before one is started and again once it is ready. */
  private checkWanted(signal: AbortSignal): void {
    if (this.disposing || this.dead) throw new ProtocolError("Cancelled", "the kernel was stopped");
    if (signal.aborted) throw new ProtocolError("Cancelled", "the kernel start was cancelled");
  }

  private async spawnWorker(signal: AbortSignal): Promise<Worker> {
    this.checkWanted(signal);
    const nonce = this.firstNonce ?? randomBytes(24).toString("hex");
    this.firstNonce = undefined;
    // `--no-install` keeps Bun's runtime auto-install off, so an import of a missing package fails instead of downloading it.
    // `--no-env-file` and the managed cwd keep the workspace's .env and bunfig.toml out of the worker.
    const spawnedAt = Date.now();
    const child = fork(this.opt.workerPath, [], {
      execPath: this.opt.bunPath,
      execArgv: ["--no-install", "--no-env-file"],
      cwd: this.pkgDir,
      env: this.env(),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      serialization: "json",
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const exit = deferred<void>();
    const w: Worker = { child, root: trackRoot(child, spawnedAt), nonce, decoder: new FrameDecoder(nonce, this.spec.maxFrameBytes), seq: 0, expected: false, ready: false, exitCode: undefined, exitSignal: null, exited: exit.promise };
    this.lastRoot = w.root;
    for (const stream of ["stdout", "stderr"] as const) {
      const src = child[stream];
      const dec = new StringDecoder("utf8");
      src?.on("data", (d: Buffer) => this.rawOutput(w, stream, dec.write(d)));
      src?.on("error", () => undefined);
    }
    const ready = deferred<void>();
    child.on("message", (m) => this.onMessage(w, m, ready));
    child.once("error", (e) => ready.reject(new ProtocolError("Internal", `the Bun worker could not be started: ${e.message}`)));
    child.once("exit", (code, sig) => {
      w.exitCode = code;
      w.exitSignal = sig;
      exit.resolve();
      ready.reject(new ProtocolError("Internal", `the Bun worker exited during startup (code ${code ?? "none"}${sig ? `, ${sig}` : ""})`));
      this.onExit(w);
    });
    ready.promise.catch(() => undefined);
    this.send(w, "hello", { maxFrameBytes: this.spec.maxFrameBytes, maxOutputBytes: this.opt.maxCellOutputBytes, pkgDir: this.pkgDir, bridge: this.spec.bridge ?? { enabled: false } });
    const timer = setTimeout(() => ready.reject(new ProtocolError("Internal", "the Bun worker did not complete its handshake in time")), this.opt.handshakeTimeoutMs);
    const onAbort = (): void => ready.reject(new ProtocolError("Cancelled", "the kernel start was cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await ready.promise;
      this.checkWanted(signal);
    } catch (e) {
      w.expected = true;
      if (w.root !== undefined) await terminateTree(w.root, 3000);
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
    this.worker = w;
    return w;
  }

  private send(w: Worker, type: HostFrameType, body: Record<string, unknown>): void {
    if (!w.child.connected) return;
    w.child.send(encodeFrame(w.nonce, ++w.seq, type, body).toString("utf8"), () => undefined);
  }

  private onExit(w: Worker): void {
    if (this.worker === w) this.worker = undefined;
    if (w.expected) return;
    const run = this.run;
    // On POSIX anything the worker left in its process group is stopped; on Windows the tree cannot be found once its root is gone.
    const swept = process.platform === "win32" || w.root === undefined ? Promise.resolve(undefined) : terminateTree(w.root);
    if (run && run.worker === w) {
      void swept.then((termination) =>
        run.settle({
          state: "died",
          exitCode: w.exitCode ?? null,
          error: { name: "KernelDied", message: `the Bun worker exited unexpectedly (code ${w.exitCode ?? "none"}${w.exitSignal ? `, signal ${w.exitSignal}` : ""}); globals are lost` },
          stateLost: true,
          ...(termination ? { termination } : {}),
          elapsedMs: Date.now() - run.startedAt,
        }),
      );
    }
    this.markDead(w, swept);
  }

  /** The kernel is over: nothing runs in it any more, and its end is reported once `swept` is known. */
  private markDead(w: Worker, swept: Promise<Termination | undefined>): void {
    if (this.dead) return;
    this.dead = true;
    this.ending = swept.then((termination) => {
      this.resolveExited({ code: w.exitCode ?? null, signal: w.exitSignal });
      void this.opt.release?.();
      return termination;
    });
  }

  /** Stops a worker we decided to stop (reset, timeout, restart, dispose) and proves the tree is gone. */
  private async stop(w: Worker): Promise<Termination | undefined> {
    w.expected = true;
    if (this.worker === w) this.worker = undefined;
    if (w.root === undefined) return undefined;
    const t = await terminateTree(w.root);
    // A tree kill that a loaded machine did not finish in time leaves the worker running: its own process is ended directly.
    if (w.exitCode === undefined) w.child.kill("SIGKILL");
    await Promise.race([w.exited, new Promise<void>((r) => setTimeout(r, 2000).unref())]);
    return t;
  }

  // ---- frames -------------------------------------------------------------------------------------------------------------------

  private onMessage(w: Worker, m: unknown, ready: Deferred<void>): void {
    if (w.expected) return;
    if (typeof m !== "string") return void this.violation(w, "a control message was not a frame", ready);
    if (m.length > this.spec.maxFrameBytes) return void this.violation(w, "control frame too large", ready);
    let frames: Frame[];
    try {
      frames = w.decoder.push(Buffer.from(`${m}\n`, "utf8"));
    } catch (e) {
      return void this.violation(w, e instanceof FrameError ? e.message : "invalid control frame", ready);
    }
    for (const f of frames) {
      if (f.t === "ready" && !w.ready) {
        if (f["repl"] !== true) {
          w.expected = true;
          ready.reject(new ProtocolError("UnsupportedCapability", `this Bun (${str(f["bun"]) ?? "unknown version"}) cannot keep declarations between cells; a newer Bun is needed`));
          if (w.root !== undefined) void terminateTree(w.root, 3000);
          return;
        }
        w.ready = true;
        ready.resolve();
        continue;
      }
      if (!w.ready) return void this.violation(w, "the worker sent a frame before the handshake", ready);
      this.onFrame(w, f);
    }
  }

  private violation(w: Worker, message: string, ready?: Deferred<void>): void {
    if (w.expected) return;
    w.expected = true;
    ready?.reject(new ProtocolError("Internal", `the Bun worker broke the control protocol: ${message}`));
    const run = this.run;
    if (this.worker === w) this.worker = undefined;
    void (async () => {
      const termination = w.root === undefined ? undefined : await terminateTree(w.root);
      if (run && run.worker === w) {
        run.settle({ state: "died", error: { name: "ProtocolViolation", message: `the kernel was stopped: ${message}` }, stateLost: true, ...(termination ? { termination } : {}), elapsedMs: Date.now() - run.startedAt });
      }
      // The worker is gone for good and its exit was not reported as unexpected (it was expected from here on), so the kernel
      // ends here too: otherwise `exited` never settles and whoever waits for the kernel's end waits forever.
      if (w.ready) this.markDead(w, Promise.resolve(termination));
    })();
  }

  private onFrame(w: Worker, f: Frame): void {
    const run = this.run;
    const c = f["c"];
    // Output may name no cell; a request always names the one whose code makes it.
    if (!run || run.worker !== w || (c !== run.cell.cellId && (c !== null || f.t === "tool_request"))) {
      // Output of an earlier cell that was still running (timers, streams): kept briefly and shown with the next cell.
      if ((f.t === "stdout" || f.t === "stderr") && typeof f["text"] === "string") this.keepLate(f.t, f["text"]);
      return;
    }
    switch (f.t) {
      case "stdout":
      case "stderr": {
        const text = str(f["text"]);
        if (text !== undefined) this.output(run, f.t, text);
        return;
      }
      case "display": {
        const d = obj(f["d"]);
        if (d && typeof d["type"] === "string" && DISPLAY_TYPES.has(d["type"])) run.events.display(d as unknown as EvalDisplay);
        return;
      }
      case "status": {
        const op = str(f["op"]);
        const message = str(f["message"]);
        if (op) run.events.status({ op, ...(message !== undefined ? { message } : {}), ...(f["data"] !== undefined ? { data: f["data"] } : {}) });
        return;
      }
      case "tool_request":
        void this.toolRequest(run, w, f);
        return;
      case "done":
        this.done(run, w, f);
        return;
      default:
        return;
    }
  }

  private output(run: Run, stream: "stdout" | "stderr", text: string): void {
    const bytes = Buffer.byteLength(text);
    if (run.bytes + bytes > this.opt.maxCellOutputBytes) {
      if (!run.truncated) {
        run.truncated = true;
        run.events.status({ op: "output-truncated", message: `Output of this cell is limited to ${this.opt.maxCellOutputBytes} bytes; the rest is dropped.` });
      }
      run.bytes = this.opt.maxCellOutputBytes;
      return;
    }
    run.bytes += bytes;
    if (stream === "stdout") run.events.stdout(text);
    else run.events.stderr(text);
  }

  /** Bytes the worker's own stdout/stderr pipes carry: native output and child processes. They are data, never frames. */
  private rawOutput(w: Worker, stream: "stdout" | "stderr", text: string): void {
    if (text.length === 0) return;
    const run = this.run;
    if (run && run.worker === w) this.output(run, stream, text);
    else this.keepLate(stream, text);
  }

  private keepLate(stream: "stdout" | "stderr", text: string): void {
    if (this.lateBytes >= MAX_LATE) return;
    const room = MAX_LATE - this.lateBytes;
    const piece = text.length > room ? text.slice(0, room) : text;
    this.lateBytes += piece.length;
    this.late.push({ stream, text: piece });
  }

  private done(run: Run, w: Worker, f: Frame): void {
    const e = obj(f["error"]);
    const error = e && typeof e["name"] === "string" && typeof e["message"] === "string" ? { name: e["name"], message: e["message"], ...(typeof e["traceback"] === "string" && e["traceback"] ? { traceback: e["traceback"] } : {}) } : undefined;
    const reported = f["state"];
    let state: EvalCellResult["state"] = reported === "failed" ? "failed" : reported === "cancelled" ? (run.interrupted ?? "cancelled") : "completed";
    if (state === "completed" && reported !== "completed") state = "failed";
    if (f["restart"] === true) {
      // A package changed that the worker cannot reload: the worker is replaced after this cell, so its globals are gone.
      void this.restartAfter(run, w, { state, ...(error ? { error } : {}) });
      return;
    }
    run.settle({ state, ...(error ? { error } : {}), stateLost: false, elapsedMs: Date.now() - run.startedAt });
  }

  private async restartAfter(run: Run, w: Worker, partial: Pick<EvalCellResult, "state" | "error">): Promise<void> {
    run.events.status({ op: "worker-restarted", message: "Worker restarted; globals cleared" });
    run.events.stderr("[codemcp] Worker restarted; globals cleared\n");
    this.send(w, "shutdown", {});
    const termination = await this.stop(w);
    run.settle({ ...partial, stateLost: true, ...(termination ? { termination } : {}), elapsedMs: Date.now() - run.startedAt });
  }

  // ---- package installs --------------------------------------------------------------------------------------------------------------

  /** A cell's request of the capability bridge (tool calls, the list of tools, kernel-defined tools). The answer is typed; one that comes after the cell ended is dropped. */
  private async bridgeRequest(run: Run, w: Worker, f: Frame, id: string): Promise<void> {
    if (f["kind"] === "cancel") {
      run.requests.get(str(f["target"]) ?? "")?.abort();
      return;
    }
    const own = new AbortController();
    run.requests.set(id, own);
    const signal = anySignal([run.installs.signal, own.signal]);
    const ev = run.events;
    const unsupported = (): never => {
      throw new ProtocolError("UnsupportedCapability", "calling CodeMCP tools from eval cells is not available in this host");
    };
    try {
      let result: unknown;
      switch (f["kind"]) {
        case "call": {
          const args = f["args"];
          if (typeof f["tool"] !== "string" || typeof args !== "object" || args === null || Array.isArray(args)) throw new ProtocolError("InvalidRequest", "a tool call needs a tool name and an object of arguments");
          result = await (ev.toolCall ?? unsupported)({ requestId: id, tool: f["tool"], args: args as Record<string, unknown> }, signal);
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
          await (ev.toolUnregister ?? unsupported)(str(f["name"]) ?? "", signal);
          result = {};
          break;
        default:
          throw new ProtocolError("InvalidRequest", "unknown bridge request");
      }
      if (signal.aborted || run.settled || this.run !== run) return;
      this.send(w, "tool_reply", { id, ok: true, result });
    } catch (e) {
      if (signal.aborted || run.settled || this.run !== run) return;
      const err = e instanceof ProtocolError || e instanceof ToolFailedError ? e : new ProtocolError("Internal", "the tool call failed");
      this.send(w, "tool_reply", { id, ok: false, error: { code: err.code, message: err.message.slice(0, 2000) } });
    } finally {
      run.requests.delete(id);
    }
  }

  private async toolRequest(run: Run, w: Worker, f: Frame): Promise<void> {
    const id = str(f["id"]);
    if (id === undefined) return;
    if (f["bridge"] === true) return this.bridgeRequest(run, w, f, id);
    const reply = (body: Record<string, unknown>): void => this.send(w, "tool_reply", { id, ...body });
    const args = obj(f["args"]);
    if (f["tool"] !== "package.install" || !args || !Array.isArray(args["specs"]) || !args["specs"].every((s) => typeof s === "string")) {
      reply({ ok: false, error: { code: "invalid", message: "unknown tool request" } });
      return;
    }
    const specs = args["specs"] as string[];
    const scripts = args["scripts"] === true;
    try {
      const decision = await this.opt.installPolicy({ specs, scripts }, run.installs.signal);
      if (!decision.allow) throw new InstallError("denied", decision.reason);
      run.events.status({ op: "install", message: `Installing ${specs.join(", ")}${scripts ? " (lifecycle scripts allowed)" : ""}` });
      let lines = 0;
      const outcome: InstallOutcome = await installPackages({
        bunPath: this.opt.bunPath,
        pkgDir: this.pkgDir,
        kernelDir: this.spec.dir,
        env: this.env(),
        specs,
        scripts,
        timeoutMs: this.opt.installTimeoutMs,
        signal: run.installs.signal,
        onLine: (line) => {
          if (++lines <= MAX_INSTALL_LINES) run.events.status({ op: "install", message: line });
        },
      });
      run.events.status({ op: "install", message: `Installed ${outcome.installed.map((p) => `${p.name}@${p.version}`).join(", ") || "nothing new"}`, data: outcome });
      reply({ ok: true, installed: outcome.installed, updated: outcome.updated });
    } catch (e) {
      const err = e instanceof InstallError ? e : new InstallError("failed", e instanceof Error ? e.message : "the install failed");
      run.events.status({ op: "install", message: `Install failed: ${err.message}`, data: { code: err.code, retryable: err.retryable } });
      reply({ ok: false, error: { code: err.code, message: err.message, retryable: err.retryable } });
    }
  }

  // ---- KernelHandle -------------------------------------------------------------------------------------------------------------------

  async execute(cell: EvalCell, events: KernelEvents, signal: AbortSignal): Promise<EvalCellResult> {
    const startedAt = Date.now();
    const elapsed = (): number => Date.now() - startedAt;
    if (this.dead) return { state: "died", error: { name: "KernelDied", message: "the Bun kernel is no longer running" }, stateLost: true, elapsedMs: 0 };
    if (this.run) return { state: "failed", error: { name: "Busy", message: "this kernel is already running a cell" }, stateLost: false, elapsedMs: 0 };
    let w = this.worker;
    let respawned = false;
    if (!w) {
      try {
        w = await this.spawnWorker(signal);
        respawned = true;
      } catch (e) {
        return { state: signal.aborted ? "cancelled" : "failed", error: { name: "WorkerStartFailed", message: e instanceof Error ? e.message : "the Bun worker could not be started" }, stateLost: true, elapsedMs: elapsed() };
      }
    }
    const worker = w;
    const done = deferred<EvalCellResult>();
    const run: Run = {
      cell,
      events,
      worker,
      bytes: 0,
      truncated: false,
      settled: false,
      installs: new AbortController(),
      requests: new Map(),
      interrupted: undefined,
      startedAt,
      settle: (r) => {
        if (run.settled) return;
        run.settled = true;
        done.resolve(r);
      },
    };
    this.run = run;
    for (const l of this.late.splice(0)) this.output(run, l.stream, l.text);
    this.lateBytes = 0;
    this.send(worker, "execute", { c: cell.cellId, language: cell.language === "ts" ? "ts" : "js", code: cell.code, cwd: cell.cwd });

    let grace: NodeJS.Timeout | undefined;
    const interrupt = (why: "cancelled" | "timedOut"): void => {
      if (run.settled || run.interrupted) return;
      run.interrupted = why;
      run.installs.abort();
      this.send(worker, "interrupt", { c: cell.cellId });
      // A worker that does not answer (a synchronous loop) cannot be stopped politely: its whole tree is killed.
      grace = setTimeout(() => {
        void (async () => {
          const termination = await this.stop(worker);
          run.settle({ state: why, stateLost: true, ...(termination ? { termination } : {}), elapsedMs: elapsed() });
        })();
      }, this.opt.graceMs);
    };
    const timer = cell.timeoutMs > 0 ? setTimeout(() => interrupt("timedOut"), cell.timeoutMs) : undefined;
    const onAbort = (): void => interrupt("cancelled");
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    try {
      const r = await done.promise;
      return respawned && r.state !== "died" ? { ...r, stateLost: true } : r;
    } finally {
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      signal.removeEventListener("abort", onAbort);
      run.installs.abort();
      if (this.run === run) this.run = undefined;
    }
  }

  async reset(): Promise<void> {
    if (this.dead) throw new ProtocolError("Conflict", "the Bun kernel is no longer running");
    const run = this.run;
    const w = this.worker;
    if (w) {
      this.send(w, "shutdown", {});
      const termination = await this.stop(w);
      if (run && run.worker === w) run.settle({ state: "cancelled", error: { name: "Reset", message: "the kernel was reset" }, stateLost: true, ...(termination ? { termination } : {}), elapsedMs: Date.now() - run.startedAt });
    }
    await this.spawnWorker(new AbortController().signal);
  }

  async dispose(): Promise<Termination | undefined> {
    if (this.ending) return this.ending;
    this.disposing = true;
    const w = this.worker;
    const run = this.run;
    let termination: Termination | undefined;
    if (w) {
      termination = await this.stop(w);
    } else if (this.lastRoot !== undefined && !this.dead) {
      termination = await terminateTree(this.lastRoot);
    }
    if (run) run.settle({ state: "cancelled", error: { name: "Disposed", message: "the kernel was stopped" }, stateLost: true, ...(termination ? { termination } : {}), elapsedMs: Date.now() - run.startedAt });
    if (!this.dead) {
      this.dead = true;
      this.resolveExited({ code: w?.exitCode ?? null, signal: w?.exitSignal ?? null });
      await this.opt.release?.();
    }
    return termination;
  }
}
