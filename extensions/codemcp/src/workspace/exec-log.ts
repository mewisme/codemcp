import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { appendFile, open, readFile, rm, writeFile, type FileHandle } from "node:fs/promises";
import { charBoundary } from "@codemcp/protocol";
import { join } from "node:path";
import { promisify } from "node:util";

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
 *
 * Storage rules: the directories are 0700 and the files 0600 on POSIX (enforced and verified; when that cannot be established
 * logging switches itself off and `storage()` says why, the run is never affected). On Windows the host directory gets an ACL for
 * the current user only (inheritance removed, files inherit it), applied with icacls and read back before anything is written to it;
 * the first runs are queued meanwhile, and if the ACL cannot be established or verified their output is discarded and logging stays
 * off for this window. Every host keeps a directory of its own with an
 * owner record (pid) and a heartbeat file; a directory of another host is removed only when that host is verifiably gone.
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
  /** Some output could not be written to disk (the run was not affected). */
  failed: boolean;
}

/** Whether new runs can be logged at all: `ok: false` says why (a private folder could not be made or secured). */
export interface LogStorage {
  ok: boolean;
  reason: string | undefined;
}

/** One page of a log: `offset`..`next` are byte offsets of the stored file, always on a character boundary. */
export interface LogPage {
  info: LogInfo;
  /** Changes whenever the stored text is rewritten (a clear of a running log): offsets of another epoch mean nothing. Appends keep it. */
  epoch: number;
  offset: number;
  next: number;
  /** Stored bytes when the page was read. */
  size: number;
  /** Nothing more was stored beyond `next` when the page was read. */
  eof: boolean;
  text: string;
}

/** The page asked for belongs to an older epoch of the log (it was cleared meanwhile) or lies beyond its end. */
export class LogStaleError extends Error {
  constructor() {
    super("the log changed while it was being read");
  }
}

/** The offset asked for is not on a character boundary. */
export class LogOffsetError extends Error {
  constructor() {
    super("invalid log offset");
  }
}

export interface LogProbe {
  alive: boolean;
  /** When the probe can tell when the process started (epoch ms); absent otherwise. */
  startedAt?: number | undefined;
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
  /** Whether this log stores the input of its run. Absent or false: only a note that input is not recorded. */
  readonly inputLogging?: boolean;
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
  /** Whether the input of a run (command text, cell source, stdin) is stored in its log; read at every `open`. Off when absent. */
  logInput?: () => boolean;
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
  /** Bytes accepted but not yet on disk, per log; output beyond it is dropped and counted (default 4 MiB). */
  maxPendingBytes?: number;
  /** How often this host refreshes its heartbeat file (default 30 s). */
  heartbeatMs?: number;
  /** A host whose heartbeat is older than this and whose process is gone may be cleaned up by another host (default 5 min). */
  staleHeartbeatMs?: number;
  /** Process id of this host (default this process). */
  pid?: number;
  /** Asks whether another process is alive (default: signal 0). */
  probe?: (pid: number) => LogProbe;
  /**
   * Restricts a new host directory to the current user, asynchronously; rejects when that cannot be established or verified. Default: the
   * user-only ACL on Windows, nothing elsewhere (POSIX modes are set and verified synchronously). Nothing is written to the directory before it resolves.
   */
  protect?: (dir: string) => Promise<void>;
}

const DEFAULTS = { sweepMs: 60_000, ttlMs: 24 * 60 * 60_000, maxLogBytes: 8 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024, maxLogs: 200, idleFlushMs: 300, maxPendingBytes: 4 * 1024 * 1024, heartbeatMs: 30_000, staleHeartbeatMs: 5 * 60_000 };
const TITLE_CHARS = 160;
/** A half line longer than this is written as a line of its own so a stream without newlines cannot grow memory. */
const PARTIAL_MAX = 64 * 1024;
/** Text handed to one `write` is processed in pieces of this size. */
const SLICE = 64 * 1024;
/** A page of a log is at most this many bytes of stored text; even with JSON escaping it stays far below the protocol frame cap. */
export const PAGE_BYTES = 192 * 1024;
export const PAGE_MAX_BYTES = 256 * 1024;
const PAGE_MIN_BYTES = 4 * 1024;
/** A directory without a readable owner record (an older version, or a crash before the record) is removed only when this old. */
const STALE_DIR_MS = 24 * 60 * 60_000;
const OWNER_FILE = "owner.json";
const BEAT_FILE = "heartbeat";
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const POSIX = process.platform !== "win32";
const run = promisify(execFile);
const WIN_TOOL_TIMEOUT_MS = 15_000;

/** Runs a Windows system tool directly (no shell) with a time limit and returns what it printed. */
async function winTool(exe: string, args: string[]): Promise<string> {
  const path = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", exe);
  return (await run(path, args, { timeout: WIN_TOOL_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 })).stdout;
}

/** The SIDs that SDDL writes as two letters and that can be the account a program runs as. */
const SDDL_ACCOUNTS: Readonly<Record<string, RegExp>> = { SY: /^S-1-5-18$/, LS: /^S-1-5-19$/, NS: /^S-1-5-20$/, LA: /-500$/ };

/** The saved form of the ACL is the same in every display language: protected, and one entry that allows full control, inherited by files and folders. */
function onlyAllows(acl: string, sid: string): boolean {
  const who = /D:P[A-Z]*\(A;OICI;FA;;;([^()]+)\)\s*$/.exec(acl)?.[1];
  return who !== undefined && (who === sid || SDDL_ACCOUNTS[who]?.test(sid) === true);
}

/**
 * Gives `dir` an ACL with one entry, full control for the current user (by SID, so a rename or the language cannot break it), inheritance
 * removed and inherited by the files made in it; then reads the ACL back and fails unless that entry is the only one. What the tools
 * print is translated on some systems, so nothing is concluded from it.
 */
export async function protectWindowsDir(dir: string, runTool: typeof winTool = winTool): Promise<void> {
  // A failed tool reports which step and its exit code, never its command line (it holds paths).
  const tool = async (step: string, exe: string, args: string[]): Promise<string> => {
    try {
      return await runTool(exe, args);
    } catch (e) {
      const code = typeof e === "object" && e !== null ? Reflect.get(e, "code") : undefined;
      throw new Error(`${step} failed (${typeof code === "number" || typeof code === "string" ? String(code) : "no exit code"})`, { cause: e });
    }
  };
  const who = await tool("whoami", "whoami.exe", ["/user", "/fo", "csv", "/nh"]);
  const sid = /S-1-\d+(?:-\d+)+/.exec(who)?.[0];
  if (sid === undefined) throw new Error("the current user was not identified");
  // Back to the inherited default first: a folder made by an elevated process can carry explicit entries (SYSTEM, Administrators)
  // that removing inheritance alone would leave behind.
  await tool("icacls reset", "icacls.exe", [dir, "/reset"]);
  await tool("icacls grant", "icacls.exe", [dir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`]);
  const saved = join(dir, "acl");
  try {
    await tool("icacls read-back", "icacls.exe", [dir, "/save", saved]);
    if (!onlyAllows(await readFile(saved, "utf16le"), sid)) throw new Error("the folder is not limited to the current user");
  } finally {
    await rm(saved, { force: true });
  }
}

function defaultProbe(pid: number): LogProbe {
  try {
    process.kill(pid, 0);
    return { alive: true };
  } catch (e) {
    // EPERM: the process exists but is not ours. Anything unclear counts as alive.
    return { alive: !(typeof e === "object" && e !== null && Reflect.get(e, "code") === "ESRCH") };
  }
}

/** Throws unless `p` is a real directory (no link) that only this user can use; fixes the mode on POSIX when it is wider. */
function secureDir(p: string): void {
  const st = lstatSync(p);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("not a private directory");
  if (!POSIX) return;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error("directory owned by someone else");
  if ((st.mode & 0o077) !== 0) {
    chmodSync(p, PRIVATE_DIR);
    if ((lstatSync(p).mode & 0o077) !== 0) throw new Error("directory permissions could not be restricted");
  }
}

// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/** Terminal control sequences and control characters mean nothing in a text editor (a bare carriage return ends a line like a progress bar does). */
function plain(text: string): string {
  return text.replace(ESCAPES, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(CONTROL, "");
}

/** The length of the part of `buf[0, end)` that ends on a whole UTF-8 character. */
function wholeChars(buf: Buffer, end: number): number {
  let i = end - 1;
  while (i >= 0 && end - 1 - i < 3 && ((buf[i] ?? 0) & 0xc0) === 0x80) i--;
  if (i < 0) return end;
  const lead = buf[i] ?? 0;
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return end - i < need ? i : end;
}

export interface LogEntry {
  info: LogInfo;
  file: string;
  /** Writes accepted and not yet on disk finish in order; a read waits for them. */
  chain: Promise<void>;
  removed: boolean;
  /** Bumped when the stored text is rewritten: writes queued before it and half lines held before it are dropped. */
  epoch: number;
  /** Bytes accepted and not yet on disk. */
  pending: number;
  /** The note about output the disk could not take follows the last stored text already. */
  gapNoted: boolean;
  /** A size limit was reached: nothing more is stored (until a clear), so that the note about it stays the end of the output. */
  full: boolean;
  /** Writes accepted while an earlier write of the same epoch is still waiting go to disk together (one open per burst, not per chunk). */
  batch: { epoch: number; texts: string[]; bytes: number } | undefined;
}

class Handle implements LogHandle {
  private partial: Record<LogStream, string> = { in: "", out: "", err: "" };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ended = false;
  private seen: number;

  constructor(private readonly store: ExecLogStore, private readonly entry: LogEntry, readonly inputLogging: boolean) {
    this.seen = entry.epoch;
  }

  get id(): string {
    return this.entry.info.id;
  }

  setRef(ref: string): void {
    this.entry.info.ref = ref;
  }

  /** A clear of the log starts a new epoch: what was held back belongs to the cleared text and is dropped. */
  private sync(): void {
    if (this.seen === this.entry.epoch) return;
    this.seen = this.entry.epoch;
    this.partial = { in: "", out: "", err: "" };
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  write(stream: LogStream, text: string): void {
    this.sync();
    if (this.ended || this.entry.removed || text === "") return;
    for (let i = 0; i < text.length;) {
      let j = Math.min(text.length, i + SLICE);
      if (j < text.length && (text.charCodeAt(j) & 0xfc00) === 0xdc00) j--; // never split a surrogate pair
      this.feed(stream, text.slice(i, j));
      i = j;
    }
  }

  private feed(stream: LogStream, text: string): void {
    const lines = plain(text).split("\n");
    // The other stream's half line is finished first so the file keeps the order the output arrived in.
    for (const other of STREAMS) if (other !== stream && this.partial[other] !== "") this.flush(other);
    const last = lines.pop() ?? "";
    if (lines.length > 0) {
      lines[0] = this.partial[stream] + lines[0];
      this.partial[stream] = "";
      this.store.append(this.entry, lines.map((l) => `${TAG[stream]}${l}\n`).join(""));
    }
    this.partial[stream] += last;
    while (this.partial[stream].length > PARTIAL_MAX) {
      let cut = PARTIAL_MAX;
      if ((this.partial[stream].charCodeAt(cut) & 0xfc00) === 0xdc00) cut--; // never split a surrogate pair
      const head = this.partial[stream].slice(0, cut);
      this.partial[stream] = this.partial[stream].slice(cut);
      this.store.append(this.entry, `${TAG[stream]}${head}\n`);
    }
    if (this.partial[stream] !== "") this.arm();
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sync();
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
    this.sync();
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
  private readonly root: string | undefined;
  private readonly dir: string | undefined;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly startedAt: number;
  readonly idleFlushMs: number;
  private total = 0;
  private made = false;
  private disposed = false;
  private failure: string | undefined;
  /** Resolves true once the host directory is restricted to this user; false when that failed. Writes wait for it. */
  private guard: Promise<boolean> = Promise.resolve(true);
  /** Set when the restriction failed: no further log is opened in this window. */
  private blocked = false;
  private sweeper: ReturnType<typeof setInterval> | undefined;
  private beat: ReturnType<typeof setInterval> | undefined;

  /** `root` is the private parent directory: this store works in a directory of its own below it and sweeps the directories of hosts that are gone. */
  constructor(root: string | undefined, private readonly opts: ExecLogOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.idleFlushMs = opts.idleFlushMs ?? DEFAULTS.idleFlushMs;
    this.pid = opts.pid ?? process.pid;
    this.startedAt = Math.round(Date.now() - process.uptime() * 1000);
    this.root = root;
    if (root !== undefined) {
      this.dir = join(root, `h-${randomBytes(6).toString("hex")}`);
      this.sweepHosts();
    }
  }

  /**
   * Removes the directory of another host only when that host is verifiably gone: its owner record names a process that no longer
   * runs (or whose start time differs) AND its heartbeat is older than the stale limit. Anything ambiguous stays, however old.
   * A directory with no readable record is the work of an older version or a crash before the record: it goes only after 24 hours.
   */
  private sweepHosts(): void {
    const root = this.root;
    if (root === undefined) return;
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return; // no parent directory yet
    }
    const mine = this.dir === undefined ? undefined : this.dir.slice(root.length + 1);
    for (const n of names) {
      if (!n.startsWith("h-") || n === mine) continue;
      const p = join(root, n);
      try {
        if (this.hostGone(p)) rmSync(p, { recursive: true, force: true });
      } catch {
        // another host owns it or it is gone: leave it
      }
    }
  }

  private hostGone(p: string): boolean {
    const stale = this.opts.staleHeartbeatMs ?? DEFAULTS.staleHeartbeatMs;
    let owner: { pid: number; startedAt: number } | undefined;
    try {
      const o: unknown = JSON.parse(readFileSync(join(p, OWNER_FILE), "utf8"));
      const pid = typeof o === "object" && o !== null ? Reflect.get(o, "pid") : undefined;
      const at = typeof o === "object" && o !== null ? Reflect.get(o, "startedAt") : undefined;
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && typeof at === "number") owner = { pid, startedAt: at };
    } catch {
      owner = undefined;
    }
    if (owner === undefined) return this.now() - statSync(p).mtimeMs > STALE_DIR_MS;
    let beat: number | undefined;
    try {
      // An empty file is a heartbeat caught between its truncate and its write, not the epoch: Number("") is 0.
      const text = readFileSync(join(p, BEAT_FILE), "utf8").trim();
      const n = text === "" ? Number.NaN : Number(text);
      if (Number.isFinite(n)) beat = n;
    } catch {
      beat = undefined;
    }
    const heartbeatOld = beat !== undefined ? this.now() - beat > stale : this.now() - owner.startedAt > stale;
    if (!heartbeatOld) return false;
    const probe = (this.opts.probe ?? defaultProbe)(owner.pid);
    if (!probe.alive) return true;
    // Alive: it is the same host unless the process provably started at another time (the pid was reused).
    return probe.startedAt !== undefined && Math.abs(probe.startedAt - owner.startedAt) > 5_000;
  }

  get maxLogBytes(): number {
    return this.opts.maxLogBytes ?? DEFAULTS.maxLogBytes;
  }

  private get maxTotal(): number {
    return this.opts.maxTotalBytes ?? DEFAULTS.maxTotalBytes;
  }

  private get maxPending(): number {
    return this.opts.maxPendingBytes ?? DEFAULTS.maxPendingBytes;
  }

  private get ttl(): number {
    return this.opts.ttlMs?.() ?? DEFAULTS.ttlMs;
  }

  /** Whether new runs can be logged: a store without a usable private folder says why (shown on the Operations page). */
  storage(): LogStorage {
    if (this.dir === undefined) return { ok: false, reason: "no private storage folder is available" };
    return { ok: this.failure === undefined, reason: this.failure };
  }

  /** Makes this host's private directory with its owner record and heartbeat. */
  private ensureDir(): boolean {
    if (this.made) return true;
    const root = this.root;
    const dir = this.dir;
    if (root === undefined || dir === undefined) return false;
    try {
      mkdirSync(root, { recursive: true, mode: PRIVATE_DIR });
      secureDir(root);
      mkdirSync(dir, { mode: PRIVATE_DIR });
      secureDir(dir);
      writeFileSync(join(dir, OWNER_FILE), JSON.stringify({ v: 1, pid: this.pid, startedAt: this.startedAt }), { mode: PRIVATE_FILE, flag: "wx" });
      writeFileSync(join(dir, BEAT_FILE), String(this.now()), { mode: PRIVATE_FILE });
    } catch {
      this.failure = "the private log folder could not be created or restricted to this user, so new runs are not logged";
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // nothing to clean
      }
      return false;
    }
    this.failure = undefined;
    this.made = true;
    const protect = this.opts.protect ?? (POSIX ? undefined : protectWindowsDir);
    if (protect !== undefined) {
      this.guard = protect(dir).then(() => true, (e: unknown) => { this.protectionFailed(dir, e); return false; });
    }
    this.beat = setInterval(() => {
      if (this.disposed) return;
      writeFile(join(dir, BEAT_FILE), String(this.now()), { mode: PRIVATE_FILE }).catch(() => undefined);
    }, this.opts.heartbeatMs ?? DEFAULTS.heartbeatMs);
    this.beat.unref();
    return true;
  }

  /** The restriction of the host directory failed: what was accepted so far is discarded, the directory goes and logging stays off. */
  private protectionFailed(dir: string, cause: unknown): void {
    // The cause is one of this module's own short messages (step and exit code); anything else is not shown.
    const why = cause instanceof Error && /^(whoami|icacls [a-z-]+) failed \(\w+( \w+)*\)$|^the (folder has \d+ access entries instead of one|current user was not identified|one access entry is not the current user's)$/.test(cause.message) ? ` (${cause.message})` : "";
    this.failure = `the private log folder could not be restricted to this user${why}, so new runs are not logged`;
    this.blocked = true;
    clearInterval(this.beat);
    this.beat = undefined;
    for (const e of this.entries.values()) e.removed = true;
    this.entries.clear();
    this.total = 0;
    rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  /** Starts a log. Returns a no-op handle when logging is off or the store cannot write (the run is never affected). */
  open(o: LogOpenOptions): LogHandle {
    if (this.disposed || this.blocked || this.dir === undefined || this.opts.enabled?.() === false) return NO_LOG;
    if (!this.ensureDir()) return NO_LOG;
    this.prune();
    const id = `log-${randomBytes(8).toString("hex")}`;
    const title = plain(o.title).replace(/\n/g, " ").slice(0, TITLE_CHARS);
    const entry: LogEntry = {
      info: { id, source: o.source, title, ref: o.ref, operationId: o.operationId, generation: o.generation, workspace: o.workspace, state: "running", status: undefined, startedAt: this.now(), endedAt: undefined, bytes: 0, capped: false, droppedBytes: 0, expiresAt: undefined, failed: false },
      file: join(this.dir, `${id}.log`),
      chain: Promise.resolve(),
      removed: false,
      epoch: 0,
      pending: 0,
      gapNoted: false,
      full: false,
      batch: undefined,
    };
    this.entries.set(id, entry);
    this.armSweeper();
    this.append(entry, `# CodeMCP ${o.source} log\n# ${title}\n# started ${new Date(entry.info.startedAt).toISOString()}\n`, true);
    return new Handle(this, entry, this.opts.logInput?.() === true);
  }

  /** Stores `text` for `entry`, within the per-log and total limits and the bound on what waits for the disk. */
  append(entry: LogEntry, text: string, force = false): void {
    if (entry.removed) return;
    const n = Buffer.byteLength(text);
    if (!force && (entry.full || entry.info.bytes + n > this.maxLogBytes || this.total + n > this.maxTotal)) {
      entry.info.droppedBytes += n;
      entry.info.capped = true;
      if (!entry.full) {
        entry.full = true;
        this.write(entry, "# log limit reached: the rest of the output was not stored\n");
      }
      return;
    }
    if (!force && entry.pending + n > this.maxPending) {
      entry.info.droppedBytes += n;
      if (!entry.gapNoted) {
        entry.gapNoted = true;
        entry.info.capped = true;
        this.write(entry, "# the storage could not keep up: some output was not stored\n");
      }
      return;
    }
    entry.gapNoted = false;
    this.write(entry, text);
  }

  private write(entry: LogEntry, text: string): void {
    const n = Buffer.byteLength(text);
    entry.info.bytes += n;
    this.total += n;
    entry.pending += n;
    const open = entry.batch;
    if (open !== undefined && open.epoch === entry.epoch) {
      open.texts.push(text);
      open.bytes += n;
      return;
    }
    const batch = { epoch: entry.epoch, texts: [text], bytes: n };
    entry.batch = batch;
    entry.chain = entry.chain.then(async () => {
      try {
        // A write queued before a clear or a removal never reaches the file.
        if (!(await this.guard)) return;
        // The batch closes when it is taken: what arrives later starts the next one.
        if (entry.batch === batch) entry.batch = undefined;
        if (entry.epoch === batch.epoch && !entry.removed) await appendFile(entry.file, batch.texts.join(""), { mode: PRIVATE_FILE });
      } catch {
        entry.info.failed = true;
      } finally {
        if (entry.batch === batch) entry.batch = undefined;
        entry.pending -= batch.bytes;
      }
    });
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
      this.sweepHosts();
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

  /**
   * One page of the stored text of a log, once everything accepted so far is on disk; undefined for an unknown or removed id.
   * `offset` (bytes, from a previous page's `next`) and `epoch` make a read of a whole log a series of bounded pages that stay
   * consistent: a log only grows within an epoch, and a clear starts a new one, which fails the next request with `LogStaleError`.
   */
  async readPage(id: string, q: { offset?: number; epoch?: number; maxBytes?: number } = {}): Promise<LogPage | undefined> {
    const e = this.entries.get(id);
    if (!e || e.removed) return undefined;
    await e.chain;
    if (e.removed) return undefined;
    const epoch = e.epoch;
    if (q.epoch !== undefined && q.epoch !== epoch) throw new LogStaleError();
    const offset = q.offset ?? 0;
    const max = Math.min(PAGE_MAX_BYTES, Math.max(PAGE_MIN_BYTES, q.maxBytes ?? PAGE_BYTES));
    let fh: FileHandle;
    try {
      fh = await open(e.file, "r");
    } catch {
      return undefined;
    }
    try {
      const size = (await fh.stat()).size;
      if (offset > size) throw new LogStaleError();
      const buf = Buffer.alloc(Math.min(max, size - offset));
      const { bytesRead } = buf.length === 0 ? { bytesRead: 0 } : await fh.read(buf, 0, buf.length, offset);
      if (bytesRead > 0 && ((buf[0] ?? 0) & 0xc0) === 0x80) throw new LogOffsetError();
      // A page ends on a whole character; a half character at the very end is a write still in flight and shows up on the next read.
      const end = wholeChars(buf, bytesRead);
      if (e.removed) return undefined;
      if (e.epoch !== epoch) throw new LogStaleError();
      const next = offset + end;
      return { info: { ...e.info }, epoch, offset, next, size, eof: next >= size || (end === 0 && bytesRead < max), text: buf.toString("utf8", 0, end) };
    } finally {
      await fh.close().catch(() => undefined);
    }
  }

  /**
   * The cleaning action: every ended log of one workspace (or of all) is removed; a log whose run is still going is emptied and keeps recording from now on
   * (the run is never touched). Emptying starts a new epoch: output accepted before it, queued or held as a half line, never reappears.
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
        e.epoch++;
        this.total = Math.max(0, this.total - e.info.bytes);
        e.info.capped = false;
        e.info.droppedBytes = 0;
        e.gapNoted = false;
        e.full = false;
        const head = `# CodeMCP ${e.info.source} log, cleared ${new Date(this.now()).toISOString()} while the run continued\n# ${e.info.title}\n`;
        e.info.bytes = Buffer.byteLength(head);
        this.total += e.info.bytes;
        e.chain = e.chain.then(async () => { if (await this.guard) await writeFile(e.file, head, { mode: PRIVATE_FILE }); }).catch(() => { e.info.failed = true; });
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

  /**
   * The host is closing: writes still queued are abandoned (nothing is written into a folder that is going), the directory goes
   * at once and again after the write in flight has finished, which is what a still-open handle on Windows needs.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopSweeper();
    clearInterval(this.beat);
    this.beat = undefined;
    const chains = [...this.entries.values()].map((e) => { e.removed = true; return e.chain; });
    this.entries.clear();
    this.total = 0;
    const dir = this.dir;
    if (dir === undefined || !this.made) return;
    const remove = (): void => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // a still-open handle on Windows: removed again below, else by the sweep of the next host
      }
    };
    remove();
    await Promise.all(chains).catch(() => undefined);
    remove();
  }
}

/** How much of the last output a call that is still running shows. */
export const TAIL_CHARS = 4000;

/** The end of `output`, never cut inside a character. */
export function lastOutput(output: string): string {
  return output.length <= TAIL_CHARS ? output : output.slice(charBoundary(output, output.length - TAIL_CHARS));
}
