import { spawn } from "node:child_process";
import { ProtocolError } from "@codemcp/protocol";
import { terminateTree, type Termination } from "./proctree.js";
import { StreamMasker, maskSecrets, safeEnv, secretValues } from "./redact.js";
import { FrameReader, Kind, WorkerProtocolError, encodeFrame, newNonce, parseDone, type WorkerDone } from "./shell-worker.js";

/** Which engine runs the command text: the platform shell (native) or the embedded bash engine in the shell worker. */
export type ShellBackend = "native" | "embedded";

/** How long a cancelled embedded run may wind down its own children before the whole tree is terminated. */
const WORKER_CANCEL_GRACE_MS = 1500;

export interface RunOptions {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
  /** Called with masked output as it arrives (for the visible terminal). */
  onData?: (masked: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Called once with the child's process id. */
  onSpawn?: (pid: number) => void;
  /** Called once, before the run settles, when a timeout or cancellation tried to end the tree: what is known of it. */
  onTermination?: (t: Termination) => void;
  /** Engine for the command text; native when absent. `embedded` needs `workerBinary`. */
  backend?: ShellBackend;
  /** Absolute path of the gateway binary that serves `--shell-worker`. */
  workerBinary?: string;
}

export interface RunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  /** Masked output, bounded (head and tail kept). */
  output: string;
  truncated: boolean;
  totalBytes: number;
  /** Present when a timeout ended the tree: whether it is demonstrably gone. */
  termination?: Termination;
  /** The engine that ran the command. */
  backend: ShellBackend;
}

/**
 * The shell commands run through: what Node itself picks for `shell: true` (the command processor named by `ComSpec` on
 * Windows, `/bin/sh` elsewhere), made explicit so the approval preview names the shell that really runs the text.
 */
export function commandShell(): { exe: string; name: string; family: "posix" | "cmd" | "powershell" } {
  const exe = process.platform === "win32" ? (process.env["ComSpec"] ?? process.env["COMSPEC"] ?? "cmd.exe") : "/bin/sh";
  const name = (exe.split(/[\\/]/).pop() ?? exe).toLowerCase().replace(/\.exe$/, "");
  return { exe, name: exe.split(/[\\/]/).pop() ?? exe, family: name === "cmd" ? "cmd" : name === "powershell" || name === "pwsh" ? "powershell" : "posix" };
}

const HEAD = 224 * 1024;
const TAIL = 32 * 1024;

/** After a verified kill the pipes normally close at once; a descendant that kept them open must not hold the run forever. */
const SETTLE_GRACE_MS = 750;

/**
 * Runs `command` through the platform shell with an allow-listed environment. The exit status is the child's real
 * status (never inferred from terminal state). Timeout and cancellation kill the whole tree and are reported as such.
 */
export function runCommand(o: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const env = o.env ?? process.env;
  const secrets = secretValues(env);
  return new Promise<RunResult>((resolve, reject) => {
    if (o.signal.aborted) return reject(new ProtocolError("Cancelled", "cancelled before start"));
    const embedded = o.backend === "embedded";
    if (embedded && !o.workerBinary) return reject(new ProtocolError("UnsupportedCapability", "the embedded shell is not available in this host"));
    const child = embedded
      ? spawn(o.workerBinary as string, ["--shell-worker"], { cwd: o.cwd, env: safeEnv(env), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" })
      : spawn(o.command, { shell: commandShell().exe, cwd: o.cwd, env: safeEnv(env), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    if (child.pid !== undefined) o.onSpawn?.(child.pid);
    const head: Buffer[] = [];
    let headBytes = 0;
    let tail = Buffer.alloc(0);
    let total = 0;
    let timedOut = false;
    let cancelled = false;
    // Live output is masked by a stream masker that holds back partial lines, so a secret split across chunks is masked too.
    const masker = new StreamMasker(secrets);
    // Decode per chunk with a streaming decoder so multi-byte characters split across chunks survive.
    const dec = new TextDecoder("utf-8", { fatal: false });
    const feed = (b: Buffer): void => {
      total += b.length;
      if (headBytes < HEAD) {
        const take = b.subarray(0, HEAD - headBytes);
        head.push(take);
        headBytes += take.length;
        if (take.length < b.length) tail = Buffer.concat([tail, b.subarray(take.length)]).subarray(-TAIL);
      } else {
        tail = Buffer.concat([tail, b]).subarray(-TAIL);
      }
      if (o.onData) { const out = masker.push(dec.decode(b, { stream: true })); if (out !== "") o.onData(out); }
    };
    // Embedded: the worker's stdout is the framed channel (script output arrives as data frames) and its own stderr is
    // diagnostics, not script output. Native: both pipes are the command's output.
    const nonce = newNonce();
    let seq = 0;
    let done: WorkerDone | undefined;
    let violation = false;
    const send = (kind: number, payload: string): void => {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable) return;
      stdin.on("error", () => undefined);
      stdin.write(encodeFrame(kind as 1, seq++, nonce, payload));
    };
    if (embedded) {
      const reader = new FrameReader(nonce);
      child.stdout.on("data", (b: Buffer) => {
        if (violation) return;
        try {
          for (const f of reader.push(b)) {
            if (f.kind === Kind.Stdout || f.kind === Kind.Stderr) feed(f.payload);
            else if (f.kind === Kind.Done) done = parseDone(f.payload);
            else if (f.kind === Kind.Error) violation = true;
          }
        } catch (e) {
          if (!(e instanceof WorkerProtocolError) && !(e instanceof SyntaxError)) throw e;
          violation = true;
        }
        if (violation) kill();
      });
      child.stderr.on("data", () => undefined);
      const requestId = `r${Date.now().toString(36)}`;
      send(Kind.Hello, JSON.stringify({ v: 1, requestId }));
      // The worker's own deadline is a backstop behind the host's timer, which also cancels and verifies the tree.
      send(Kind.Execute, JSON.stringify({ requestId, command: o.command, cwd: o.cwd, env: safeEnv(env), timeoutMs: Math.min(3_600_000, Math.max(1000, Math.ceil(o.timeoutMs) + 5000)) }));
    } else {
      child.stdout.on("data", feed);
      child.stderr.on("data", feed);
    }
    let termination: Termination | undefined;
    let killing = false;
    let exit: { code: number | null; sig: string | null } | undefined;
    let settled = false;
    const kill = (): void => {
      if (child.pid === undefined || killing) return;
      killing = true;
      const pid = child.pid;
      // An embedded run is asked to stop first so the engine ends its own children; the tree is then terminated and verified either way.
      const begin = embedded ? new Promise<void>((r) => { send(Kind.Cancel, JSON.stringify({ requestId: "cancel" })); setTimeout(r, WORKER_CANCEL_GRACE_MS).unref(); }) : Promise.resolve();
      void begin.then(() => terminateTree(pid)).then((t) => {
        termination = t;
        o.onTermination?.(t);
        maybeSettle();
        // Normally the pipes closed with the tree. When a survivor keeps them open the run is settled anyway, with the
        // outcome stated, instead of waiting for a process that was not stopped.
        setTimeout(() => settle(exit?.code ?? null, exit?.sig ?? null), SETTLE_GRACE_MS).unref();
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, o.timeoutMs);
    const onAbort = (): void => {
      cancelled = true;
      kill();
    };
    o.signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", () => {
      clearTimeout(timer);
      o.signal.removeEventListener("abort", onAbort);
      reject(new ProtocolError("Internal", "could not start the command"));
    });
    const settle = (code: number | null, sig: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal.removeEventListener("abort", onAbort);
      if (cancelled) return reject(new ProtocolError("Cancelled", "the command was cancelled"));
      if (embedded && (violation || (done === undefined && !timedOut))) return reject(new ProtocolError("Internal", "the embedded shell ended without a trustworthy result; what the command did is unknown and it was not run again"));
      if (o.onData) { const rest = masker.flush(); if (rest !== "") o.onData(rest); }
      const truncated = total > HEAD + TAIL || total > headBytes + tail.length;
      const omitted = Math.max(0, total - headBytes - tail.length);
      const text = Buffer.concat(head).toString("utf8") + (omitted > 0 ? `\n…[${omitted} bytes omitted]…\n` : "") + tail.toString("utf8");
      const finalCode = embedded ? (done?.exitCode ?? null) : code;
      resolve({ backend: embedded ? "embedded" : "native", exitCode: finalCode, signal: embedded ? null : sig, timedOut: timedOut || (done?.timedOut ?? false), durationMs: Date.now() - started, output: maskSecrets(text, secrets), truncated, totalBytes: total, ...(termination ? { termination } : {}) });
    };
    // The run is over when the child has closed and, if a kill was started, its outcome is known.
    const maybeSettle = (): void => {
      if (exit && (!killing || termination !== undefined)) settle(exit.code, exit.sig);
    };
    child.on("close", (code, sig) => {
      exit = { code, sig };
      maybeSettle();
    });
  });
}
