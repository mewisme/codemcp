import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { appendFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Execution logs: everything a command, process, test run or eval cell wrote to stdout and stderr, one log per run, kept in a
 * private directory so the person can read it in a read-only editor next to their work. A log is independent of the terminal
 * that displayed the run: closing or cleaning a terminal never touches it, and removing a log never touches a run.
 *
 * What is stored is exactly the masked text the live output path produced (secrets were masked per stream, also across chunks);
 * raw output is never kept. A log is plain text, one line per output line, tagged by stream:
 *
 *   `in  | text`   input (the command or cell source that was run, and anything written to its stdin)
 *   `out | text`   stdout        `err | text`   stderr        `# text`   a note of CodeMCP itself (header, status)
 *
 * Logs are for the editor user only: no MCP tool reads them, and nothing here is part of any tool result.
 */

export type LogSource = "command" | "process" | "test" | "eval";
export type LogStream = "in" | "out" | "err";
const TAG: Record<LogStream, string> = { in: "in  | ", out: "out | ", err: "err | " };
const STREAMS: readonly LogStream[] = ["in", "out", "err"];
export type LogState = "running" | "ended";

export interface LogInfo {
  id: string;
  source: LogSource;
  /** A masked, shortened display form of the command or cell title. */
  title: string;
  /** The operation or process the log belongs to (`proc-…`, `evc-…`), once known: how the Operations page finds its log. */
  ref: string | undefined;
  /** The call that started the run. */
  operationId: string;
  generation: number;
  /** The workspace identity the run belongs to: logs can be cleaned for one workspace or for all. */
  workspace: string;
  state: LogState;
  /** How the run ended ("exit code 0", "timed out", …); absent while it runs. */
  status: string | undefined;
  startedAt: number;
  endedAt: number | undefined;
  /** When the sweep will remove this log (its end plus the retention); absent while it runs or when automatic cleanup is off. */
  expiresAt: number | undefined;
  /** Bytes stored. */
  bytes: number;
  /** Output beyond a limit was not stored; the log says so. */
  capped: boolean;
  droppedBytes: number;
}

export interface LogOpenOptions {
  source: LogSource;
  title: string;
  operationId: string;
  generation: number;
  workspace: string;
  ref?: string | undefined;
}

export interface LogHandle {
  readonly id: string;
  /** Appends masked output. Never throws into the run. */
  write(stream: LogStream, text: string): void;
  /** The operation or process id once the run has one. */
  setRef(ref: string): void;
  /** Writes the closing line and marks the log ended. Only the first call counts. */
  end(status: string): void;
}

export interface ExecLogOptions {
  now?: () => number;
  /** Master switch, read at every `open`: when false nothing is recorded. */
  enabled?: () => boolean;
  /** How long an ended log is kept (its deadline). */
  ttlMs?: () => number;
  /** Whether the periodic sweep removes ended logs past their deadline; read at every sweep. On when absent. Count and byte limits always apply. */
  autoCleanup?: () => boolean;
  /** How often the sweep runs while logs exist. */
  sweepMs?: number;
  maxLogBytes?: number;
  maxTotalBytes?: number;
  maxLogs?: number;
  /** A half line is written after this much silence so a prompt or a progress line is visible while the run waits. */
  idleFlushMs?: number;
}

const DEFAULTS = { sweepMs: 60_000, ttlMs: 24 * 60 * 60_000, maxLogBytes: 8 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024, maxLogs: 200, idleFlushMs: 300 };
const TITLE_CHARS = 160;
/** Directories of other (crashed) hosts are removed only when this old; a live window keeps its own fresh. */
const STALE_DIR_MS = 24 * 60 * 60_000;

// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/** Terminal control sequences and control characters mean nothing in a text editor (a bare carriage return ends a line like a progress bar does). */
function plain(text: string): string {
  return text.replace(ESCAPES, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(CONTROL, "");
}

export interface LogEntry {
  info: LogInfo;
  file: string;
  /** Writes accepted and not yet on disk finish in order; a read waits for them. */
  chain: Promise<void>;
  removed: boolean;
}

class Handle implements LogHandle {
  private partial: Record<LogStream, string> = { in: "", out: "", err: "" };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ended = false;

  constructor(private readonly store: ExecLogStore, private readonly entry: LogEntry) {}

  get id(): string {
    return this.entry.info.id;
  }

  setRef(ref: string): void {
    this.entry.info.ref = ref;
  }

  write(stream: LogStream, text: string): void {
    if (this.ended || this.entry.removed || text === "") return;
    const lines = plain(text).split("\n");
    // The other stream's half line is finished first so the file keeps the order the output arrived in.
    for (const other of STREAMS) if (other !== stream && this.partial[other] !== "") this.flush(other);
    const last = lines.pop() ?? "";
    if (lines.length > 0) {
      lines[0] = this.partial[stream] + lines[0];
      this.partial[stream] = "";
      this.store.append(this.entry, lines.map((l) => `${TAG[stream]}${l}\n`).join(""));
    } else {
      this.partial[stream] += last;
      this.arm();
      return;
    }
    this.partial[stream] += last;
    if (this.partial[stream] !== "") this.arm();
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      for (const x of STREAMS) this.flush(x);
    }, this.store.idleFlushMs);
    this.timer.unref();
  }

  private flush(stream: LogStream): void {
    const p = this.partial[stream];
    if (p === "") return;
    this.partial[stream] = "";
    this.store.append(this.entry, `${TAG[stream]}${p}\n`);
  }

  end(status: string): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    for (const x of STREAMS) this.flush(x);
    this.store.finish(this.entry, status);
  }
}

class NoLog implements LogHandle {
  readonly id = "";
  write(): void {}
  setRef(): void {}
  end(): void {}
}

/** The handle used when logging is off or storage is unavailable: every call is a no-op, so a run never depends on its log. */
export const NO_LOG: LogHandle = new NoLog();

export class ExecLogStore {
  private readonly entries = new Map<string, LogEntry>();
  private readonly dir: string | undefined;
  private readonly now: () => number;
  readonly idleFlushMs: number;
  private total = 0;
  private made = false;
  private disposed = false;
  private sweeper: ReturnType<typeof setInterval> | undefined;

  /** `root` is the private parent directory: this store works in a directory of its own below it and sweeps stale ones of other hosts. */
  constructor(root: string | undefined, private readonly opts: ExecLogOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.idleFlushMs = opts.idleFlushMs ?? DEFAULTS.idleFlushMs;
    if (root !== undefined) {
      this.sweepStaleHosts(root);
      this.dir = join(root, `h-${randomBytes(6).toString("hex")}`);
    }
  }

  private sweepStaleHosts(root: string): void {
    try {
      for (const n of readdirSync(root)) {
        if (!n.startsWith("h-")) continue;
        const p = join(root, n);
        try {
          if (this.now() - statSync(p).mtimeMs > STALE_DIR_MS) rmSync(p, { recursive: true, force: true });
        } catch {
          // another host owns it or it is gone: leave it
        }
      }
    } catch {
      // no parent directory yet
    }
  }

  get maxLogBytes(): number {
    return this.opts.maxLogBytes ?? DEFAULTS.maxLogBytes;
  }

  private get maxTotal(): number {
    return this.opts.maxTotalBytes ?? DEFAULTS.maxTotalBytes;
  }

  private get ttl(): number {
    return this.opts.ttlMs?.() ?? DEFAULTS.ttlMs;
  }

  /** Starts a log. Returns a no-op handle when logging is off or the store cannot write (the run is never affected). */
  open(o: LogOpenOptions): LogHandle {
    if (this.disposed || this.dir === undefined || this.opts.enabled?.() === false) return NO_LOG;
    try {
      if (!this.made) {
        mkdirSync(this.dir, { recursive: true });
        this.made = true;
      }
    } catch {
      return NO_LOG;
    }
    this.prune();
    const id = `log-${randomBytes(8).toString("hex")}`;
    const title = plain(o.title).replace(/\n/g, " ").slice(0, TITLE_CHARS);
    const entry: LogEntry = {
      info: { id, source: o.source, title, ref: o.ref, operationId: o.operationId, generation: o.generation, workspace: o.workspace, state: "running", status: undefined, startedAt: this.now(), endedAt: undefined, bytes: 0, capped: false, droppedBytes: 0, expiresAt: undefined },
      file: join(this.dir, `${id}.log`),
      chain: Promise.resolve(),
      removed: false,
    };
    this.entries.set(id, entry);
    this.armSweeper();
    this.append(entry, `# CodeMCP ${o.source} log\n# ${title}\n# started ${new Date(entry.info.startedAt).toISOString()}\n`, true);
    return new Handle(this, entry);
  }

  /** Stores `text` for `entry`, within the per-log and total limits. */
  append(entry: LogEntry, text: string, force = false): void {
    if (entry.removed) return;
    const n = Buffer.byteLength(text);
    if (!force && (entry.info.bytes + n > this.maxLogBytes || this.total + n > this.maxTotal)) {
      entry.info.droppedBytes += n;
      if (!entry.info.capped) {
        entry.info.capped = true;
        const note = "# log limit reached: the rest of the output was not stored\n";
        this.write(entry, note);
      }
      return;
    }
    this.write(entry, text);
  }

  private write(entry: LogEntry, text: string): void {
    const n = Buffer.byteLength(text);
    entry.info.bytes += n;
    this.total += n;
    entry.chain = entry.chain.then(() => appendFile(entry.file, text)).catch(() => undefined);
  }

  finish(entry: LogEntry, status: string): void {
    if (entry.info.state === "ended") return;
    entry.info.state = "ended";
    entry.info.status = status;
    entry.info.endedAt = this.now();
    this.write(entry, `# ended: ${plain(status).replace(/\n/g, " ").slice(0, 200)} after ${entry.info.endedAt - entry.info.startedAt} ms\n`);
    this.prune();
  }

  /** The sweep runs while any log exists and stops by itself when none is left; it never keeps the host alive. */
  private armSweeper(): void {
    if (this.sweeper !== undefined || this.disposed) return;
    this.sweeper = setInterval(() => {
      this.prune();
      if (this.entries.size === 0) this.stopSweeper();
    }, this.opts.sweepMs ?? DEFAULTS.sweepMs);
    this.sweeper.unref();
  }

  private stopSweeper(): void {
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /** Runs the deadline sweep now (the periodic timer calls the same). Returns how many logs it removed. */
  sweep(): number {
    const before = this.entries.size;
    this.prune();
    return before - this.entries.size;
  }

  /** Ended logs past their deadline (when automatic cleanup is on), over the count or over the byte budget go, oldest first. A running log is never removed. */
  private prune(): void {
    const cutoff = this.now() - this.ttl;
    const maxLogs = this.opts.maxLogs ?? DEFAULTS.maxLogs;
    const ended = [...this.entries.values()].filter((e) => e.info.state === "ended").sort((a, b) => (a.info.endedAt ?? 0) - (b.info.endedAt ?? 0));
    if (this.opts.autoCleanup?.() !== false) for (const e of ended) if ((e.info.endedAt ?? 0) < cutoff) void this.drop(e);
    for (const e of ended) {
      if (e.removed) continue;
      if (this.entries.size <= maxLogs && this.total <= this.maxTotal * 0.75) break;
      void this.drop(e);
    }
  }

  private drop(e: LogEntry): Promise<void> {
    if (e.removed) return Promise.resolve();
    e.removed = true;
    this.entries.delete(e.info.id);
    this.total = Math.max(0, this.total - e.info.bytes);
    const file = e.file;
    return e.chain.then(() => rm(file, { force: true })).catch(() => undefined);
  }

  /** Newest first. */
  list(): LogInfo[] {
    const auto = this.opts.autoCleanup?.() !== false;
    return [...this.entries.values()].map((e) => ({ ...e.info, expiresAt: auto && e.info.endedAt !== undefined ? e.info.endedAt + this.ttl : undefined })).sort((a, b) => b.startedAt - a.startedAt);
  }

  /** The stored text of one log, once everything accepted so far is on disk; undefined for an unknown or removed id. */
  async read(id: string): Promise<{ info: LogInfo; text: string } | undefined> {
    const e = this.entries.get(id);
    if (!e || e.removed) return undefined;
    await e.chain;
    try {
      const text = await readFile(e.file, "utf8");
      return e.removed ? undefined : { info: { ...e.info }, text };
    } catch {
      return undefined;
    }
  }

  /**
   * The cleaning action: every ended log of one workspace (or of all) is removed; a log whose run is still going is emptied and keeps recording from now on
   * (the run is never touched).
   */
  async clear(scope: { workspace: string } | "all" = "all"): Promise<{ removed: number; restarted: number }> {
    let removed = 0;
    let restarted = 0;
    const pending: Promise<void>[] = [];
    for (const e of [...this.entries.values()]) {
      if (scope !== "all" && e.info.workspace !== scope.workspace) continue;
      if (e.info.state === "ended") {
        pending.push(this.drop(e));
        removed++;
      } else {
        this.total = Math.max(0, this.total - e.info.bytes);
        e.info.bytes = 0;
        e.info.capped = false;
        e.info.droppedBytes = 0;
        const head = `# CodeMCP ${e.info.source} log, cleared ${new Date(this.now()).toISOString()} while the run continued\n# ${e.info.title}\n`;
        e.info.bytes = Buffer.byteLength(head);
        this.total += e.info.bytes;
        e.chain = e.chain.then(() => writeFile(e.file, head)).catch(() => undefined);
        pending.push(e.chain);
        restarted++;
      }
    }
    await Promise.all(pending);
    return { removed, restarted };
  }

  /** Waits until everything accepted so far is on disk. */
  async settled(): Promise<void> {
    await Promise.all([...this.entries.values()].map((e) => e.chain));
  }

  /** The host is closing: the directory goes. */
  dispose(): void {
    this.disposed = true;
    this.stopSweeper();
    this.entries.clear();
    this.total = 0;
    if (this.dir !== undefined) {
      try {
        rmSync(this.dir, { recursive: true, force: true });
      } catch {
        // a still-open handle on Windows: the stale sweep of the next host removes it
      }
    }
  }
}
