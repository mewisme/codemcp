/**
 * Persistent embedded shell sessions: one worker process per (caller, subagent run, workspace activation, root folder,
 * session name) that keeps its bash state (variables, functions, working directory) across `run_command` calls.
 *
 * A session belongs to the caller that created it and to the activation it was created in; a different caller or a later
 * activation never sees it (ids of others are indistinguishable from unknown ones, which simply start a new session).
 * A subagent run acts under its caller's id, so the run is part of the owner: neither can define what the other's next
 * command runs, or read its variables. The sessions of a run that ended go with the idle limit or the activation.
 * Cells of one session run strictly one after the other. A cell that cannot be stopped within the grace period kills the
 * session, and the next call starts a fresh one: state is never silently carried across a worker that was killed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { ProtocolError } from "@codemcp/protocol";
import { terminateTree, trackRoot, type Termination, type TreeRoot } from "./proctree.js";
import { MaskedWindow } from "./masked-window.js";
import { StreamMasker, safeEnv, secretValues } from "./redact.js";
import type { RunResult } from "./runner.js";
import { FrameReader, Kind, WorkerProtocolError, encodeFrame, newNonce, parseDone, type Frame, type WorkerDone } from "./shell-worker.js";

const CANCEL_GRACE_MS = 1500;
const MAX_PER_OWNER = 4;
const DEFAULT_IDLE_MS = 15 * 60_000;

export interface SessionKey {
  caller: string;
  /** The subagent run the call belongs to; undefined for the caller's own calls. */
  agentId: string | undefined;
  generation: number;
  /** URI of the workspace folder the session was opened in: never its index, which another folder may take over. */
  rootUri: string;
  name: string;
}

export interface CellOptions {
  command: string;
  /** Where a new session starts. */
  cwd: string;
  /** The caller named `cwd`, so the cell runs there also when the session already exists; otherwise the session stays where it is. */
  chdir?: boolean;
  timeoutMs: number;
  signal: AbortSignal;
  workerBinary: string;
  env?: NodeJS.ProcessEnv;
  onData?: (masked: string, stream: "out" | "err") => void;
  onSpawn?: (pid: number) => void;
}

interface Cell {
  push(f: Frame): void;
  end(reason: Error | undefined): void;
}

const keyOf = (k: SessionKey): string => JSON.stringify([k.caller, k.agentId, k.generation, k.rootUri, k.name]);
/** The structured owner of a session: its caller, subagent run and activation, never a prefix of the serialised key. */
const ownerOf = (k: SessionKey): string => JSON.stringify([k.caller, k.agentId, k.generation]);
const noop = (): void => undefined;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref());

class Session {
  readonly child: ChildProcess;
  private readonly nonce = newNonce();
  private seq = 0;
  private cell: Cell | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  /** Cells that were accepted but have not started; each is rejected exactly once, by its turn, its signal or the end of the session. */
  private readonly waiting = new Set<{ reject: (e: Error) => void }>();
  private first = true;
  /** A cell that would not stop is being terminated and settles its own cell; the worker's exit must not pre-empt that. */
  private killing = false;
  private readonly root: TreeRoot | undefined;
  private exited: Promise<void>;
  /** Settles when the worker process is verified ended (or known to have exited by itself); set once the session is over. */
  closed: Promise<Termination | undefined> | undefined;
  idle: NodeJS.Timeout | undefined;

  get dead(): boolean {
    return this.closed !== undefined;
  }

  constructor(workerBinary: string, cwd: string, env: NodeJS.ProcessEnv, readonly key: SessionKey, private readonly onIdle: () => void) {
    const spawnedAt = Date.now();
    this.child = spawn(workerBinary, ["--shell-worker"], { cwd, env: safeEnv(env), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    this.root = trackRoot(this.child, spawnedAt);
    this.exited = new Promise((r) => this.child.once("exit", () => r()));
    const reader = new FrameReader(this.nonce);
    this.child.stdout?.on("data", (b: Buffer) => {
      try {
        for (const f of reader.push(b)) this.cell?.push(f);
      } catch (e) {
        if (!(e instanceof WorkerProtocolError)) throw e;
        void this.die(new ProtocolError("Internal", "the embedded shell broke its protocol; the session was closed"), "kill");
      }
    });
    this.child.stderr?.on("data", noop);
    this.child.stdin?.on("error", noop);
    this.child.on("close", () => {
      if (!this.killing) void this.die(new ProtocolError("Internal", "the embedded shell session ended"), "exited");
    });
    this.child.on("error", () => void this.die(new ProtocolError("Internal", "could not start the embedded shell"), "exited"));
    this.send(Kind.Hello, JSON.stringify({ v: 1, requestId: "session", persistent: true }));
  }

  send(kind: number, payload: string): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return;
    stdin.write(encodeFrame(kind as 1, this.seq++, this.nonce, payload));
  }

  private get running(): boolean {
    return this.child.pid !== undefined && this.child.exitCode === null && this.child.signalCode === null;
  }

  /**
   * Ends the session once. The current cell and every queued cell are settled with `e` right away (whatever the reason the
   * session ended, and whoever ended it first); then the worker is ended: `close` asks it to exit by closing its channel and
   * gives it a grace period, `kill` terminates at once, `exited` only verifies. The tree is then terminated and verified. Of a
   * worker that has already exited only Windows can still tell what it left running; elsewhere its pid may be a stranger's.
   */
  die(e: Error, how: "close" | "kill" | "exited", cellSettles = true): Promise<Termination | undefined> {
    if (this.closed) return this.closed;
    clearTimeout(this.idle);
    this.idle = undefined;
    if (cellSettles) {
      const c = this.cell;
      this.cell = undefined;
      c?.end(e);
    }
    for (const w of [...this.waiting]) w.reject(e);
    this.waiting.clear();
    const root = this.root;
    this.closed = (async () => {
      if (how === "close") {
        this.child.stdin?.end();
        await Promise.race([this.exited, sleep(CANCEL_GRACE_MS)]);
      }
      const t = root !== undefined && (this.running || process.platform === "win32") ? await terminateTree(root) : undefined;
      this.child.stdout?.removeAllListeners("data");
      this.child.stdout?.destroy();
      this.child.stderr?.destroy();
      this.child.stdin?.destroy();
      return t;
    })();
    return this.closed;
  }

  /** Ends the session after a while without a cell. Whatever leaves it without one calls this. */
  private armIdle(): void {
    clearTimeout(this.idle);
    if (!this.dead && this.cell === undefined) this.idle = setTimeout(this.onIdle, DEFAULT_IDLE_MS).unref();
  }

  /** Runs one cell after the previous one finished; rejected as soon as the session ends or its signal aborts while it waits. */
  run(o: CellOptions, env: NodeJS.ProcessEnv): Promise<RunResult> {
    return new Promise<RunResult>((resolve, reject) => {
      if (this.dead) return reject(new ProtocolError("Internal", "the embedded shell session ended"));
      if (o.signal.aborted) return reject(new ProtocolError("Cancelled", "cancelled before start"));
      clearTimeout(this.idle);
      const entry = {
        reject: (e: Error): void => {
          this.waiting.delete(entry);
          o.signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      };
      const onAbort = (): void => {
        entry.reject(new ProtocolError("Cancelled", "cancelled before start"));
        this.armIdle();
      };
      o.signal.addEventListener("abort", onAbort, { once: true });
      this.waiting.add(entry);
      const mine = this.tail.then(() => {
        if (!this.waiting.delete(entry)) return; // already settled while it waited
        o.signal.removeEventListener("abort", onAbort);
        return this.runNow(o, env).then(resolve, reject);
      });
      this.tail = mine.catch(noop);
    });
  }

  private runNow(o: CellOptions, env: NodeJS.ProcessEnv): Promise<RunResult> {
    const started = Date.now();
    const secrets = secretValues(env);
    return new Promise<RunResult>((resolve, reject) => {
      if (this.dead) return reject(new ProtocolError("Internal", "the embedded shell session ended"));
      if (o.signal.aborted) return reject(new ProtocolError("Cancelled", "cancelled before start"));
      clearTimeout(this.idle);
      const kept = new MaskedWindow();
      /** Bytes the command wrote (before masking). */
      let total = 0;
      // Per stream, as in the runner: a secret or a character split across chunks of one stream is never completed with the other's bytes.
      const lanes = { out: { masker: new StreamMasker(secrets), dec: new TextDecoder("utf-8", { fatal: false }) }, err: { masker: new StreamMasker(secrets), dec: new TextDecoder("utf-8", { fatal: false }) } };
      let done: WorkerDone | undefined;
      let timedOut = false;
      let cancelled = false;
      let settled = false;
      let termination: Termination | undefined;
      let grace: NodeJS.Timeout | undefined;
      // The result keeps the head and the tail of the MASKED text: a secret cut by the omission is already masked.
      const keep = (text: string, stream: "out" | "err"): void => {
        if (text === "") return;
        o.onData?.(text, stream);
        kept.push(text);
      };
      const feed = (b: Buffer, stream: "out" | "err"): void => {
        total += b.length;
        const lane = lanes[stream];
        keep(lane.masker.push(lane.dec.decode(b, { stream: true })), stream);
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        clearTimeout(grace);
        o.signal.removeEventListener("abort", onAbort);
        if (this.cell === cell) this.cell = undefined;
        this.armIdle();
      };
      const finish = (e: Error | undefined): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (e) return reject(e);
        const drain = (): void => {
          for (const stream of ["out", "err"] as const) {
            const lane = lanes[stream];
            keep(lane.masker.push(lane.dec.decode()) + lane.masker.flush(), stream);
          }
        };
        if (cancelled) {
          drain();
          return reject(new ProtocolError("Cancelled", "the command was cancelled"));
        }
        drain();
        const { text, omitted } = kept.result();
        resolve({ backend: "embedded", exitCode: done?.exitCode ?? null, signal: null, timedOut: timedOut || (done?.timedOut ?? false), durationMs: Date.now() - started, output: text, truncated: omitted > 0, totalBytes: total, ...(termination ? { termination } : {}) });
      };
      // A cell that does not stop after a cancel frame takes the whole session down; this cell reports how that ended.
      const stop = (): void => {
        if (settled || grace !== undefined) return;
        this.send(Kind.Cancel, JSON.stringify({ requestId: "cancel" }));
        grace = setTimeout(() => {
          if (settled) return;
          this.killing = true;
          void this.die(new ProtocolError("Internal", "the cell did not stop; the session was closed"), "kill", false).then((t) => {
            termination = t;
            this.cell = undefined;
            finish(undefined);
          });
        }, CANCEL_GRACE_MS).unref();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, o.timeoutMs);
      const onAbort = (): void => {
        cancelled = true;
        stop();
      };
      o.signal.addEventListener("abort", onAbort, { once: true });
      const cell: Cell = {
        push: (f) => {
          if (f.kind === Kind.Stdout) feed(f.payload, "out");
          else if (f.kind === Kind.Stderr) feed(f.payload, "err");
          else if (f.kind === Kind.Done) {
            try {
              done = parseDone(f.payload);
            } catch {
              void this.die(new ProtocolError("Internal", "the embedded shell sent a bad result"), "kill");
              return;
            }
            finish(undefined);
          } else if (f.kind === Kind.Error) finish(new ProtocolError("Internal", "the embedded shell could not run the cell; nothing was retried"));
        },
        end: (e) => finish(e),
      };
      this.cell = cell;
      if (this.child.pid !== undefined) o.onSpawn?.(this.child.pid);
      const requestId = `c${Date.now().toString(36)}`;
      // The first cell starts in the requested directory; later cells continue where the session is unless their caller names one.
      // No environment travels with a cell: the worker was started with it, and sending it again would undo what earlier cells exported.
      this.send(Kind.Execute, JSON.stringify({ requestId, command: o.command, ...(this.first || o.chdir === true ? { cwd: o.cwd } : {}), timeoutMs: Math.min(3_600_000, Math.max(1000, Math.ceil(o.timeoutMs) + 5000)) }));
      this.first = false;
    });
  }
}

export class ShellSessionStore {
  private readonly sessions = new Map<string, Session>();
  /** Per key: the end of the structural operation (create, reset, close, evict) queued last. Operations of one key never overlap. */
  private readonly locks = new Map<string, Promise<unknown>>();

  private locked<T>(k: string, fn: () => Promise<T>): Promise<T> {
    const result = (this.locks.get(k) ?? Promise.resolve()).then(fn);
    const settled = result.then(noop, noop);
    this.locks.set(k, settled);
    void settled.then(() => {
      if (this.locks.get(k) === settled) this.locks.delete(k);
    });
    return result;
  }

  /**
   * Runs a cell in the session `key`, starting the session when it does not exist. A reset ends the old session (its running
   * and queued cells fail, its worker is verified gone) before the replacement is spawned, so two workers of one key never
   * overlap; calls of the same key are admitted in the order they were made.
   */
  run(key: SessionKey, o: CellOptions, opts: { reset?: boolean } = {}): Promise<RunResult> {
    const k = keyOf(key);
    const env = o.env ?? process.env;
    const admitted = this.locked(k, async () => {
      const existing = this.sessions.get(k);
      if (existing && (opts.reset || existing.dead)) {
        if (!existing.dead) void existing.die(new ProtocolError("Internal", "the session was reset"), "close");
        await existing.closed;
        if (this.sessions.get(k) === existing) this.sessions.delete(k);
      }
      let s = this.sessions.get(k);
      if (!s) {
        // Cancelled while an old session ended: a worker started now would run nothing.
        if (o.signal.aborted) throw new ProtocolError("Cancelled", "cancelled before start");
        const owner = ownerOf(key);
        let n = 0;
        for (const other of this.sessions.values()) if (ownerOf(other.key) === owner && !other.dead) n++;
        if (n >= MAX_PER_OWNER) throw new ProtocolError("RateLimited", `at most ${MAX_PER_OWNER} shell sessions per caller; reset one with resetSession`);
        const created: Session = new Session(o.workerBinary, o.cwd, env, key, () => void this.evict(k, created));
        this.sessions.set(k, created);
        s = created;
      }
      // Queued here, so cells start in call order; the key is released while the cell runs.
      return { cell: s.run(o, env) };
    });
    return admitted.then((a) => a.cell);
  }

  /** Ends one session (idle eviction), serialised with every other operation on its key. */
  private evict(k: string, s: Session): Promise<void> {
    return this.locked(k, async () => {
      await s.die(new ProtocolError("Internal", "the embedded shell session ended"), "close");
      if (this.sessions.get(k) === s) this.sessions.delete(k);
    });
  }

  /** Ends the sessions of one owner (its access or its subagent run ended), with what they still run. */
  async closeWhere(which: (k: SessionKey) => boolean): Promise<void> {
    await Promise.all([...this.sessions].filter(([, s]) => which(s.key)).map(([k, s]) => this.evict(k, s)));
  }

  /** The live sessions. */
  get size(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (!s.dead) n++;
    return n;
  }

  /** Ends every session (activation change or host disposal) and waits until their workers are verified gone. */
  async closeAll(): Promise<void> {
    const keys = new Set([...this.sessions.keys(), ...this.locks.keys()]);
    await Promise.all(
      [...keys].map((k) =>
        this.locked(k, async () => {
          const s = this.sessions.get(k);
          if (!s) return;
          await s.die(new ProtocolError("Internal", "the embedded shell session ended"), "close");
          if (this.sessions.get(k) === s) this.sessions.delete(k);
        }),
      ),
    );
  }
}
