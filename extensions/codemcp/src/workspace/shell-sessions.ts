/**
 * Persistent embedded shell sessions: one worker process per (caller, workspace activation, root, session name) that
 * keeps its bash state (variables, functions, working directory) across `run_command` calls.
 *
 * A session belongs to the caller that created it and to the activation it was created in; a different caller or a later
 * activation never sees it (ids of others are indistinguishable from unknown ones, which simply start a new session).
 * Cells of one session run strictly one after the other. A cell that cannot be stopped within the grace period kills the
 * session, and the next call starts a fresh one: state is never silently carried across a worker that was killed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { ProtocolError } from "@codemcp/protocol";
import { terminateTree, type Termination } from "./proctree.js";
import { StreamMasker, maskSecrets, safeEnv, secretValues } from "./redact.js";
import type { RunResult } from "./runner.js";
import { FrameReader, Kind, WorkerProtocolError, encodeFrame, newNonce, parseDone, type Frame, type WorkerDone } from "./shell-worker.js";

const HEAD = 224 * 1024;
const TAIL = 32 * 1024;
const CANCEL_GRACE_MS = 1500;
const MAX_PER_OWNER = 4;
const DEFAULT_IDLE_MS = 15 * 60_000;

export interface SessionKey {
  caller: string;
  generation: number;
  root: number;
  name: string;
}

export interface CellOptions {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
  workerBinary: string;
  env?: NodeJS.ProcessEnv;
  onData?: (masked: string) => void;
  onSpawn?: (pid: number) => void;
}

interface Cell {
  push(f: Frame): void;
  end(reason: Error | undefined): void;
}

const keyOf = (k: SessionKey): string => JSON.stringify([k.caller, k.generation, k.root, k.name]);
const ownerOf = (k: SessionKey): string => JSON.stringify([k.caller, k.generation]);

class Session {
  readonly child: ChildProcess;
  private readonly nonce = newNonce();
  private seq = 0;
  private cell: Cell | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private first = true;
  dead = false;
  idle: NodeJS.Timeout | undefined;

  constructor(workerBinary: string, cwd: string, env: NodeJS.ProcessEnv, readonly onGone: () => void) {
    this.child = spawn(workerBinary, ["--shell-worker"], { cwd, env: safeEnv(env), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    const reader = new FrameReader(this.nonce);
    this.child.stdout?.on("data", (b: Buffer) => {
      try {
        for (const f of reader.push(b)) this.cell?.push(f);
      } catch (e) {
        if (!(e instanceof WorkerProtocolError)) throw e;
        this.fail(new ProtocolError("Internal", "the embedded shell broke its protocol; the session was closed"));
      }
    });
    this.child.stderr?.on("data", () => undefined);
    this.child.stdin?.on("error", () => undefined);
    this.child.on("close", () => this.fail(new ProtocolError("Internal", "the embedded shell session ended")));
    this.child.on("error", () => this.fail(new ProtocolError("Internal", "could not start the embedded shell")));
    this.send(Kind.Hello, JSON.stringify({ v: 1, requestId: "session", persistent: true }));
  }

  send(kind: number, payload: string): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return;
    stdin.write(encodeFrame(kind as 1, this.seq++, this.nonce, payload));
  }

  private fail(e: Error): void {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.idle);
    this.onGone();
    const c = this.cell;
    this.cell = undefined;
    c?.end(e);
    if (this.child.pid !== undefined && this.child.exitCode === null) void terminateTree(this.child.pid);
  }

  /** Runs one cell after the previous one finished. */
  run(o: CellOptions, env: NodeJS.ProcessEnv): Promise<RunResult> {
    const result = this.tail.then(() => this.runNow(o, env));
    this.tail = result.catch(() => undefined);
    return result;
  }

  private runNow(o: CellOptions, env: NodeJS.ProcessEnv): Promise<RunResult> {
    const started = Date.now();
    const secrets = secretValues(env);
    return new Promise<RunResult>((resolve, reject) => {
      if (this.dead) return reject(new ProtocolError("Internal", "the embedded shell session ended"));
      if (o.signal.aborted) return reject(new ProtocolError("Cancelled", "cancelled before start"));
      clearTimeout(this.idle);
      const head: Buffer[] = [];
      let headBytes = 0;
      let tailBuf: Buffer = Buffer.alloc(0);
      let total = 0;
      const masker = new StreamMasker(secrets);
      const dec = new TextDecoder("utf-8", { fatal: false });
      let done: WorkerDone | undefined;
      let timedOut = false;
      let cancelled = false;
      let settled = false;
      let termination: Termination | undefined;
      const feed = (b: Buffer): void => {
        total += b.length;
        if (headBytes < HEAD) {
          const take = b.subarray(0, HEAD - headBytes);
          head.push(take);
          headBytes += take.length;
          if (take.length < b.length) tailBuf = Buffer.concat([tailBuf, b.subarray(take.length)]).subarray(-TAIL);
        } else tailBuf = Buffer.concat([tailBuf, b]).subarray(-TAIL);
        if (o.onData) {
          const out = masker.push(dec.decode(b, { stream: true }));
          if (out !== "") o.onData(out);
        }
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        o.signal.removeEventListener("abort", onAbort);
        this.cell = undefined;
        if (!this.dead) this.idle = setTimeout(() => void this.close(), DEFAULT_IDLE_MS).unref();
      };
      const finish = (e: Error | undefined): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (e) return reject(e);
        if (cancelled) return reject(new ProtocolError("Cancelled", "the command was cancelled"));
        if (o.onData) {
          const rest = masker.flush();
          if (rest !== "") o.onData(rest);
        }
        const omitted = Math.max(0, total - headBytes - tailBuf.length);
        const text = Buffer.concat(head).toString("utf8") + (omitted > 0 ? `\n…[${omitted} bytes omitted]…\n` : "") + tailBuf.toString("utf8");
        resolve({ backend: "embedded", exitCode: done?.exitCode ?? null, signal: null, timedOut: timedOut || (done?.timedOut ?? false), durationMs: Date.now() - started, output: maskSecrets(text, secrets), truncated: omitted > 0, totalBytes: total, ...(termination ? { termination } : {}) });
      };
      // A cell that does not stop after a cancel frame takes the whole session down.
      const stop = (): void => {
        this.send(Kind.Cancel, JSON.stringify({ requestId: "cancel" }));
        setTimeout(() => {
          if (settled) return;
          const pid = this.child.pid;
          void (pid === undefined ? Promise.resolve(undefined) : terminateTree(pid)).then((t) => {
            termination = t;
            this.fail(new ProtocolError("Internal", "the cell did not stop; the session was closed"));
            if (!settled) finish(undefined);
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
      this.cell = {
        push: (f) => {
          if (f.kind === Kind.Stdout || f.kind === Kind.Stderr) feed(f.payload);
          else if (f.kind === Kind.Done) {
            try {
              done = parseDone(f.payload);
            } catch {
              return this.fail(new ProtocolError("Internal", "the embedded shell sent a bad result"));
            }
            finish(undefined);
          } else if (f.kind === Kind.Error) finish(new ProtocolError("Internal", "the embedded shell could not run the cell; nothing was retried"));
        },
        end: (e) => finish(e),
      };
      if (this.child.pid !== undefined) o.onSpawn?.(this.child.pid);
      const requestId = `c${Date.now().toString(36)}`;
      // The first cell starts in the requested directory; later cells continue where the session is.
      this.send(Kind.Execute, JSON.stringify({ requestId, command: o.command, ...(this.first ? { cwd: o.cwd } : {}), env: safeEnv(env), timeoutMs: Math.min(3_600_000, Math.max(1000, Math.ceil(o.timeoutMs) + 5000)) }));
      this.first = false;
    });
  }

  /** Ends the session: the channel is closed (the worker stops its run and exits), then the tree is terminated and verified. */
  close(): Promise<Termination | undefined> {
    if (this.dead) return Promise.resolve(undefined);
    const pid = this.child.pid;
    this.child.stdin?.end();
    this.dead = true;
    clearTimeout(this.idle);
    this.onGone();
    return new Promise((resolve) =>
      setTimeout(() => void (pid === undefined ? Promise.resolve(undefined) : terminateTree(pid)).then(resolve), CANCEL_GRACE_MS).unref(),
    );
  }
}

export class ShellSessionStore {
  private readonly sessions = new Map<string, Session>();

  /** Runs a cell in the session `key`, starting the session when it does not exist. */
  run(key: SessionKey, o: CellOptions, opts: { reset?: boolean } = {}): Promise<RunResult> {
    const k = keyOf(key);
    const env = o.env ?? process.env;
    const existing = this.sessions.get(k);
    if (existing && opts.reset) {
      void existing.close();
      this.sessions.delete(k);
    }
    let s = opts.reset ? undefined : existing;
    if (!s || s.dead) {
      const owner = ownerOf(key);
      let n = 0;
      for (const [other] of this.sessions) if (other.startsWith(owner.slice(0, -1))) n++;
      if (n >= MAX_PER_OWNER) return Promise.reject(new ProtocolError("RateLimited", `at most ${MAX_PER_OWNER} shell sessions per caller; reset one with resetSession`));
      const created: Session = new Session(o.workerBinary, o.cwd, env, () => {
        if (this.sessions.get(k) === created) this.sessions.delete(k);
      });
      this.sessions.set(k, created);
      s = created;
    }
    return s.run(o, env);
  }

  get size(): number {
    return this.sessions.size;
  }

  /** Ends every session (activation change or host disposal). */
  async closeAll(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(all.map((s) => s.close()));
  }
}
