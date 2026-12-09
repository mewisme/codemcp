import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { TerminalSink } from "./editor-api.js";
import { runCommand } from "./runner.js";

/** How a cancellation request has progressed. `confirmed` only after the process exited; `unknown` when it may still run. */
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
  /** Output kept for paging: the most recent MAX_OUTPUT characters. */
  output: string;
  /** Characters dropped from the front of `output` (so offsets are absolute). */
  droppedChars: number;
  totalChars: number;
  /** Free-form data a higher-level tool attaches (test report spec, parent run). */
  meta: Record<string, unknown>;
}

export interface StartOptions {
  kind: "process" | "test";
  command: string;
  cwd: string;
  timeoutMs: number;
  terminal: TerminalSink | undefined;
  meta?: Record<string, unknown>;
}

const MAX_OUTPUT = 512 * 1024;
const MAX_RUNNING = 8;
const MAX_RECORDS = 50;
const RETAIN_MS = 60 * 60_000;
/** How long a killed process may take to report its exit before cancellation is called `unknown`. */
const CONFIRM_MS = 5000;

// Promise.withResolvers is not available in the Node of the oldest supported editor, so the executor form stays.
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref());

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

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

  constructor(private readonly now: () => number = Date.now) {}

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
      output: "",
      droppedChars: 0,
      totalChars: 0,
      meta: o.meta ?? {},
    };
    const abort = new AbortController();
    const onData = (chunk: string): void => {
      record.totalChars += chunk.length;
      record.output += chunk;
      if (record.output.length > MAX_OUTPUT) {
        const cut = record.output.length - MAX_OUTPUT;
        record.droppedChars += cut;
        record.output = record.output.slice(cut);
      }
      o.terminal?.write(chunk.replace(/\r?\n/g, "\r\n"));
    };
    const done = runCommand({ command: o.command, cwd: o.cwd, timeoutMs: o.timeoutMs, signal: abort.signal, onData, onSpawn: (pid) => { record.pid = pid; } }).then(
      (r) => {
        record.exitCode = r.exitCode;
        record.signal = r.signal;
        record.state = r.timedOut ? "timed_out" : "exited";
      },
      (e: unknown) => {
        record.state = e instanceof ProtocolError && e.code === "Cancelled" ? "cancelled" : "unknown";
      },
    ).finally(() => {
      record.endedAt = this.now();
      // The process is gone (its pipes closed): a pending cancellation is now confirmed.
      if (record.cancel === "requested" || record.cancel === "signal_sent") record.cancel = "confirmed";
      const status = record.state === "timed_out" ? "timed out" : record.state === "cancelled" ? "cancelled" : record.exitCode === null ? `terminated by ${record.signal ?? "signal"}` : `exit code ${record.exitCode}`;
      o.terminal?.finish(`\r\n[CodeMCP] ${status} in ${record.endedAt - record.startedAt} ms`);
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
    await Promise.race([l.done, delay(CONFIRM_MS)]);
    if (record.state === "running") record.cancel = record.pid !== undefined && !alive(record.pid) ? "confirmed" : "unknown";
    return record;
  }

  /** Kills everything still running (the workspace changed or the host is closing) and forgets all records. */
  async clear(): Promise<void> {
    const all = [...this.live.values()];
    for (const l of all) if (l.record.state === "running") l.abort.abort();
    await Promise.race([Promise.all(all.map((l) => l.done)), delay(CONFIRM_MS)]);
    this.live.clear();
  }

  private prune(): void {
    const cutoff = this.now() - RETAIN_MS;
    const finished = [...this.live.values()].filter((l) => l.record.state !== "running");
    for (const l of finished) if ((l.record.endedAt ?? 0) < cutoff) this.live.delete(l.record.id);
    const left = [...this.live.values()].filter((l) => l.record.state !== "running");
    for (const l of left.slice(0, Math.max(0, left.length - MAX_RECORDS))) this.live.delete(l.record.id);
  }
}

/** Bounded view of a record for tool results. */
export function describeProcess(r: ProcessRecord): Record<string, unknown> {
  return {
    processId: r.id,
    kind: r.kind,
    command: r.command.length > 300 ? r.command.slice(0, 300) + "…" : r.command,
    state: r.state,
    cancel: r.cancel,
    pid: r.pid ?? null,
    exitCode: r.exitCode,
    signal: r.signal,
    startedAt: r.startedAt,
    endedAt: r.endedAt ?? null,
    durationMs: (r.endedAt ?? Date.now()) - r.startedAt,
    outputChars: r.totalChars,
    outputDroppedChars: r.droppedChars,
  };
}
