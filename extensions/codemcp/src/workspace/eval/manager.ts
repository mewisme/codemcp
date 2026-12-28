// The Eval manager: sessions, authorization by owner, queues, lifecycle, operations and output. It never runs user code itself; a
// backend owns each kernel's process. Every await is followed by a check that the workspace activation is still the one the call
// belongs to, and a kernel never outlives that activation.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import { anySignal } from "../abort-any.js";
import type { ArtifactInfo, ArtifactStore } from "../artifacts.js";
import { defaultLockDeps } from "../assets/lock.js";
import { NO_LOG, type ExecLogStore } from "../exec-log.js";
import type { HostResource } from "../operations.js";
import { retryTermination, type Termination } from "../proctree.js";
import { maskSecrets, secretValues } from "../redact.js";
import { writeLogInput } from "../runner.js";
import { kernelEnv } from "./env.js";
import type { CellBridge, ToolBridge } from "./bridge.js";
import { LIMITS, OutputCollector, type Chunk, type OutDisplay } from "./output.js";
import { KernelRegistry, RunSlots, type ActiveCell, type Kernel, type Turn } from "./registry.js";
import { Tombstones, ownerKey, ownerOf, sessionKey, type EvalArgs, type BoundSelector, type Owner, type SessionRef } from "./sessions.js";
import { runtimeOf, type BackendStatus, type CellState, type EvalBackend, type EvalCellResult, type EvalRuntime, type KernelEvents, type KernelHandle } from "./types.js";

export interface EvalLimits {
  maxKernelsPerOwner: number;
  maxKernelsTotal: number;
  /** Cells running at the same time across all kernels; more wait their turn in order. */
  maxConcurrentRuns: number;
  maxQueuedPerKernel: number;
  /** A kernel nobody used for this long is stopped. */
  idleMs: number;
  /** After a cell is asked to stop, how long the backend has to end it before the kernel's process tree is killed. */
  graceMs: number;
  startTimeoutMs: number;
  maxFrameBytes: number;
  /** How long and how many finished kernels and cells stay listed with their outcome. */
  retainEndedMs: number;
  maxEnded: number;
  /** Background jobs that may be running at once for one caller, and in the whole editor. */
  maxJobsPerOwner: number;
  maxJobs: number;
}

export const DEFAULT_LIMITS: EvalLimits = { maxKernelsPerOwner: 8, maxKernelsTotal: 16, maxConcurrentRuns: 4, maxQueuedPerKernel: 8, idleMs: 30 * 60_000, graceMs: 3000, startTimeoutMs: 90_000, maxFrameBytes: 1024 * 1024, retainEndedMs: 10 * 60_000, maxEnded: 40, maxJobsPerOwner: 4, maxJobs: 8 };

export interface EvalManagerDeps {
  backends: Partial<Record<EvalRuntime, EvalBackend>>;
  /** Private directory of this host (extension storage); kernels get subdirectories of it. Undefined: the system temp directory. */
  storageDir: string | undefined;
  baseEnv?: NodeJS.ProcessEnv | undefined;
  limits?: Partial<EvalLimits> | undefined;
  now?: (() => number) | undefined;
  /** The capability bridge (eval/bridge.ts). Unset, a cell that asks for a tool gets a typed `UnsupportedCapability` error, never a result. */
  toolBridge?: ToolBridge | undefined;
}

/** One call to `execute`, with everything the manager must not take from the caller's arguments. */
export interface EvalCall {
  env: ExecutionEnvelope;
  args: EvalArgs;
  /** Absolute directory of the requested workspace root, resolved by the host. */
  cwd: string;
  /** URI of that folder: what the session's kernel is bound to. */
  rootUri: string;
  /** Lifetime of the call: the deadline, a cancellation or the end of the lease aborts it. */
  signal: AbortSignal;
  /** Whether the call still belongs to the active workspace activation. */
  isCurrent(): boolean;
  artifacts: ArtifactStore | undefined;
  /** Where the masked stdout and stderr of the cell are kept as an execution log; absent, nothing is logged. */
  execLog?: ExecLogStore | undefined;
  /** Says where the last output of the cell is read while it runs. */
  live?: ((tail: () => string) => void) | undefined;
}

/** What a call to `execute` ends in: a cell state, or `background` when the cell keeps running and the call returns a job. */
export type EvalState = CellState | "background";

export interface EvalOutput {
  runtime: EvalRuntime;
  language: string;
  sessionId: string;
  /** Opaque name of the kernel; it grants nothing. */
  kernelId: string;
  state: EvalState;
  exitCode?: number | null;
  elapsedMs: number;
  /** The kernel's globals from before this cell are gone (it died, was killed or was started fresh in place of one that ended). */
  stateLost: boolean;
  error?: { name: string; message: string; traceback?: string };
  stdout: string;
  stderr: string;
  stdoutChars: number;
  stderrChars: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  displays: OutDisplay[];
  /** The order in which stdout, stderr and displays arrived (stream runs by character count, displays by index). */
  chunks: Chunk[];
  chunksTruncated: boolean;
  artifactId?: string;
  artifact?: ArtifactInfo;
  warnings: string[];
  /** `phase(...)` and `log(...)` messages of the cell and what its package installs said, in order (bounded). */
  notes?: { op: "phase" | "log" | "install"; message: string }[];
  termination?: { outcome: Termination["outcome"]; survivors: number };
  /** Set when the cell continues in the background: read it with `execute_status {jobId}`, stop it with `execute_interrupt {jobId}`. */
  jobId?: string;
}

export interface SessionInfo {
  sessionId: string;
  runtime: EvalRuntime;
  rootUri: string;
  kernelId: string;
  state: Kernel["state"];
  persistent: boolean;
  queued: number;
  cells: number;
  ageMs: number;
  idleMs: number;
  running?: { cellId: string; elapsedMs: number; language: string };
}

/** One live kernel as the Center page may see it: no code, no session name, no path, no owner. */
export interface KernelOverview {
  kernelId: string;
  runtime: EvalRuntime;
  state: Kernel["state"];
  persistent: boolean;
  ageMs: number;
  idleMs: number;
  cellRunning: boolean;
  queued: number;
}

export interface StopOutcome {
  /** A cell was running and was asked to stop. */
  stopped: boolean;
  /** `confirmed` when its process tree is demonstrably gone or the backend ended the cell on its own, `unknown` when that could not be shown. */
  outcome: "ended" | "killed" | "survivors" | "unknown";
  termination?: { outcome: Termination["outcome"]; survivors: number };
}

/** A background job as its owner may see it: running, or finished with the result the cell would have returned. */
export interface JobView {
  jobId: string;
  runtime: EvalRuntime;
  language: string;
  title?: string;
  /** `queued` (not started), `running`, `stopping` (a stop was asked, the process tree is not yet confirmed gone), or how the cell ended. */
  state: "queued" | "running" | "stopping" | CellState;
  elapsedMs: number;
  result?: EvalOutput;
  error?: { code: string; message: string };
}

interface Job {
  id: string;
  owner: Owner;
  runtime: EvalRuntime;
  language: string;
  title: string | undefined;
  startedAt: number;
  /** Aborts the cell's call-level signal (a job still queued is dropped; a running cell is stopped through its kernel instead). */
  link: AbortController;
  /** Aborted when the eval call returns: tool calls of the cell still in flight end with it. */
  fg: AbortController;
  /** The eval call returned while the cell was still running. */
  detached: boolean;
  kernel: Kernel | undefined;
  cell: ActiveCell | undefined;
  result: EvalOutput | undefined;
  error: { code: string; message: string } | undefined;
  settledAt: number | undefined;
  settled: Promise<void>;
}

const e2err = (e: unknown): { code: string; message: string } => (e instanceof ProtocolError ? { code: e.code, message: e.message.slice(0, 500) } : { code: "Internal", message: "the job failed" });

const THROWAWAY = "throwaway";
const TIMEOUT_SLACK_MS = 300;
const MAX_NOTES = 100;
/** The last lines of package installs that are kept: how they ended is what matters. */
const MAX_INSTALL_NOTES = 30;
const MAX_NOTE_CHARS = 500;
const hex = (n: number): string => randomBytes(n).toString("hex");
const noop = (): void => undefined;
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref());

const STOPPED = Symbol("stopped");
/** `p`, or `STOPPED` as soon as the signal aborts; `p` itself goes on. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | typeof STOPPED> {
  if (signal.aborted) return Promise.resolve(STOPPED);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(STOPPED);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Text from a backend that may carry a path: kept short and without absolute locations. */
export function scrubReason(text: string, max = 240): string {
  return text.replace(/[A-Za-z]:[\\/][^\s"'`)\]]*/g, "<path>").replace(/(^|[\s"'(=])\/(?:[\w.@~+-]+\/)+[\w.@~+-]*/g, "$1<path>").replace(/\\\\[^\s"']+/g, "<path>").slice(0, max);
}

const termView = (t: Termination | undefined): { outcome: Termination["outcome"]; survivors: number } | undefined => (t ? { outcome: t.outcome, survivors: t.survivors } : undefined);

function statusOf(p: Promise<BackendStatus>, runtime: EvalRuntime): Promise<BackendStatus> {
  return p.then(
    (s) => ({ ...s, ...(s.reason !== undefined ? { reason: scrubReason(s.reason) } : {}) }),
    () => ({ runtime, state: "unavailable" as const, reason: "the runtime could not be checked", retryable: true }),
  );
}

export class EvalManager {
  readonly limits: EvalLimits;
  private readonly registry: KernelRegistry;
  private readonly slots: RunSlots;
  private readonly tombstones = new Tombstones();
  private readonly now: () => number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly ended: { resource: HostResource; endedAt: number; probe?: { pid: number; t: Termination } }[] = [];
  /** The process id of each kernel that was disposed, so the cell that ended with it can still be looked at again. */
  private readonly deadPids = new Map<string, number>();
  private readonly probes = new Map<EvalRuntime, { at: number; status: BackendStatus }>();
  private readonly sweeper: NodeJS.Timeout;
  /** Bumped when the activation ends: calls that started earlier are refused from then on. */
  private epoch = 0;
  private baseDir: Promise<string> | undefined;
  private disposed = false;
  private bridge: ToolBridge | undefined;
  /** Highest attempt seen per (principal, subagent) lineage: an older attempt never gets a kernel again. */
  private readonly attempts = new Map<string, number>();
  /** Background jobs by id (live and recently finished). Owner-checked on every access; emptied with the activation. */
  private readonly jobs = new Map<string, Job>();
  /** Background calls still in their foreground period: each may become a job, so it holds one of the places from the start. */
  private readonly reserved = new Set<Job>();

  constructor(private readonly deps: EvalManagerDeps) {
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
    this.registry = new KernelRegistry({ maxKernelsPerOwner: this.limits.maxKernelsPerOwner, maxKernelsTotal: this.limits.maxKernelsTotal, maxQueuedPerKernel: this.limits.maxQueuedPerKernel });
    this.slots = new RunSlots(this.limits.maxConcurrentRuns);
    this.now = deps.now ?? Date.now;
    this.bridge = deps.toolBridge;
    this.baseEnv = deps.baseEnv ?? process.env;
    this.sweeper = setInterval(() => void this.sweepIdle(), Math.max(1000, Math.min(60_000, this.limits.idleMs / 2)));
    this.sweeper.unref();
  }

  /** Plugs the capability bridge in (the window's gateway connection exists only after the UI part has started). */
  setToolBridge(bridge: ToolBridge | undefined): void {
    this.bridge = bridge;
  }

  // ---- runtimes -------------------------------------------------------------------------------------------------------

  /** State of every runtime as the backends report it (path-free); cached for a few seconds. */
  async runtimes(signal: AbortSignal): Promise<BackendStatus[]> {
    return Promise.all((["python", "bun"] as const).map((r) => this.probe(r, signal)));
  }

  private async probe(runtime: EvalRuntime, signal: AbortSignal): Promise<BackendStatus> {
    const backend = this.deps.backends[runtime];
    if (!backend) return { runtime, state: "unsupported", reason: "this runtime is not part of this build of the extension" };
    const hit = this.probes.get(runtime);
    if (hit && this.now() - hit.at < (hit.status.state === "ready" ? 5000 : 1000)) return hit.status;
    const status = await statusOf(backend.probe(anySignal([signal, AbortSignal.timeout(10_000)])), runtime);
    this.probes.set(runtime, { at: this.now(), status });
    return status;
  }

  // ---- running cells --------------------------------------------------------------------------------------------------

  async run(call: EvalCall): Promise<EvalOutput> {
    return call.args.background ? this.runBackground(call) : this.runInner(call, undefined);
  }

  private async runInner(call: EvalCall, job: Job | undefined): Promise<EvalOutput> {
    const { env, args } = call;
    const runtime = runtimeOf(args.language);
    const backend = this.deps.backends[runtime];
    if (!backend) throw new ProtocolError("UnsupportedCapability", `the ${runtime} runtime is not available in this build`);
    const live = this.guard(call);
    live();
    const owner = ownerOf(env);
    await this.rollover(owner);
    live();
    const ref: SessionRef = { runtime, sessionId: args.persistent ? (args.sessionId as string) : `${THROWAWAY}-${hex(6)}`, rootUri: call.rootUri };
    const kernel = await this.acquire(call, owner, ref, live);
    if (job) job.kernel = kernel;
    if (kernel.queued >= this.limits.maxQueuedPerKernel) throw new ProtocolError("RateLimited", `this session already has ${this.limits.maxQueuedPerKernel} cells waiting; wait for them or interrupt the running one`);
    kernel.queued++;
    const epoch = kernel.epoch;
    const turn = kernel.tail.then(() => this.turn(kernel, backend, call, epoch, live, job));
    kernel.tail = turn.then(noop, noop);
    try {
      return await turn;
    } finally {
      // A throw-away kernel is gone with its cell; a kernel that never got to start (the call ended while it waited) is not kept.
      if (!kernel.persistent || (kernel.state === "starting" && kernel.handle === undefined && kernel.starting === undefined && kernel.queued === 0 && kernel.current === undefined)) await this.disposeKernel(kernel, false);
    }
  }

  /**
   * `background: true`: the cell runs as usual; when it is still running after the foreground period the call returns a job
   * reference and the cell keeps running (same timeout, same operation in the operations list, same owner). Nothing is reported
   * finished while the cell runs.
   */
  private async runBackground(call: EvalCall): Promise<EvalOutput> {
    this.pruneJobs();
    const owner = ownerOf(call.env);
    const running = [...this.reserved, ...[...this.jobs.values()].filter((j) => j.settledAt === undefined)];
    if (running.filter((j) => ownerKey(j.owner) === ownerKey(owner)).length >= this.limits.maxJobsPerOwner) throw new ProtocolError("RateLimited", `you already have ${this.limits.maxJobsPerOwner} background jobs running; wait for one or stop it with execute_interrupt {jobId}`);
    if (running.length >= this.limits.maxJobs) throw new ProtocolError("RateLimited", "too many background eval jobs are running in this editor; try again when one has finished");
    const link = new AbortController();
    const forward = (): void => link.abort();
    if (call.signal.aborted) link.abort();
    else call.signal.addEventListener("abort", forward, { once: true });
    const job: Job = { id: `evj-${hex(8)}`, owner, runtime: runtimeOf(call.args.language), language: call.args.language, title: call.args.title, startedAt: this.now(), link, fg: new AbortController(), detached: false, kernel: undefined, cell: undefined, result: undefined, error: undefined, settledAt: undefined, settled: Promise.resolve() };
    this.reserved.add(job);
    const outcome = this.runInner({ ...call, signal: link.signal }, job).then((v) => ({ v }), (e: unknown) => ({ e }));
    job.settled = outcome.then((o) => {
      job.settledAt = this.now();
      if ("v" in o) job.result = o.v;
      else job.error = e2err(o.e);
    });
    const first = await Promise.race([outcome, delay(call.args.foregroundMs).then(() => undefined)]);
    this.reserved.delete(job);
    if (first !== undefined) {
      call.signal.removeEventListener("abort", forward);
      if ("v" in first) return first.v;
      throw first.e;
    }
    // Still running: from here the cell belongs to the job, not to this call.
    call.signal.removeEventListener("abort", forward);
    job.detached = true;
    job.fg.abort(); // tool calls of the cell still in flight end: their parent call is about to return
    this.jobs.set(job.id, job);
    void job.settled.then(() => this.pruneJobs());
    return this.detachedOutput(job, call);
  }

  private detachedOutput(job: Job, call: EvalCall): EvalOutput {
    return {
      runtime: job.runtime,
      language: call.args.language,
      sessionId: call.args.persistent ? (call.args.sessionId as string) : THROWAWAY,
      kernelId: job.kernel?.id ?? "pending",
      state: "background",
      jobId: job.id,
      elapsedMs: this.now() - job.startedAt,
      stateLost: false,
      stdout: "",
      stderr: "",
      stdoutChars: 0,
      stderrChars: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      displays: [],
      chunks: [],
      chunksTruncated: false,
      warnings: [`the cell is still running in the background (job ${job.id}); its output is not returned yet. Read the result with execute_status {jobId}, stop it with execute_interrupt {jobId}. The original timeout of ${call.args.timeoutMs} ms still applies and the cell can no longer call CodeMCP tools.`],
    };
  }

  private pruneJobs(): void {
    const cutoff = this.now() - this.limits.retainEndedMs;
    const done = [...this.jobs.values()].filter((j) => j.settledAt !== undefined).sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0));
    let keep = done.length;
    for (const j of done) {
      if ((j.settledAt ?? 0) < cutoff || keep > this.limits.maxEnded) {
        this.jobs.delete(j.id);
        keep--;
      }
    }
  }

  /** Throws when the call no longer belongs to the live workspace activation. */
  private guard(call: EvalCall): () => void {
    const epoch = this.epoch;
    return () => {
      if (this.disposed || epoch !== this.epoch || !call.isCurrent()) throw new ProtocolError("WorkspaceChanged", "the workspace activation ended; the eval call was dropped. Code that had already started may have changed files or called tools");
    };
  }

  private async rollover(owner: Owner): Promise<void> {
    if (owner.agentId === undefined || owner.attempt === undefined) return;
    const line = [owner.workspaceIdentity, owner.generation, owner.principal, owner.agentId].join("\u0000");
    const seen = this.attempts.get(line) ?? -1;
    if (owner.attempt < seen) throw new ProtocolError("Conflict", "a newer attempt of this subagent is running; this one's eval kernels ended");
    this.attempts.set(line, owner.attempt);
    for (const k of this.registry.lineage(owner)) if ((k.owner.attempt ?? -1) < owner.attempt) await this.disposeKernel(k, false);
  }

  private async acquire(call: EvalCall, owner: Owner, ref: SessionRef, live: () => void): Promise<Kernel> {
    for (;;) {
      live();
      const found = this.registry.find(owner, ref);
      if (found && found.state !== "disposing" && found.state !== "dead") return found;
      const victim = this.registry.room(owner);
      if (victim) {
        await this.disposeKernel(victim, victim.persistent ? "its kernel was stopped to make room for another one" : false);
        continue;
      }
      const persistent = call.args.persistent;
      const k: Kernel = {
        id: `ek-${hex(8)}`,
        owner,
        runtime: ref.runtime,
        session: ref,
        key: sessionKey(owner, ref),
        persistent,
        state: "starting",
        handle: undefined,
        starting: undefined,
        current: undefined,
        turn: undefined,
        queued: 0,
        tail: Promise.resolve(),
        epoch: 0,
        cwd: call.cwd,
        dir: "",
        createdAt: this.now(),
        lastUsed: this.now(),
        cells: 0,
        life: new AbortController(),
        parentId: call.env.operationId,
        disposing: undefined,
      };
      this.lost.set(k.id, persistent ? this.tombstones.take(k.key) : undefined);
      this.registry.add(k);
      return k;
    }
  }

  /** Why a session's earlier kernel is gone, to be told with the first cell of its successor. */
  private readonly lost = new Map<string, string | undefined>();

  private async turn(k: Kernel, backend: EvalBackend, call: EvalCall, epoch: number, live: () => void, job: Job | undefined): Promise<EvalOutput> {
    k.queued--;
    const abort = new AbortController();
    let settle: () => void = noop;
    const turn: Turn = { abort, stopped: false, settled: new Promise<void>((r) => (settle = r)) };
    /** Refuses a cell that must not run any more. Asked again after every wait before the cell starts. */
    const check = (): void => {
      if (call.signal.aborted) throw new ProtocolError("Cancelled", "the call was cancelled before its cell started");
      if (k.epoch !== epoch) throw new ProtocolError("Cancelled", "the session was reset before this cell started");
      live();
      if (turn.stopped) throw new ProtocolError("Cancelled", "the cell was interrupted before it started; it did not run");
      if (k.state !== "dead" && k.state !== "disposing") return;
      if (k.turn === turn) throw new ProtocolError("Cancelled", "the kernel was stopped before this cell started");
      throw new ProtocolError("Conflict", "the kernel of this session ended during an earlier cell and its state is lost; run the cell again to start a fresh kernel");
    };
    try {
      check();
      k.turn = turn;
      const stop = anySignal([call.signal, abort.signal]);
      const release = await this.slots.acquire(stop).catch((e: unknown) => {
        check();
        throw e;
      });
      try {
        check();
        return await this.execute(k, backend, call, { stop, check }, live, job);
      } finally {
        release();
      }
    } finally {
      if (k.turn === turn) k.turn = undefined;
      settle();
    }
  }

  private async execute(k: Kernel, backend: EvalBackend, call: EvalCall, wait: { stop: AbortSignal; check: () => void }, live: () => void, job: Job | undefined): Promise<EvalOutput> {
    const { env, args } = call;
    const handle = await this.ensureStarted(k, backend, wait, live);
    wait.check();
    if (args.reset && k.cells > 0) {
      try {
        await handle.reset();
        this.bridge?.revoke(k.id); // fresh globals: the tools this kernel defined are gone with them
      } catch {
        await this.disposeKernel(k, false, "failed");
        throw new ProtocolError("Internal", "the kernel could not be reset and was stopped; run the cell again to start a new one");
      }
      wait.check();
    }
    let warned: string | undefined;
    const earlier = this.lost.get(k.id);
    if (earlier !== undefined) {
      warned = `the earlier kernel of this session ended (${earlier}); this cell ran in a new kernel, so earlier globals are gone`;
      this.lost.set(k.id, undefined);
    }
    const cellId = `evc-${hex(8)}`;
    const abort = new AbortController();
    const started = this.now();
    let settle: () => void = noop;
    let force: (r: EvalCellResult) => void = noop;
    const forced = new Promise<EvalCellResult>((resolve) => (force = resolve));
    const cell: ActiveCell = { id: cellId, operationId: env.operationId, title: args.title, language: args.language, startedAt: started, abort, stopReason: undefined, settled: new Promise<void>((r) => (settle = r)), force, termination: undefined, killed: false, killing: undefined, escalating: false };
    const secrets = secretValues(this.baseEnv);
    const spill = call.artifacts?.writer(env, "eval", LIMITS.inlineBytes);
    const firstLine = args.code.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
    const log = call.execLog?.open({ source: "eval", title: `${k.runtime} cell: ${maskSecrets((args.title ?? firstLine).replace(/\s+/g, " ").trim(), secrets).slice(0, 120)}`, operationId: env.operationId, generation: env.activationGeneration, workspace: env.workspaceIdentity, ref: cellId }) ?? NO_LOG;
    writeLogInput(log, args.code, secrets);
    const collector = new OutputCollector(secrets, spill, call.artifacts ? () => call.artifacts!.writer(env, "eval-image", 0) : undefined, log);
    call.live?.(() => collector.tail());
    const notes: NonNullable<EvalOutput["notes"]> = [];
    let installNotes = 0;
    const isLive = (): boolean => {
      try {
        live();
        return true;
      } catch {
        return false;
      }
    };
    const unsupported = (): Promise<never> => Promise.reject(new ProtocolError("UnsupportedCapability", "calling CodeMCP tools from eval cells is not available in this host"));
    const refuseDetached = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => (...a: A): Promise<R> => (job?.detached ? Promise.reject(new ProtocolError("UnsupportedCapability", "this cell continues in the background after its eval call returned; it can no longer call CodeMCP tools")) : f(...a));
    const built: CellBridge = this.bridge ? this.bridge.forCell({ env, kernelId: k.id, cellId, signal: job ? anySignal([call.signal, job.fg.signal]) : call.signal, isCurrent: isLive, artifacts: call.artifacts }) : { toolCall: unsupported, toolList: unsupported, toolRegister: unsupported, toolUnregister: unsupported };
    const bridge: CellBridge = { toolCall: refuseDetached(built.toolCall), toolList: refuseDetached(built.toolList), toolRegister: refuseDetached(built.toolRegister), toolUnregister: refuseDetached(built.toolUnregister) };
    const events: KernelEvents = {
      stdout: (t) => collector.stdout(t),
      stderr: (t) => collector.stderr(t),
      display: (d) => collector.display(d),
      status: (s) => {
        // A kernel that dropped output beyond its own per-cell limit says so; the result must not look complete.
        if (s.op === "output_truncated" || s.op === "output-truncated" || s.op === "output-dropped") collector.warn(maskSecrets(s.message ?? "the kernel dropped output beyond its limit", secrets).slice(0, MAX_NOTE_CHARS));
        const op = s.op === "pip" ? "install" : s.op;
        if (op !== "phase" && op !== "log" && op !== "install") return;
        if (op === "install") {
          if (installNotes < MAX_INSTALL_NOTES) installNotes++;
          else notes.splice(notes.findIndex((n) => n.op === "install"), 1);
        } else if (notes.length - installNotes >= MAX_NOTES) return;
        const data = op === "log" && s.data !== undefined && s.data !== null ? ` ${JSON.stringify(s.data)}` : "";
        notes.push({ op, message: maskSecrets(`${s.message ?? ""}${data}`, secrets).slice(0, MAX_NOTE_CHARS) });
      },
      ...bridge,
    };
    k.current = cell;
    k.turn = undefined;
    if (job) job.cell = cell;
    k.state = "running";
    k.cells++;
    k.lastUsed = this.now();
    const onCallAbort = (): void => void this.stopCell(k, cell, "call");
    call.signal.addEventListener("abort", onCallAbort, { once: true });
    const timer = setTimeout(() => void this.stopCell(k, cell, "timeout"), args.timeoutMs + TIMEOUT_SLACK_MS);
    timer.unref();
    void handle.exited.then(() => {
      // A kernel that went away while a cell ran: the backend should say so; if it does not, the wait is ended here.
      if (k.current === cell) void delay(1000).then(() => k.current === cell && cell.force({ state: "died", stateLost: true, elapsedMs: this.now() - started }));
    });
    let result: EvalCellResult;
    let broken = false;
    try {
      const run = handle
        .execute({ cellId, language: args.language, code: args.code, ...(args.title !== undefined ? { title: args.title } : {}), cwd: k.cwd, timeoutMs: args.timeoutMs }, events, abort.signal)
        .catch((): EvalCellResult => {
          broken = true;
          return { state: "failed", error: { name: "KernelProtocolError", message: "the kernel broke the control protocol and was stopped" }, stateLost: true, elapsedMs: this.now() - started };
        });
      result = await Promise.race([run, forced]);
      // A kill started by a stop or by the end of the activation is finished (and its outcome known) before the cell is settled.
      if (cell.killing) cell.termination = await cell.killing;
    } catch (e) {
      log.end("failed"); // the cell never reached its result
      throw e;
    } finally {
      clearTimeout(timer);
      call.signal.removeEventListener("abort", onCallAbort);
      k.current = undefined;
      settle();
    }
    if (broken) await this.disposeKernel(k, k.persistent ? "its kernel broke the control protocol and was stopped" : false, "failed");
    let out: EvalOutput;
    try {
      out = await this.finish(k, call, cell, result, collector, warned, secrets);
    } catch (e) {
      log.end("failed");
      throw e;
    }
    log.end(out.state === "timedOut" ? "timed out" : out.state);
    if (notes.length > 0) out.notes = notes;
    live();
    return out;
  }

  private async finish(k: Kernel, call: EvalCall, cell: ActiveCell, raw: EvalCellResult, collector: OutputCollector, warned: string | undefined, secrets: string[]): Promise<EvalOutput> {
    let state: CellState = raw.state;
    if (cell.stopReason === "timeout" && state === "cancelled") state = "timedOut";
    // The backend saw its kernel die because the kill that follows a stop took it: the stop is what happened.
    if (cell.killed && state === "died" && cell.stopReason !== undefined && cell.stopReason !== "dispose") state = cell.stopReason === "timeout" ? "timedOut" : "cancelled";
    let stateLost = raw.stateLost;
    let termination = raw.termination ?? cell.termination;
    // The kernel was killed (by this manager, the operations list or the end of the activation): its globals are gone.
    const killed = cell.killed || k.state === "disposing";
    if (state === "died" && !killed) {
      // The process went away under the cell: nothing is replayed, the session starts empty next time.
      // Always dispose: a backend that already swept the tree (Python on POSIX reports a termination) has not removed the kernel from the session.
      const disposed = await this.disposeKernel(k, k.persistent ? "its kernel process ended during a cell" : false, "failed");
      termination ??= disposed;
    } else if (!killed) {
      k.state = "ready";
      k.lastUsed = this.now();
    }
    if (state === "died" || killed) stateLost = true;
    if (stateLost) this.bridge?.revoke(k.id); // the globals are gone, so are the tools the kernel defined (a Bun worker restart, a kill)
    const collected = await collector.finish();
    const warnings = [...collected.warnings];
    if (warned !== undefined) {
      stateLost = true;
      warnings.push(warned);
    }
    if (state === "cancelled" || state === "timedOut") warnings.push(stateLost ? "the cell was stopped and the kernel with it: its globals are gone" : `the cell was interrupted; globals it set before that remain${k.runtime === "bun" ? ", and asynchronous work it started may go on until the session is reset (it can no longer call CodeMCP tools)" : ""}`);
    if (state === "died") warnings.push("the kernel died while the cell ran; the cell was NOT run again and the session's globals are gone");
    if (termination !== undefined && termination.outcome !== "gone") warnings.push(termination.outcome === "survivors" ? `stopping left ${termination.survivors} process(es) running` : "it could not be confirmed that every process of the kernel stopped");
    this.recordEnded(this.cellResource(k, cell, state, termination), termination, k.handle?.pid ?? this.deadPids.get(k.id));
    const error = raw.error === undefined ? undefined : { name: maskSecrets(raw.error.name, secrets).slice(0, 200), message: maskSecrets(raw.error.message, secrets).slice(0, 4000), ...(raw.error.traceback !== undefined ? { traceback: maskSecrets(raw.error.traceback, secrets).slice(0, 16_000) } : {}) };
    const artifact = collected.artifact;
    const tv = termView(termination);
    return {
      runtime: k.runtime,
      language: call.args.language,
      sessionId: k.persistent ? k.session.sessionId : THROWAWAY,
      kernelId: k.id,
      state,
      ...(raw.exitCode !== undefined ? { exitCode: raw.exitCode } : {}),
      elapsedMs: raw.elapsedMs,
      stateLost,
      ...(error ? { error } : {}),
      stdout: collected.stdout,
      stderr: collected.stderr,
      stdoutChars: collected.stdoutChars,
      stderrChars: collected.stderrChars,
      stdoutTruncated: collected.stdoutTruncated,
      stderrTruncated: collected.stderrTruncated,
      displays: collected.displays,
      chunks: collected.chunks,
      chunksTruncated: collected.chunksTruncated,
      ...(artifact !== undefined && artifact.state !== "failed" ? { artifactId: artifact.id } : {}),
      ...(artifact !== undefined ? { artifact } : {}),
      warnings,
      ...(tv ? { termination: tv } : {}),
    };
  }

  /** The session's started kernel. A cell that is stopped meanwhile leaves the start to the cells behind it, or ends it when there are none. */
  private async ensureStarted(k: Kernel, backend: EvalBackend, wait: { stop: AbortSignal; check: () => void }, live: () => void): Promise<KernelHandle> {
    if (k.handle) return k.handle;
    if (!k.starting) {
      const starting = (k.starting = this.start(k, backend, live));
      starting.catch(() => {
        if (k.starting === starting) k.starting = undefined;
        // No cell waits for it (the one that did was stopped): nothing is left behind.
        if (k.turn === undefined && k.queued === 0) void this.disposeKernel(k, false);
      });
    }
    let handle: KernelHandle | typeof STOPPED;
    try {
      handle = await untilAborted(k.starting, wait.stop);
    } catch (e) {
      await this.disposeKernel(k, false);
      throw e instanceof ProtocolError ? e : new ProtocolError("Internal", "the kernel could not be started");
    }
    if (handle !== STOPPED) return handle;
    if (k.queued === 0) await this.disposeKernel(k, false);
    wait.check();
    throw new ProtocolError("Cancelled", "the cell was stopped before it started");
  }

  private async start(k: Kernel, backend: EvalBackend, live: () => void): Promise<KernelHandle> {
    const status = await this.probe(k.runtime, k.life.signal);
    live();
    if (status.state !== "ready" && status.installable !== true) throw new ProtocolError("UnsupportedCapability", `the ${k.runtime} runtime is ${status.state}${status.reason ? `: ${status.reason}` : ""}${status.retryable ? " (try again later)" : ""}`);
    k.dir = await this.makeDir();
    const nonce = hex(16);
    const signal = anySignal([k.life.signal, AbortSignal.timeout(this.limits.startTimeoutMs)]);
    const handle = await backend.start({ runtime: k.runtime, cwd: k.cwd, dir: k.dir, env: kernelEnv(this.baseEnv), nonce, maxFrameBytes: this.limits.maxFrameBytes, ...(this.bridge ? { bridge: { ...this.bridge.limits, agentDepth: k.owner.agentId === undefined ? 0 : 1 } } : {}) }, signal).catch((e: unknown) => {
      if (!(e instanceof ProtocolError)) throw e;
      throw new ProtocolError(status.state !== "ready" && e.code !== "Cancelled" ? "UnsupportedCapability" : e.code, scrubReason(e.message, 600));
    });
    if (status.state !== "ready") this.probes.delete(k.runtime);
    if (k.state === "disposing" || this.disposed) {
      await handle.dispose().catch(noop);
      throw new ProtocolError("Cancelled", "the kernel was stopped while it started");
    }
    k.handle = handle;
    k.starting = undefined;
    if (k.state === "starting") {
      k.state = "ready";
      k.lastUsed = this.now();
    }
    void handle.exited.then(() => {
      // A kernel that exits while idle is gone for good; the next cell says so and starts a new one.
      if (k.handle === handle && k.current === undefined && k.state !== "disposing" && k.state !== "dead") void this.disposeKernel(k, k.persistent ? "its kernel process ended while idle" : false);
    });
    return handle;
  }

  private baseDirectory(): Promise<string> {
    this.baseDir ??= (async () => {
      const root = this.deps.storageDir === undefined ? await mkdtemp(join(tmpdir(), "codemcp-eval-")) : join(this.deps.storageDir, "eval");
      if (this.deps.storageDir !== undefined) {
        await mkdir(root, { recursive: true, mode: 0o700 });
        await sweepOld(root, this.now());
      }
      const mine = join(root, `host-${process.pid}-${hex(8)}`);
      await mkdir(mine, { recursive: true, mode: 0o700 });
      return mine;
    })();
    return this.baseDir;
  }

  private async makeDir(): Promise<string> {
    for (let again = false; ; again = true) {
      const base = this.baseDirectory();
      const dir = join(await base, `k-${hex(8)}`);
      try {
        await mkdir(dir, { mode: 0o700 });
        return dir;
      } catch (e) {
        if (again || (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        if (this.baseDir === base) this.baseDir = undefined; // somebody removed the private directory: a new one takes its place
      }
    }
  }

  // ---- stopping ---------------------------------------------------------------------------------------------------------

  /** Asks the running cell to stop; when the backend does not end it within the grace period, kills the kernel's process tree. */
  private stopCell(k: Kernel, cell: ActiveCell, reason: NonNullable<ActiveCell["stopReason"]>): Promise<void> {
    if (k.current !== cell) return cell.settled;
    cell.stopReason ??= reason;
    if (k.state === "running") k.state = "interrupting";
    cell.abort.abort();
    if (!cell.escalating) {
      cell.escalating = true;
      const t = setTimeout(() => {
        if (k.current !== cell) return;
        void this.disposeKernel(k, k.persistent ? "it was killed because a cell did not stop in time" : false, "killed").then((term) => {
          cell.termination = term;
          cell.force({ state: cell.stopReason === "timeout" ? "timedOut" : "cancelled", stateLost: true, ...(term ? { termination: term } : {}), elapsedMs: this.now() - cell.startedAt });
        });
      }, this.limits.graceMs);
      t.unref();
      void cell.settled.then(() => clearTimeout(t));
    }
    return cell.settled;
  }

  /** Stops a kernel's running cell on behalf of its owner. */
  private async stopOutcome(k: Kernel, reason: NonNullable<ActiveCell["stopReason"]>): Promise<StopOutcome> {
    const cell = k.current;
    if (!cell) {
      const turn = k.turn;
      if (!turn) return { stopped: false, outcome: "ended" };
      turn.stopped = true;
      turn.abort.abort();
      const over = await Promise.race([turn.settled.then(() => true), delay(this.limits.graceMs + 20_000).then(() => false)]);
      return { stopped: true, outcome: over ? "ended" : "unknown" };
    }
    await Promise.race([this.stopCell(k, cell, reason), delay(this.limits.graceMs + 20_000)]);
    const t = cell.termination;
    if (!t) return { stopped: true, outcome: k.current === cell || cell.killed ? "unknown" : "ended" };
    return { stopped: true, outcome: t.outcome === "gone" ? "killed" : t.outcome, termination: termView(t)! };
  }

  /**
   * Stops a kernel and its whole process tree and forgets it. `tombstone` is what the session's next cell is told (false: the
   * session ended on purpose and nothing is said); `kind` says how the end is listed in operations. Safe to call twice; the
   * second call waits for the first.
   */
  disposeKernel(k: Kernel, tombstone: string | false, kind: "normal" | "failed" | "killed" = "normal"): Promise<Termination | undefined> {
    if (k.disposing) return k.disposing as Promise<Termination | undefined>;
    const p = (async (): Promise<Termination | undefined> => {
      k.state = "disposing";
      k.life.abort();
      k.turn?.abort.abort();
      // The session's next cell is told why, even when it arrives while the process is still being stopped.
      if (tombstone !== false && !this.disposed) this.tombstones.set(k.key, tombstone);
      if (k.current) {
        k.current.stopReason ??= "dispose";
        k.current.abort.abort();
      }
      let termination: Termination | undefined;
      let pid: number | undefined;
      try {
        const h = k.handle ?? (k.starting ? await Promise.race([k.starting.catch(() => undefined), delay(10_000).then(() => undefined)]) : undefined);
        pid = h?.pid;
        termination = await h?.dispose();
      } catch {
        termination = { outcome: "unknown", survivors: 0, method: process.platform === "win32" ? "taskkill" : "process-group" };
      }
      if (k.dir !== "") await rm(k.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(noop);
      this.bridge?.revoke(k.id); // pending tool calls of the kernel end and the tools it defined are revoked
      this.registry.remove(k);
      this.lost.delete(k.id);
      if (pid !== undefined) {
        this.deadPids.set(k.id, pid);
        for (const old of [...this.deadPids.keys()].slice(0, Math.max(0, this.deadPids.size - 256))) this.deadPids.delete(old);
      }
      if (k.cells > 0) this.recordEnded(this.endedKernel(k, termination, kind), termination, pid);
      return termination;
    })();
    k.disposing = p;
    if (k.current) {
      k.current.killed = true;
      k.current.killing = p;
    }
    return p;
  }

  private async sweepIdle(): Promise<void> {
    const cutoff = this.now() - this.limits.idleMs;
    for (const k of this.registry.all()) if (k.state === "ready" && k.current === undefined && k.turn === undefined && k.queued === 0 && k.lastUsed <= cutoff) await this.disposeKernel(k, k.persistent ? "it was stopped after being idle" : false);
  }

  /** Runs the idle check now (also on a timer). */
  sweep(): Promise<void> {
    return this.sweepIdle();
  }

  /** The workspace activation ended (lease change, deactivation, window close): every kernel and its processes stop, and pending calls are refused. */
  async fence(): Promise<void> {
    this.jobs.clear();
    this.epoch++;
    this.tombstones.clear();
    this.attempts.clear();
    await Promise.all(this.registry.all().map((k) => this.disposeKernel(k, false)));
    this.ended.splice(0, this.ended.length, ...this.ended.filter((e) => e.resource.state === "unknown")); // unproven ends are never forgotten
    this.probes.clear();
  }

  /** Disposes everything and the private directory; the manager is unusable afterwards. */
  async dispose(): Promise<void> {
    clearInterval(this.sweeper);
    await this.fence();
    this.disposed = true;
    if (this.baseDir) await this.baseDir.then((d) => rm(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }), noop).catch(noop);
  }

  // ---- management by the owner --------------------------------------------------------------------------------------------

  private info(k: Kernel): SessionInfo {
    return {
      sessionId: k.persistent ? k.session.sessionId : THROWAWAY,
      runtime: k.runtime,
      rootUri: k.session.rootUri,
      kernelId: k.id,
      state: k.state,
      persistent: k.persistent,
      queued: k.queued,
      cells: k.cells,
      ageMs: this.now() - k.createdAt,
      idleMs: k.current ? 0 : this.now() - k.lastUsed,
      ...(k.current ? { running: { cellId: k.current.id, elapsedMs: this.now() - k.current.startedAt, language: k.current.language } } : {}),
    };
  }

  /** The caller's own kernels. */
  sessions(env: ExecutionEnvelope): SessionInfo[] {
    return this.registry.listOwned(ownerOf(env)).filter((k) => k.state !== "disposing").map((k) => this.info(k));
  }

  /** One of the caller's sessions, or undefined (also for another owner's: nothing says it exists). */
  session(env: ExecutionEnvelope, sel: BoundSelector): SessionInfo | undefined {
    const k = sel.runtime === undefined ? undefined : this.registry.find(ownerOf(env), { runtime: sel.runtime, sessionId: sel.sessionId, rootUri: sel.rootUri });
    return k && k.state !== "disposing" ? this.info(k) : undefined;
  }

  // ---- background jobs --------------------------------------------------------------------------------------------------

  private jobOf(env: ExecutionEnvelope, id: string): Job | undefined {
    const job = this.jobs.get(id);
    return job !== undefined && ownerKey(job.owner) === ownerKey(ownerOf(env)) ? job : undefined;
  }

  private jobView(job: Job): JobView {
    const k = job.kernel;
    const state: JobView["state"] =
      job.settledAt !== undefined ? (job.result ? (job.result.state as CellState) : (job.error?.code === "Cancelled" ? "cancelled" : "failed")) : job.cell !== undefined ? (k?.state === "interrupting" ? "stopping" : "running") : "queued";
    return { jobId: job.id, runtime: job.runtime, language: job.language, ...(job.title !== undefined ? { title: job.title } : {}), state: state as JobView["state"], elapsedMs: (job.settledAt ?? this.now()) - job.startedAt, ...(job.result ? { result: job.result } : {}), ...(job.error ? { error: job.error } : {}) };
  }

  /** One of the caller's background jobs (a foreign or expired id looks exactly like a missing one); optionally waits a bounded time for it to finish. */
  async jobStatus(env: ExecutionEnvelope, id: string, waitMs: number, signal: AbortSignal): Promise<JobView | undefined> {
    let job = this.jobOf(env, id);
    if (!job) return undefined;
    if (waitMs > 0 && job.settledAt === undefined) {
      const stop = new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
      await Promise.race([job.settled, delay(waitMs), stop]);
      job = this.jobOf(env, id);
      if (!job) return undefined;
    }
    return this.jobView(job);
  }

  /** Stops one of the caller's background jobs the way an interrupt stops a cell; a job that is still queued is simply dropped. */
  async interruptJob(env: ExecutionEnvelope, id: string): Promise<(StopOutcome & { found: true; state: JobView["state"] }) | { found: false }> {
    const job = this.jobOf(env, id);
    if (!job) return { found: false };
    if (job.settledAt !== undefined) return { found: true, stopped: false, outcome: "ended", state: this.jobView(job).state };
    const k = job.kernel;
    let stop: StopOutcome;
    if (k !== undefined && job.cell !== undefined && k.current === job.cell) stop = await this.stopOutcome(k, "interrupted");
    else {
      job.link.abort();
      await Promise.race([job.settled, delay(this.limits.graceMs + 5000)]);
      stop = { stopped: false, outcome: job.settledAt !== undefined ? "ended" : "unknown" };
    }
    await Promise.race([job.settled, delay(1000)]);
    return { found: true, ...stop, state: this.jobView(job).state };
  }

  counts(): { kernels: number; runningCells: number; waitingForSlot: number } {
    return { kernels: this.registry.live(), runningCells: this.slots.active, waitingForSlot: this.slots.waiting };
  }

  async interrupt(env: ExecutionEnvelope, sel: BoundSelector & { runtime: EvalRuntime }): Promise<StopOutcome & { found: boolean }> {
    const k = this.registry.find(ownerOf(env), { runtime: sel.runtime, sessionId: sel.sessionId, rootUri: sel.rootUri });
    if (!k || k.state === "disposing") return { found: false, stopped: false, outcome: "ended" };
    return { found: true, ...(await this.stopOutcome(k, "interrupted")) };
  }

  /** Fresh globals for one of the caller's sessions: the running cell stops, waiting cells are dropped, then the kernel restarts empty. */
  async reset(env: ExecutionEnvelope, sel: BoundSelector & { runtime: EvalRuntime }): Promise<StopOutcome & { found: boolean }> {
    const owner = ownerOf(env);
    const ref = { runtime: sel.runtime, sessionId: sel.sessionId, rootUri: sel.rootUri };
    this.tombstones.take(sessionKey(owner, ref));
    const k = this.registry.find(owner, ref);
    if (!k || k.state === "disposing") return { found: false, stopped: false, outcome: "ended" };
    return { found: true, ...(await this.resetKernel(k)) };
  }

  private async resetKernel(k: Kernel): Promise<StopOutcome> {
    k.epoch++;
    const stop = await this.stopOutcome(k, "reset");
    const p = k.tail.then(async () => {
      if (k.handle && k.state !== "dead" && k.state !== "disposing") {
        try {
          await k.handle.reset();
          this.bridge?.revoke(k.id);
          this.lost.set(k.id, undefined);
        } catch {
          await this.disposeKernel(k, false);
          throw new ProtocolError("Internal", "the kernel could not be reset and was stopped; the next cell starts a new one");
        }
      }
    });
    k.tail = p.then(noop, noop);
    await p;
    return stop;
  }

  /**
   * Every live kernel of one activation as owner-safe facts for the trusted Center page: the runtime, whether a cell is running,
   * how long it has existed. Never the code, the session name, a path or who owns it.
   */
  overview(generation: number): KernelOverview[] {
    return this.registry.all()
      .filter((k) => k.owner.generation === generation && k.state !== "disposing")
      .map((k): KernelOverview => ({ kernelId: k.id, runtime: k.runtime, state: k.state, persistent: k.persistent, ageMs: this.now() - k.createdAt, idleMs: k.current ? 0 : this.now() - k.lastUsed, cellRunning: k.current !== undefined, queued: k.queued }));
  }

  /** The trusted Center page gives one kernel of this activation fresh globals, whoever owns it. */
  async resetAny(generation: number, id: string): Promise<(StopOutcome & { found: true }) | { found: false }> {
    const k = this.registry.findAny(id);
    if (!k || k.owner.generation !== generation || k.state === "disposing") return { found: false };
    return { found: true, ...(await this.resetKernel(k)) };
  }

  /** Stops every kernel of one runtime (it was turned off) and forgets what was probed about it. Returns how many were stopped. */
  async stopRuntime(runtime: EvalRuntime, reason: string): Promise<number> {
    this.probes.delete(runtime);
    const list = this.registry.all().filter((k) => k.runtime === runtime && k.state !== "disposing");
    await Promise.all(list.map((k) => this.disposeKernel(k, reason, "killed")));
    return list.length;
  }

  /** Ends the background jobs and kernels of one owner (its access or its subagent run ended). */
  async stopWhere(which: (o: Owner) => boolean): Promise<void> {
    for (const job of this.jobs.values()) if (job.settledAt === undefined && which(job.owner)) job.link.abort();
    const kernels = this.registry.all().filter((k) => k.state !== "disposing" && which(k.owner));
    await Promise.all(kernels.map((k) => this.disposeKernel(k, false, "killed")));
  }

  /** Forget what was probed about the runtimes (a setting changed what they would answer). */
  forgetProbes(): void {
    this.probes.clear();
    for (const b of Object.values(this.deps.backends)) b?.forget?.();
  }

  // ---- operations -------------------------------------------------------------------------------------------------------

  private cellResource(k: Kernel, c: ActiveCell, state: CellState | "running", t: Termination | undefined): HostResource {
    const live = state === "running";
    const stopping = live && k.state === "interrupting";
    const mapped = live ? (stopping ? "terminating" : "running") : state === "completed" ? "completed" : t !== undefined && t.outcome !== "gone" ? "unknown" : state === "cancelled" ? "cancelled" : "failed";
    const cancel: HostResource["cancel"] = t ? (t.outcome === "gone" ? "confirmed" : "unknown") : c.stopReason === undefined ? "none" : live ? "requested" : "confirmed";
    return {
      kind: "eval_cell",
      id: c.id,
      tool: "execute",
      principal: k.owner.principal,
      generation: k.owner.generation,
      state: mapped,
      startedAt: c.startedAt,
      updatedAt: this.now(),
      cancel,
      summary: `${k.runtime} cell${c.title ? `: ${c.title}` : ""}`.slice(0, 80),
      parentId: c.operationId,
      owner: "mcp",
      cancellable: live && !stopping,
      terminable: live,
    };
  }

  private kernelResource(k: Kernel, state: string, cancel: HostResource["cancel"], live: boolean): HostResource {
    return { kind: "eval_kernel", id: k.id, tool: "execute", principal: k.owner.principal, generation: k.owner.generation, state, startedAt: k.createdAt, updatedAt: this.now(), cancel, summary: `${k.runtime} kernel ${k.persistent ? k.session.sessionId : THROWAWAY}`.slice(0, 80), parentId: k.parentId, owner: "mcp", cancellable: false, terminable: live && state === "running" };
  }

  private endedKernel(k: Kernel, t: Termination | undefined, kind: "normal" | "failed" | "killed"): HostResource {
    const unproven = t !== undefined && t.outcome !== "gone";
    return this.kernelResource(k, unproven ? "unknown" : kind === "failed" ? "failed" : kind === "killed" ? "cancelled" : "completed", t === undefined ? "none" : unproven ? "unknown" : "confirmed", false);
  }

  /** Ended resources are forgotten after a while or beyond a count, but never while their end is unproven: that is a verified outcome, not age. */
  private recordEnded(r: HostResource, t?: Termination, pid?: number): void {
    const cutoff = this.now() - this.limits.retainEndedMs;
    const fresh = this.ended.filter((e) => e.resource.state === "unknown" || e.endedAt >= cutoff);
    let drop = fresh.filter((e) => e.resource.state !== "unknown").length - (this.limits.maxEnded - 1);
    this.ended.splice(0, this.ended.length, ...fresh.filter((e) => e.resource.state === "unknown" || drop-- <= 0));
    const probe = r.state === "unknown" && t !== undefined && pid !== undefined ? { probe: { pid, t } } : {};
    this.ended.push({ resource: { ...r, ...(r.state === "unknown" ? { proof: t?.outcome ?? ("unknown" as const) } : { proof: "gone" as const }) }, endedAt: this.now(), ...probe });
  }

  /** Kernels and cells of one activation as long-lived resources: kernels are listed while they work, cells while they run, both with their outcome afterwards. */
  resources(generation: number): HostResource[] {
    const out: HostResource[] = [];
    for (const k of this.registry.all()) {
      if (k.owner.generation !== generation) continue;
      if (k.current !== undefined || k.state === "starting") out.push(this.kernelResource(k, k.state === "interrupting" || k.state === "disposing" ? "terminating" : "running", k.state === "interrupting" ? "requested" : "none", true));
      if (k.current) out.push(this.cellResource(k, k.current, "running", undefined));
    }
    const cutoff = this.now() - this.limits.retainEndedMs;
    for (const e of this.ended) if (e.resource.generation === generation && (e.endedAt >= cutoff || e.resource.state === "unknown")) out.push(e.resource);
    return out;
  }

  /** The trusted operations UI stops a kernel or a cell of any owner of this activation. Idempotent. */
  async stopResource(generation: number, kind: "eval_kernel" | "eval_cell", id: string): Promise<{ state: string; cancel: string; confirmed: boolean }> {
    const k = kind === "eval_kernel" ? this.registry.findAny(id) : this.registry.all().find((x) => x.current?.id === id);
    if (k !== undefined && k.owner.generation === generation) {
      if (kind === "eval_kernel") {
        const had = k.handle !== undefined || k.starting !== undefined;
        const t = await this.disposeKernel(k, k.persistent ? "it was stopped from the operations list" : false, "killed");
        const proven = t === undefined ? !had : t.outcome === "gone";
        return { state: proven ? "cancelled" : "unknown", cancel: proven ? "confirmed" : "unknown", confirmed: proven };
      }
      const s = await this.stopOutcome(k, "interrupted");
      const confirmed = s.outcome === "ended" || s.outcome === "killed";
      return { state: confirmed ? "cancelled" : s.outcome === "unknown" ? "terminating" : "unknown", cancel: confirmed ? "confirmed" : "unknown", confirmed };
    }
    const entry = this.ended.find((e) => e.resource.id === id && e.resource.kind === kind && e.resource.generation === generation);
    if (entry === undefined) throw new ProtocolError("InvalidRequest", "no such eval resource");
    if (entry.resource.state === "unknown" && entry.probe !== undefined) {
      // An end that was not proven is looked at again (stopping only the processes identified earlier); nothing else is claimed.
      const probe = entry.probe;
      let next: Termination;
      try {
        next = await retryTermination(probe.pid, probe.t);
      } catch {
        next = probe.t;
      }
      for (const e of this.ended) {
        if (e.probe?.pid !== probe.pid) continue;
        e.probe = { pid: probe.pid, t: next };
        if (next.outcome === "gone") {
          e.resource = { ...e.resource, state: "cancelled", cancel: "confirmed", proof: "gone" };
          e.endedAt = this.now();
          delete e.probe;
        } else e.resource = { ...e.resource, proof: next.outcome };
      }
    }
    const past = entry.resource;
    return { state: past.state, cancel: past.cancel, confirmed: past.state !== "unknown" };
  }

  /** Counts for tests and diagnostics: `unproven` ended resources are still listed and block until their end is demonstrated. */
  stats(): { kernels: number; ended: number; tombstones: number; unproven: number } {
    return { kernels: this.registry.size, ended: this.ended.length, tombstones: this.tombstones.size, unproven: this.ended.filter((e) => e.resource.state === "unknown").length };
  }

  /** Drops an ended resource (and the others of the same process tree) whose end was never proven, on the person's statement that they checked it. */
  forgetEnded(generation: number, kind: "eval_kernel" | "eval_cell", id: string): boolean {
    const entry = this.ended.find((e) => e.resource.id === id && e.resource.kind === kind && e.resource.generation === generation && e.resource.state === "unknown");
    if (entry === undefined) return false;
    const pid = entry.probe?.pid;
    this.ended.splice(0, this.ended.length, ...this.ended.filter((e) => e !== entry && (pid === undefined || e.probe?.pid !== pid)));
    return true;
  }
}

/** Leftovers of hosts that crashed (older than a day) are removed; the directory of a host that still runs is kept however old it is. */
async function sweepOld(root: string, now: number): Promise<void> {
  const { isAlive } = defaultLockDeps();
  try {
    for (const name of await readdir(root)) {
      if (!name.startsWith("host-")) continue;
      const owner = /^host-(\d+)-/.exec(name)?.[1];
      if (owner !== undefined && isAlive(Number(owner))) continue;
      const p = join(root, name);
      if (now - (await stat(p)).mtimeMs > 24 * 60 * 60_000) await rm(p, { recursive: true, force: true });
    }
  } catch {
    /* nothing to sweep */
  }
}

