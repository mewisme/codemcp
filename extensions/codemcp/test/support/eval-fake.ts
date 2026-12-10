// TEST DOUBLE of an Eval backend. It runs no language: a cell's `code` is a JSON list of operations (`{"out":"x"}`, `{"set":["a",1]}`,
// `{"sleep":50}`, `{"hang":true}`, `{"crash":true}` ...) executed by an in-process "kernel" that keeps globals, honours abort the way
// a cooperative backend does (or ignores it when `stubborn`), and reports a configurable termination when disposed. The real manager,
// registry, output pipeline and operations code run on top of it; the real language backends have their own tests.
import { spawn, type ChildProcess } from "node:child_process";
import { ProtocolError } from "@codemcp/protocol";
import type { Termination } from "../../src/workspace/proctree.js";
import { terminateTree } from "../../src/workspace/proctree.js";
import type { BackendStatus, EvalBackend, EvalCell, EvalCellResult, EvalDisplay, EvalRuntime, KernelEvents, KernelHandle, KernelSpec } from "../../src/workspace/eval/types.js";

export type Op =
  | { out: string }
  | { err: string }
  | { display: EvalDisplay }
  | { set: [string, unknown] }
  | { get: string }
  | { sleep: number }
  | { hang: true }
  | { crash: true }
  | { fail: string }
  | { tool: string }
  | { spec: true }
  | { exitKernel: true }
  /** The kernel dies and the backend itself already swept and verified its tree (Python on POSIX), so the result carries a termination. */
  | { crashSwept: true }
  | { repeat: [string, number] }
  | { bulk: { type: "text" | "markdown" | "image"; mime?: string; ch: string; count: number } };

export const cell = (...ops: Op[]): string => JSON.stringify(ops);

const GONE: Termination = { outcome: "gone", survivors: 0, method: "process-group" };
const sleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((r) => { const t = setTimeout(r, ms); signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });

export class FakeKernel implements KernelHandle {
  readonly runtime: EvalRuntime;
  globals = new Map<string, unknown>();
  alive = true;
  disposed = false;
  resets = 0;
  executed: string[] = [];
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  private exitNow: (v: { code: number | null; signal: string | null }) => void = () => undefined;
  private release: (() => void) | undefined;
  private child: ChildProcess | undefined;

  constructor(readonly backend: FakeBackend, readonly spec: KernelSpec) {
    this.runtime = spec.runtime;
    this.exited = new Promise((r) => (this.exitNow = r));
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** Starts a real child process tree (a node process that starts a grandchild) so a kill can be checked against the operating system. */
  async spawnTree(): Promise<{ pid: number; grandchild: number }> {
    const script = "const {spawn}=require('node:child_process');const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});process.stdout.write(String(g.pid)+'\\n');setInterval(()=>{},1000)";
    this.child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"], detached: process.platform !== "win32", windowsHide: true });
    const grandchild = await new Promise<number>((resolve) => this.child!.stdout!.once("data", (b: Buffer) => resolve(Number(b.toString().trim()))));
    return { pid: this.child.pid!, grandchild };
  }

  async execute(c: EvalCell, events: KernelEvents, signal: AbortSignal): Promise<EvalCellResult> {
    const started = Date.now();
    this.backend.running++;
    this.backend.maxRunning = Math.max(this.backend.maxRunning, this.backend.running);
    this.backend.log.push(`start ${c.cellId}`);
    this.executed.push(c.code);
    const done = (r: Partial<EvalCellResult> & { state: EvalCellResult["state"] }): EvalCellResult => ({ stateLost: false, elapsedMs: Date.now() - started, ...r });
    try {
      const ops = JSON.parse(c.code) as Op[];
      for (const op of ops) {
        if (!this.alive) return done({ state: "died", stateLost: true });
        if (signal.aborted && !this.backend.stubborn) return done({ state: "cancelled" });
        if ("out" in op) events.stdout(op.out);
        else if ("err" in op) events.stderr(op.err);
        else if ("display" in op) events.display(op.display);
        else if ("set" in op) this.globals.set(op.set[0], op.set[1]);
        else if ("get" in op) events.stdout(`${op.get}=${JSON.stringify(this.globals.get(op.get) ?? null)}\n`);
        else if ("repeat" in op) for (let i = 0; i < op.repeat[1]; i++) events.stdout(op.repeat[0]);
        else if ("bulk" in op) events.display({ type: op.bulk.type, data: op.bulk.ch.repeat(op.bulk.count), ...(op.bulk.mime !== undefined ? { mime: op.bulk.mime } : {}) });
        else if ("sleep" in op) await Promise.race([sleep(op.sleep, this.backend.stubborn ? new AbortController().signal : signal), this.killed()]);
        else if ("hang" in op) await Promise.race([new Promise<void>((r) => { this.release = r; if (!this.backend.stubborn) signal.addEventListener("abort", () => r(), { once: true }); }), this.killed()]);
        else if ("crash" in op) {
          this.die(137);
          return done({ state: "died", stateLost: true, exitCode: null });
        } else if ("crashSwept" in op) {
          this.die(137);
          return done({ state: "died", stateLost: true, exitCode: null, termination: { outcome: "gone", survivors: 0, method: "process-group" } });
        } else if ("fail" in op) return done({ state: "failed", exitCode: 1, error: { name: "Error", message: op.fail, traceback: `Traceback: ${op.fail}` } });
        else if ("tool" in op) {
          try {
            await events.toolCall!({ requestId: "r1", tool: op.tool, args: {} }, signal);
            events.stdout("tool ok\n");
          } catch (e) {
            events.stdout(`tool error ${e instanceof ProtocolError ? e.code : "?"}\n`);
          }
        } else if ("spec" in op) events.stdout(`${JSON.stringify({ env: Object.keys(this.spec.env), cwd: this.spec.cwd, runtime: this.spec.runtime, nl: this.spec.nonce.length, dir: this.spec.dir !== "" })}\n`);
        else if ("exitKernel" in op) this.die(0);
      }
      if (!this.alive) return done({ state: "died", stateLost: true });
      if (signal.aborted) return done({ state: "cancelled" });
      return done({ state: "completed", exitCode: 0 });
    } finally {
      this.backend.running--;
      this.backend.log.push(`end ${c.cellId}`);
    }
  }

  private killed(): Promise<void> {
    return new Promise((r) => void this.exited.then(() => r()));
  }

  private die(code: number): void {
    if (!this.alive) return;
    this.alive = false;
    this.release?.();
    this.exitNow({ code, signal: null });
  }

  /** The process disappeared without any request (OOM kill, user kill). */
  killExternally(): void {
    this.die(137);
  }

  async reset(): Promise<void> {
    this.resets++;
    this.globals.clear();
  }

  async dispose(): Promise<Termination | undefined> {
    this.disposed = true;
    if (this.child?.pid !== undefined) await terminateTree(this.child.pid);
    this.die(0);
    return this.backend.termination;
  }
}

export class FakeBackend implements EvalBackend {
  readonly kernels: FakeKernel[] = [];
  status: BackendStatus;
  stubborn = false;
  termination: Termination | undefined = GONE;
  startDelayMs = 0;
  failStart: Error | undefined;
  /** Runs after a kernel was created (real child processes, extra setup). */
  onStart: ((k: FakeKernel) => Promise<void>) | undefined;
  running = 0;
  maxRunning = 0;
  log: string[] = [];
  starts = 0;

  constructor(readonly runtime: EvalRuntime, version = "0.0-fake") {
    this.status = { runtime, state: "ready", version };
  }

  async probe(): Promise<BackendStatus> {
    return this.status;
  }

  async start(spec: KernelSpec, signal: AbortSignal): Promise<KernelHandle> {
    this.starts++;
    if (this.startDelayMs > 0) await sleep(this.startDelayMs, signal);
    if (this.failStart) throw this.failStart;
    const k = new FakeKernel(this, spec);
    await this.onStart?.(k);
    this.kernels.push(k);
    return k;
  }

  get live(): FakeKernel[] {
    return this.kernels.filter((k) => !k.disposed);
  }
}
