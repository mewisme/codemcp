import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { LogHandle } from "./exec-log.js";
import type { TerminalSink } from "./editor-api.js";
import type { Termination } from "./proctree.js";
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
  /** Output kept for paging: the most recent MAX_OUTPUT characters. */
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
  workerBinary?: string | undefined;
  /** Where the run's complete masked output goes. The supervisor sets its ref to the record id and ends it exactly once. */
  log?: LogHandle | undefined;
}

const MAX_OUTPUT = 512 * 1024;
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

  constructor(
    private readonly now: () => number = Date.now,
    private readonly deps: { run?: typeof runCommand; confirmMs?: number } = {},
  ) {}

  private get confirmMs(): number {
    return this.deps.confirmMs ?? CONFIRM_MS;
  }

  start(env: ExecutionEnvelope, o: StartOptions): ProcessRecord {
    this.prune();
    let running = 0;
    for (const l of this.live.values()) if (l.record.state === "running") running++;
    if (running >= MAX_RUNNING) throw new ProtocolError("RateLimited", `at most ${MAX_RUNNING} processes may run at once`);
    const record: ProcessRecord = {
      id: `proc-${this.now().toString(36)}-${(++this.seq).toString(36)}`,
      caller: env.callerId,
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
      if (record.output.length > MAX_OUTPUT) {
        const cut = record.output.length - MAX_OUTPUT;
        record.droppedChars += cut;
        record.output = record.output.slice(cut);
      }
      o.spill?.write(chunk);
      o.terminal?.write(chunk.replace(/\r?\n/g, "\r\n"));
    };
    const run = this.deps.run ?? runCommand;
    const done = run({ command: o.command, cwd: o.cwd, timeoutMs: o.timeoutMs, signal: abort.signal, ...(o.backend ? { backend: o.backend } : {}), ...(o.workerBinary ? { workerBinary: o.workerBinary } : {}), onData, onSpawn: (pid) => { record.pid = pid; }, onTermination: (t) => { record.termination = t; } }).then(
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
      // A pending cancellation is confirmed only when the tree is demonstrably gone. A process that ended by itself
      // (no kill was needed) is gone too; one whose tree could not be verified or still has survivors stays unknown.
      if (record.cancel === "requested" || record.cancel === "signal_sent") record.cancel = record.termination === undefined || record.termination.outcome === "gone" ? "confirmed" : "unknown";
      // Never "success" or "failure" for an end that cannot be verified: a state or cancellation that is unknown, or a tree that is not demonstrably gone, is unverified.
      const outcome = record.state === "unknown" || record.cancel === "unknown" || (record.termination !== undefined && record.termination.outcome !== "gone") ? "unverified" : record.state === "exited" && record.exitCode === 0 ? "success" : "failure";
      o.terminal?.finish(`\r\n[CodeMCP] ${status} in ${record.endedAt - record.startedAt} ms`, { outcome });
    });
    o.terminal?.write(`$ ${o.command}\r\n`);
    this.live.set(record.id, { record, abort, done });
    return record;
  }

  /** The record for `env`'s caller and activation; anything else looks like it does not exist. */
  get(env: ExecutionEnvelope, id: string): ProcessRecord {
    const l = this.live.get(id);
    if (!l || l.record.caller !== env.callerId || l.record.generation !== env.activationGeneration) throw new ProtocolError("InvalidRequest", "no such process (it may have expired, or belong to another caller or workspace activation)");
    return l.record;
  }

  list(env: ExecutionEnvelope): ProcessRecord[] {
    return [...this.live.values()].map((l) => l.record).filter((r) => r.caller === env.callerId && r.generation === env.activationGeneration);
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
    if (record.state !== "running") return record;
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
  async clear(): Promise<ProcessRecord[]> {
    const all = [...this.live.values()];
    for (const l of all) {
      if (l.record.state !== "running") continue;
      l.record.cancel = "signal_sent";
      l.abort.abort();
    }
    await Promise.race([Promise.all(all.map((l) => l.done)), delay(this.confirmMs)]);
    const unresolved: ProcessRecord[] = [];
    for (const l of all) {
      const r = l.record;
      if (r.state === "running" || r.cancel === "unknown" || (r.termination !== undefined && r.termination.outcome !== "gone")) {
        if (r.state === "running") r.cancel = "unknown";
        unresolved.push(r);
      } else this.live.delete(r.id);
    }
    return unresolved;
  }

  private prune(): void {
    const cutoff = this.now() - RETAIN_MS;
    const finished = [...this.live.values()].filter((l) => l.record.state !== "running" && !unresolved(l.record));
    for (const l of finished) if ((l.record.endedAt ?? 0) < cutoff) this.live.delete(l.record.id);
    const left = [...this.live.values()].filter((l) => l.record.state !== "running" && !unresolved(l.record));
    for (const l of left.slice(0, Math.max(0, left.length - MAX_RECORDS))) this.live.delete(l.record.id);
  }
}

/** True while nothing proves that the process tree behind a record is gone. */
const unresolved = (r: ProcessRecord): boolean => r.cancel === "unknown" || (r.termination !== undefined && r.termination.outcome !== "gone");

/** Bounded view of a record for tool results. */
export function describeProcess(r: ProcessRecord): Record<string, unknown> {
  return {
    processId: r.id,
    kind: r.kind,
    command: r.command.length > 300 ? r.command.slice(0, 300) + "…" : r.command,
    state: r.state,
    cancel: r.cancel,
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
