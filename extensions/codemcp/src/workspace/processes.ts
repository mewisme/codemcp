import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { LogHandle } from "./exec-log.js";
import type { TerminalSink } from "./editor-api.js";
import { retryTermination, type Termination } from "./proctree.js";
import type { ArtifactWriter } from "./artifacts.js";
import { runCommand, type ShellBackend } from "./runner.js";

/**
 * How a cancellation request has progressed: `requested` (accepted), `signal_sent` (the kill of the tree was attempted),
 * `confirmed` only when the whole tree is demonstrably gone, `unknown` when it may still run or could not be checked.
 */
export type CancelState = "none" | "requested" | "signal_sent" | "confirmed" | "unknown";
export type ProcessState = "running" | "exited" | "timed_out" | "cancelled" | "unknown";

export interface ProcessRecord {
  id: string;
  caller: string;
  /** The subagent run that started it, when one did. */
  agentId: string | undefined;
  generation: number;
  /** The call (operationId) that created this process. */
  parentId: string;
  kind: "process" | "test";
  command: string;
  cwd: string;
  pid: number | undefined;
  state: ProcessState;
  cancel: CancelState;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt: number | undefined;
  /** What is known about the end of the process tree after a timeout or cancellation killed it. */
  termination: Termination | undefined;
  /** Output kept for paging: at least the most recent MAX_OUTPUT characters. */
  output: string;
  /** Characters dropped from the front of `output` (so offsets are absolute). */
  droppedChars: number;
  totalChars: number;
  /** Free-form data a higher-level tool attaches (test report spec, parent run). */
  meta: Record<string, unknown>;
  /** Complete masked output beyond the in-memory window (an artifact), when the output outgrew it. */
  spill: ArtifactWriter | undefined;
}

export interface StartOptions {
  kind: "process" | "test";
  command: string;
  cwd: string;
  timeoutMs: number;
  terminal: TerminalSink | undefined;
  meta?: Record<string, unknown>;
  spill?: ArtifactWriter | undefined;
  /** Engine for the command text; native when absent. */
  backend?: ShellBackend;
  /** With `native`: the automatic shell order instead of `ComSpec`. */
  fallback?: boolean;
  workerBinary?: string | undefined;
  /** Where the run's complete masked output goes. The supervisor sets its ref to the record id and ends it exactly once. */
  log?: LogHandle | undefined;
}

const MAX_OUTPUT = 512 * 1024;
/** How far the kept output may outgrow MAX_OUTPUT before it is cut back to it: cutting copies the whole text, so not every chunk does. */
const OUTPUT_SLACK = MAX_OUTPUT / 4;
const MAX_RUNNING = 8;
const MAX_RECORDS = 50;
const RETAIN_MS = 60 * 60_000;
/** How long a kill and its verification may take before cancellation is called `unknown` (the runner's own bound is shorter). */
const CONFIRM_MS = 12_000;

// Promise.withResolvers is not available in the Node of the oldest supported editor, so the executor form stays.
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref());

interface Live {
  record: ProcessRecord;
  abort: AbortController;
  done: Promise<void>;
}

/**
 * Owns the child processes started on behalf of MCP callers. A call returns at once with an id; status and output are
 * read later. Nothing here outlives the activation it was started in: records belong to one caller and one workspace
 * generation, and the supervisor kills what is still running when the workspace changes.
 */
export class ProcessSupervisor {
  private readonly live = new Map<string, Live>();
  private seq = 0;
  /** Re-checks in flight, so two stops of one record share one answer. */
  private readonly reprobing = new Map<string, Promise<void>>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly deps: { run?: typeof runCommand; confirmMs?: number; retry?: typeof retryTermination } = {},
  ) {}

  private get confirmMs(): number {
    return this.deps.confirmMs ?? CONFIRM_MS;
  }

  start(env: ExecutionEnvelope, o: StartOptions): ProcessRecord {
    this.prune();
    let running = 0;
    for (const l of this.live.values()) if (l.record.state === "running") running++;
    if (running >= MAX_RUNNING) throw new ProtocolError("RateLimited", `at most ${MAX_RUNNING} processes may run at once, shared by all callers; stop one of yours or try again when one has ended`);
    const record: ProcessRecord = {
      id: `proc-${this.now().toString(36)}-${(++this.seq).toString(36)}`,
      caller: env.callerId,
      agentId: env.agentId,
      parentId: env.operationId,
      generation: env.activationGeneration,
      kind: o.kind,
      command: o.command,
      cwd: o.cwd,
      pid: undefined,
      state: "running",
      cancel: "none",
      exitCode: null,
      signal: null,
      startedAt: this.now(),
      endedAt: undefined,
      termination: undefined,
      output: "",
      droppedChars: 0,
      totalChars: 0,
      meta: o.meta ?? {},
      spill: o.spill,
    };
    o.log?.setRef(record.id);
    const abort = new AbortController();
    const onData = (chunk: string, stream: "out" | "err"): void => {
      o.log?.write(stream, chunk);
      record.totalChars += chunk.length;
      record.output += chunk;
      if (record.output.length > MAX_OUTPUT + OUTPUT_SLACK) {
        const cut = record.output.length - MAX_OUTPUT;
        record.droppedChars += cut;
        record.output = record.output.slice(cut);
      }
      o.spill?.write(chunk);
      o.terminal?.write(chunk);
    };
    const run = this.deps.run ?? runCommand;
    const done = run({ command: o.command, cwd: o.cwd, timeoutMs: o.timeoutMs, signal: abort.signal, ...(o.backend ? { backend: o.backend } : {}), ...(o.fallback ? { fallback: true } : {}), ...(o.workerBinary ? { workerBinary: o.workerBinary } : {}), onData, onSpawn: (pid) => { record.pid = pid; }, onTermination: (t) => { record.termination = t; } }).then(
      (r) => {
        record.exitCode = r.exitCode;
        record.signal = r.signal;
        record.state = r.timedOut ? "timed_out" : "exited";
      },
      (e: unknown) => {
        record.state = e instanceof ProtocolError && e.code === "Cancelled" ? "cancelled" : "unknown";
      },
    ).finally(() => {
      const status = record.state === "timed_out" ? "timed out" : record.state === "cancelled" ? "cancelled" : record.exitCode === null ? `terminated by ${record.signal ?? "signal"}` : `exit code ${record.exitCode}`;
      o.log?.end(status); // first: nothing after it (artifact, terminal) may keep the log open
      void o.spill?.end(); // the run's own result never waits for or depends on the artifact
      record.endedAt = this.now();
      // A pending cancellation is confirmed only when the tree is demonstrably gone (see `proofOf`); one whose tree could not be
      // verified, still has survivors or ended without a trustworthy result stays unknown.
      if (record.cancel === "requested" || record.cancel === "signal_sent" || record.cancel === "unknown") record.cancel = proofOf(record) === "gone" ? "confirmed" : "unknown";
      // Never "success" or "failure" for an end that cannot be verified: a state or cancellation that is unknown, or a tree that is not demonstrably gone, is unverified.
      const outcome = record.state === "unknown" || record.cancel === "unknown" || unresolved(record) ? "unverified" : record.state === "exited" && record.exitCode === 0 ? "success" : "failure";
      o.terminal?.finish(`\r\n[CodeMCP] ${status} in ${record.endedAt - record.startedAt} ms`, { outcome });
    });
    o.terminal?.write(`$ ${o.command}\r\n`);
    this.live.set(record.id, { record, abort, done });
    return record;
  }

  /** Whether `env` may see `r`: the caller sees what it and its subagent runs started, a run only what it started itself. */
  private sees(env: ExecutionEnvelope, r: ProcessRecord): boolean {
    return r.caller === env.callerId && r.generation === env.activationGeneration && (env.agentId === undefined || r.agentId === env.agentId);
  }

  /** The record for `env`'s caller, subagent run and activation; anything else looks like it does not exist. */
  get(env: ExecutionEnvelope, id: string): ProcessRecord {
    const l = this.live.get(id);
    if (!l || !this.sees(env, l.record)) throw new ProtocolError("InvalidRequest", "no such process (it may have expired, or belong to another caller or workspace activation)");
    return l.record;
  }

  list(env: ExecutionEnvelope): ProcessRecord[] {
    return [...this.live.values()].map((l) => l.record).filter((r) => this.sees(env, r));
  }

  /** Every caller's records of one activation generation (the trusted operations view). */
  listAll(generation: number): ProcessRecord[] {
    return [...this.live.values()].map((l) => l.record).filter((r) => r.generation === generation);
  }

  /** Resolves when the process has ended (for callers that wait). */
  async finished(env: ExecutionEnvelope, id: string, timeoutMs: number): Promise<ProcessRecord> {
    const record = this.get(env, id);
    const l = this.live.get(id)!;
    await Promise.race([l.done, delay(timeoutMs)]);
    return record;
  }

  /**
   * Requests cancellation: `requested`, then `signal_sent` once the tree kill was issued, then `confirmed` when the
   * process has exited, or `unknown` when it still seems alive after a grace period.
   */
  async cancel(env: ExecutionEnvelope, id: string): Promise<ProcessRecord> {
    return this.stopRecord(this.get(env, id));
  }

  /** Like `cancel` for the trusted operations view: any caller's process of the given generation. */
  async stopAny(generation: number, id: string): Promise<ProcessRecord> {
    const l = this.live.get(id);
    if (!l || l.record.generation !== generation) throw new ProtocolError("InvalidRequest", "no such process (it may have expired, or belong to another workspace activation)");
    return this.stopRecord(l.record);
  }

  private async stopRecord(record: ProcessRecord): Promise<ProcessRecord> {
    if (record.state !== "running") {
      // An unproven end can be checked (and the identified survivors stopped) again; anything else is already final.
      if (unresolved(record)) await Promise.race([this.reprobe(record, this.confirmMs), delay(this.confirmMs)]);
      return record;
    }
    const l = this.live.get(record.id)!;
    record.cancel = "requested";
    l.abort.abort(); // the runner issues the tree kill synchronously from the abort handler
    record.cancel = "signal_sent";
    await Promise.race([l.done, delay(this.confirmMs)]);
    // Not finished within the bound: never claim more than is known.
    if (record.state === "running") record.cancel = "unknown";
    return record;
  }

  /**
   * Kills everything still running (the workspace changed or the host is closing) and forgets the records that ended
   * cleanly. A process whose tree is not demonstrably gone stays on record (state `running` or `unknown`, cancellation
   * `unknown`) and is returned, so nothing that may still run is reported as finished. Waits are bounded.
   */
  async clear(boundMs: number = this.confirmMs): Promise<ProcessRecord[]> {
    const all = [...this.live.values()];
    for (const l of all) {
      if (l.record.state !== "running") continue;
      l.record.cancel = "signal_sent";
      l.abort.abort();
    }
    // Records that ended without proof are looked at again alongside the kills in flight.
    await Promise.race([Promise.all(all.map((l) => (l.record.state === "running" ? l.done : this.reprobe(l.record, boundMs)))), delay(boundMs)]);
    const unresolvedNow: ProcessRecord[] = [];
    for (const l of all) {
      const r = l.record;
      if (r.state === "running") r.cancel = "unknown";
      if (unresolved(r)) unresolvedNow.push(r);
      else this.live.delete(r.id);
    }
    return unresolvedNow;
  }

  /**
   * Looks at the tree of a record that ended without proof once more (killing only members identified earlier), replacing its
   * termination with the new answer. Records that kept no identity of the tree stay unknown: nothing is safe to look at.
   */
  private async reprobe(r: ProcessRecord, boundMs: number): Promise<void> {
    const t = r.termination;
    if (r.state === "running" || r.pid === undefined || t === undefined || t.outcome === "gone") return;
    if (!((t.members?.length ?? 0) > 0 || (process.platform !== "win32" && t.group !== undefined))) return;
    const pending = this.reprobing.get(r.id);
    if (pending) return pending;
    const run = (async (): Promise<void> => {
      try {
        const next = await (this.deps.retry ?? retryTermination)(r.pid as number, t, boundMs);
        r.termination = next;
        if (next.outcome === "gone" && r.cancel === "unknown") r.cancel = "confirmed";
      } catch {
        /* the earlier answer stands */
      } finally {
        this.reprobing.delete(r.id);
      }
    })();
    this.reprobing.set(r.id, run);
    return run;
  }

  /**
   * Drops a record that ended without proof, only because the person stated they checked outside CodeMCP that nothing of it still
   * runs. A running record is never dropped, and nothing here claims the tree is gone. False when there was nothing to drop.
   */
  forget(generation: number, id: string): boolean {
    const l = this.live.get(id);
    if (!l || l.record.generation !== generation || l.record.state === "running" || !unresolved(l.record)) return false;
    return this.live.delete(id);
  }

  private prune(): void {
    const cutoff = this.now() - RETAIN_MS;
    const finished = [...this.live.values()].filter((l) => l.record.state !== "running" && !unresolved(l.record));
    for (const l of finished) if ((l.record.endedAt ?? 0) < cutoff) this.live.delete(l.record.id);
    const left = [...this.live.values()].filter((l) => l.record.state !== "running" && !unresolved(l.record));
    for (const l of left.slice(0, Math.max(0, left.length - MAX_RECORDS))) this.live.delete(l.record.id);
  }
}

/**
 * What is known about the end of the process tree behind a record: `gone` only when it is demonstrated (a verified kill) or
 * when the shell CodeMCP started ended by itself without anything asking it to stop; `survivors` when the kill left some; and
 * `unknown` for everything else (still running, a run that ended without a trustworthy result, a cancellation nobody verified).
 * A child's `close` event alone is never proof that its descendants stopped.
 */
export type TerminationProof = "gone" | "survivors" | "unknown";

export function proofOf(r: ProcessRecord): TerminationProof {
  if (r.state === "running") return "unknown";
  if (r.termination !== undefined) return r.termination.outcome;
  if (r.cancel === "unknown") return "unknown";
  // Never spawned: nothing ran. Spawned but ended as cancelled, timed out or without a result with no proof of the tree: unknown.
  if (r.state === "cancelled" || r.state === "unknown" || r.state === "timed_out") return r.pid === undefined ? "gone" : "unknown";
  return "gone";
}

/** True while nothing proves that the process tree behind a record is gone. */
const unresolved = (r: ProcessRecord): boolean => proofOf(r) !== "gone";

/** Bounded view of a record for tool results. */
export function describeProcess(r: ProcessRecord): Record<string, unknown> {
  return {
    processId: r.id,
    kind: r.kind,
    command: r.command.length > 300 ? r.command.slice(0, 300) + "…" : r.command,
    state: r.state,
    cancel: r.cancel,
    proof: proofOf(r),
    ...(r.termination ? { termination: { outcome: r.termination.outcome, survivors: r.termination.survivors } } : {}),
    pid: r.pid ?? null,
    exitCode: r.exitCode,
    signal: r.signal,
    startedAt: r.startedAt,
    endedAt: r.endedAt ?? null,
    durationMs: (r.endedAt ?? Date.now()) - r.startedAt,
    outputChars: r.totalChars,
    outputDroppedChars: r.droppedChars,
    ...(r.spill?.describe() ? { artifact: r.spill.describe() } : {}),
  };
}
