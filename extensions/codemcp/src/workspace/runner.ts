import { spawn, execFile } from "node:child_process";
import { ProtocolError } from "@codemcp/protocol";
import { StreamMasker, maskSecrets, safeEnv, secretValues } from "./redact.js";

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
}

const HEAD = 224 * 1024;
const TAIL = 32 * 1024;

/** Kills the process and everything it started. */
function killTree(pid: number): void {
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => undefined);
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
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
    const child = spawn(o.command, { shell: true, cwd: o.cwd, env: safeEnv(env), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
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
    child.stdout.on("data", feed);
    child.stderr.on("data", feed);
    const kill = (): void => {
      if (child.pid !== undefined) killTree(child.pid);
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
    child.on("close", (code, sig) => {
      clearTimeout(timer);
      o.signal.removeEventListener("abort", onAbort);
      if (cancelled) return reject(new ProtocolError("Cancelled", "the command was cancelled and its process tree was killed"));
      if (o.onData) { const rest = masker.flush(); if (rest !== "") o.onData(rest); }
      const truncated = total > HEAD + TAIL || total > headBytes + tail.length;
      const omitted = Math.max(0, total - headBytes - tail.length);
      const text = Buffer.concat(head).toString("utf8") + (omitted > 0 ? `\n…[${omitted} bytes omitted]…\n` : "") + tail.toString("utf8");
      resolve({ exitCode: code, signal: sig, timedOut, durationMs: Date.now() - started, output: maskSecrets(text, secrets), truncated, totalBytes: total });
    });
  });
}
