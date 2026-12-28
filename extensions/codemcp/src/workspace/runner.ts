import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ProtocolError } from "@codemcp/protocol";
import { TERMINATE_DEADLINE_MS, terminateTree, trackRoot, treeMembers, type Termination, type TreeMember } from "./proctree.js";
import { MaskedWindow } from "./masked-window.js";
import type { LogHandle } from "./exec-log.js";
import { OutputDecoder } from "./output-decode.js";
import { StreamMasker, maskSecrets, redactArguments, safeEnv, secretValues } from "./redact.js";
import { FrameReader, Kind, WorkerProtocolError, encodeFrame, newNonce, parseDone, type WorkerDone } from "./shell-worker.js";

/** Which engine runs the command text: the platform shell (native) or the embedded bash engine in the shell worker. */
export type ShellBackend = "native" | "embedded";

/** How long a cancelled embedded run may wind down its own children before the whole tree is terminated. */
const WORKER_CANCEL_GRACE_MS = 1500;
/** How long the members of an embedded run may take to be listed before its worker is asked to stop anyway. */
const MEMBERS_WAIT_MS = 1500;
/** How long that listing itself may take; it goes on while the worker winds down. */
const MEMBERS_LIST_MS = 4000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms).unref());

export interface RunOptions {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
  /** Called with masked output as it arrives (for the visible terminal). stdout and stderr are masked separately, so lines of the two streams may interleave. */
  onData?: (masked: string, stream: "out" | "err") => void;
  env?: NodeJS.ProcessEnv;
  /** Called once with the child's process id. */
  onSpawn?: (pid: number) => void;
  /** Called once, before the run settles, when a timeout or cancellation tried to end the tree: what is known of it. */
  onTermination?: (t: Termination) => void;
  /** Engine for the command text; native when absent. `embedded` needs `workerBinary`. */
  backend?: ShellBackend;
  /** With `native`: pick the shell by the automatic order (PowerShell 7, Windows PowerShell, cmd.exe on Windows) instead of `ComSpec`. */
  fallback?: boolean;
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
  /** Bytes the command wrote, before masking. */
  totalBytes: number;
  /** Present when a timeout ended the tree: whether it is demonstrably gone. */
  termination?: Termination;
  /** The engine that ran the command. */
  backend: ShellBackend;
}

/** A platform shell: its path, the name shown for it, and the syntax it reads. */
export interface CommandShell {
  exe: string;
  name: string;
  family: "posix" | "cmd" | "powershell";
}

/**
 * The shell commands run through: what Node itself picks for `shell: true` (the command processor named by `ComSpec` on
 * Windows, `/bin/sh` elsewhere), made explicit so the approval preview names the shell that really runs the text.
 */
export function commandShell(): CommandShell {
  const exe = process.platform === "win32" ? (process.env["ComSpec"] ?? process.env["COMSPEC"] ?? "cmd.exe") : "/bin/sh";
  const name = (exe.split(/[\\/]/).pop() ?? exe).toLowerCase().replace(/\.exe$/, "");
  return { exe, name: exe.split(/[\\/]/).pop() ?? exe, family: name === "cmd" ? "cmd" : name === "powershell" || name === "pwsh" ? "powershell" : "posix" };
}

function onPath(names: readonly string[], env: NodeJS.ProcessEnv): string | undefined {
  const dirs = (env["PATH"] ?? env["Path"] ?? "").split(delimiter).filter((d) => d !== "");
  for (const n of names) for (const d of dirs) { const p = join(d, n); if (existsSync(p)) return p; }
  return undefined;
}

/**
 * The shell for `shell: "auto"` when the bundled bash engine is not available: on Windows PowerShell 7 (`pwsh`), then
 * Windows PowerShell 5.1, then the command processor; elsewhere `/bin/sh`.
 */
export function fallbackShell(env: NodeJS.ProcessEnv = process.env): CommandShell {
  if (process.platform !== "win32") return commandShell();
  const root = env["SystemRoot"] ?? env["SYSTEMROOT"] ?? "C:\\Windows";
  const exe = onPath(["pwsh.exe"], env) ?? onPath(["powershell.exe"], env) ?? (existsSync(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")) ? join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : undefined);
  if (exe === undefined) return commandShell();
  return { exe, name: exe.split(/[\\/]/).pop() ?? exe, family: "powershell" };
}

/** After a verified kill the pipes normally close at once; a descendant that kept them open must not hold the run forever. */
const SETTLE_GRACE_MS = 750;

/** cmd.exe reads its command line up to the first line break and reports success, so the lines after it would be skipped silently. */
export function assertOneLineForCmd(command: string, shell: CommandShell): void {
  if (shell.family === "cmd" && /[\r\n]/.test(command.trimEnd())) {
    throw new ProtocolError("InvalidRequest", "cmd.exe runs only the first line of a command; join the lines with && or use shell: embedded");
  }
}

/**
 * The arguments that run `command` in PowerShell: without the person's profile, whose output would mix with the command's, and with the
 * exit code of the program that failed last, which PowerShell itself turns into 1. The addition is a line of its own, after any comment.
 */
export function powershellArgs(command: string): string[] {
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `${command}\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }`];
}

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
    const shell = nativeShell(o.fallback === true, env);
    if (!embedded) assertOneLineForCmd(o.command, shell); // a throw here rejects the run
    const spawnedAt = Date.now();
    const native = { cwd: o.cwd, env: safeEnv(env), stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" };
    const child = embedded
      ? spawn(o.workerBinary as string, ["--shell-worker"], { cwd: o.cwd, env: safeEnv(env), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" })
      : shell.family === "powershell"
        ? spawn(shell.exe, powershellArgs(o.command), native)
        : spawn(o.command, { shell: shell.exe, ...native });
    const root = trackRoot(child, spawnedAt);
    const exited = new Promise<void>((r) => child.once("exit", () => r()));
    const closed = new Promise<void>((r) => child.once("close", () => r()));
    if (child.pid !== undefined) o.onSpawn?.(child.pid);
    const kept = new MaskedWindow();
    /** Bytes the command wrote (before masking). */
    let total = 0;
    let timedOut = false;
    let cancelled = false;
    // Each stream has its own decoder and its own masker. Native pipes interleave, so a character or a secret split across two
    // chunks of one stream must never be completed with bytes of the other, and replacement characters from one stream's
    // damaged text cannot leak into the other. The worker of the embedded shell has decoded the output of programs already.
    const decoder = (): OutputDecoder => (embedded ? new OutputDecoder(() => undefined) : new OutputDecoder());
    const streams = { out: { dec: decoder(), mask: new StreamMasker(secrets) }, err: { dec: decoder(), mask: new StreamMasker(secrets) } };
    // The result keeps the head and the tail of the MASKED text, cut on character boundaries: a secret cut by the omission
    // is already masked, and no character is split.
    const keep = (text: string, stream: "out" | "err"): void => {
      if (text === "") return;
      o.onData?.(text, stream);
      kept.push(text);
    };
    const feed = (b: Buffer, stream: "out" | "err"): void => {
      total += b.length;
      const st = streams[stream];
      keep(st.mask.push(st.dec.push(b)), stream);
    };
    /** The streams ended: the decoders release a half character and the maskers the held-back partial line. */
    const endStreams = (): void => {
      for (const stream of ["out", "err"] as const) {
        const st = streams[stream];
        keep(st.mask.push(st.dec.end()), stream);
        keep(st.mask.flush(), stream);
      }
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
            if (f.kind === Kind.Stdout) feed(f.payload, "out");
            else if (f.kind === Kind.Stderr) feed(f.payload, "err");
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
      child.stdout.on("data", (b: Buffer) => feed(b, "out"));
      child.stderr.on("data", (b: Buffer) => feed(b, "err"));
    }
    let termination: Termination | undefined;
    let killing = false;
    let exit: { code: number | null; sig: string | null } | undefined;
    let settled = false;
    const kill = (): void => {
      if (root === undefined || killing) return;
      killing = true;
      const killedAt = Date.now();
      // An embedded run is asked to stop first so the engine ends its own children; the tree is then terminated and verified either way.
      // Who belongs to it is asked before that: a process left behind by a worker and parents that have ended cannot be traced any more.
      const windDown = async (): Promise<readonly TreeMember[] | undefined> => {
        const seen = treeMembers(root, MEMBERS_LIST_MS).catch(() => undefined);
        await Promise.race([seen, sleep(MEMBERS_WAIT_MS)]);
        send(Kind.Cancel, JSON.stringify({ requestId: "cancel" }));
        await Promise.race([exited, sleep(WORKER_CANCEL_GRACE_MS)]);
        return seen;
      };
      // A termination that itself failed is reported as an unverified end, never as silence: the run must not settle looking clean.
      const failed: Termination = { outcome: "unknown", survivors: 0, method: process.platform === "win32" ? "taskkill" : "process-group" };
      const terminate = async (): Promise<Termination> => {
        if (!embedded) return terminateTree(root);
        const seen = await windDown();
        const t = await terminateTree(root, undefined, seen);
        // Without the members from before the cancel nothing tells what the worker left behind, so its own end proves nothing.
        return seen === undefined && t.outcome === "gone" ? { ...t, outcome: "unknown" } : t;
      };
      void terminate().catch(() => failed).then(async (t) => {
        // Normally the pipes closed with the tree. When something keeps them open the run is settled anyway, with the outcome
        // stated, instead of waiting for a process that was not stopped; and a tree whose output is still held is not gone.
        // Only the pipes can still contradict a tree that was found gone, so they get what is left of the time a termination has.
        const grace = t.outcome === "gone" ? Math.max(SETTLE_GRACE_MS, killedAt + TERMINATE_DEADLINE_MS - Date.now()) : SETTLE_GRACE_MS;
        if (!exit) await Promise.race([closed, sleep(grace)]);
        termination = t.outcome === "gone" && !exit ? { ...t, outcome: "unknown" } : t;
        o.onTermination?.(termination);
        settle(exit?.code ?? null, exit?.sig ?? null);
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
      if (cancelled) {
        endStreams(); // a held-back partial line the command had written still reaches the terminal and the log
        return reject(new ProtocolError("Cancelled", "the command was cancelled"));
      }
      if (embedded && (violation || (done === undefined && !timedOut))) return reject(new ProtocolError("Internal", "the embedded shell ended without a trustworthy result; what the command did is unknown and it was not run again"));
      endStreams();
      const { text, omitted } = kept.result();
      const truncated = omitted > 0;
      const finalCode = embedded ? (done?.exitCode ?? null) : code;
      resolve({ backend: embedded ? "embedded" : "native", exitCode: finalCode, signal: embedded ? null : sig, timedOut: timedOut || (done?.timedOut ?? false), durationMs: Date.now() - started, output: text, truncated, totalBytes: total, ...(termination ? { termination } : {}) });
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

/** The platform shell a native run uses. */
export function nativeShell(fallback: boolean, env: NodeJS.ProcessEnv = process.env): CommandShell {
  return fallback ? fallbackShell(env) : commandShell();
}

/** The most input (command text, cell source) one log keeps. */
export const MAX_LOG_INPUT_BYTES = 64 * 1024;

/** The only line a log keeps of a run's input while input logging is off. */
export const INPUT_NOT_RECORDED = "# input not recorded (logging of input is off)";

/**
 * Writes what a run was asked to do as the first lines of its log. By default (`codemcp.logs.logInput` off) that is a single note:
 * command text and cell source can carry credentials that no pattern knows. When input logging is on the text is masked with
 * the run's secrets and its credential-looking arguments are hidden, then cut with a visible note when very large; never raw.
 */
export function writeLogInput(log: LogHandle, text: string, secrets: string[]): void {
  if (log.inputLogging !== true) {
    log.write("in", `${INPUT_NOT_RECORDED}\n`);
    return;
  }
  let masked = redactArguments(maskSecrets(text, secrets));
  const cut = Buffer.byteLength(masked) > MAX_LOG_INPUT_BYTES;
  if (cut) masked = Buffer.from(masked, "utf8").subarray(0, MAX_LOG_INPUT_BYTES).toString("utf8").replace(/\uFFFD$/, "");
  log.write("in", masked.endsWith("\n") ? masked : masked + "\n");
  if (cut) log.write("in", "# input truncated\n");
}
