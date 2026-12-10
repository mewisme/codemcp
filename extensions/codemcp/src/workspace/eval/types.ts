// The seam between the Eval manager (sessions, authorization, operations, output) and the language backends (CPython, Bun).
// A backend owns exactly one thing: a retained child process per kernel. It never decides who may run what; the manager does.
import type { Termination } from "../proctree.js";

export type EvalRuntime = "python" | "bun";
/** What the caller asked for. `ts` runs on Bun; the hint is kept for stack traces and highlighting. */
export type EvalLanguage = "py" | "js" | "ts";

export const runtimeOf = (l: EvalLanguage): EvalRuntime => (l === "py" ? "python" : "bun");

/** One rich result. `artifact` points at a stored output (see artifacts.ts); inline `data` is bounded by the manager. */
export interface EvalDisplay {
  type: "text" | "json" | "markdown" | "table" | "image" | "artifact";
  data?: unknown;
  /** image: a mime type such as `image/png` and base64 `data`. */
  mime?: string;
  artifactId?: string;
  title?: string;
}

export interface EvalCell {
  /** Unique per run; used to correlate frames. */
  cellId: string;
  language: EvalLanguage;
  code: string;
  title?: string;
  /** Absolute directory the cell starts in (a workspace root of the active window, resolved by the manager). */
  cwd: string;
  timeoutMs: number;
}

/** Why a cell ended. `died` = the kernel process went away mid-cell (globals are lost; the manager never replays the cell). */
export type CellState = "completed" | "failed" | "cancelled" | "timedOut" | "died";

export interface EvalCellResult {
  state: CellState;
  exitCode?: number | null;
  error?: { name: string; message: string; traceback?: string };
  /** The kernel was restarted (or died) during this cell, so earlier globals are gone. */
  stateLost: boolean;
  /** Outcome of killing the process tree when the cell was cancelled, timed out or the kernel died and had to be stopped. */
  termination?: Termination;
  elapsedMs: number;
}

/** What a kernel reports while a cell runs. Order of calls is the order of output. Never throws into the kernel. */
export interface KernelEvents {
  stdout(text: string): void;
  stderr(text: string): void;
  display(d: EvalDisplay): void;
  /** Structured progress (`phase`, `log`, package installation). */
  status(s: { op: string; message?: string; data?: unknown }): void;
  /** A tool call made by the cell through the prelude bridge. Resolves with the authorized result or rejects with a typed error. */
  toolCall?(req: { requestId: string; tool: string; args: Record<string, unknown> }, signal: AbortSignal): Promise<{ content: unknown; structured?: unknown; isError?: boolean }>;
}

export type BackendState = "ready" | "provisioning" | "unavailable" | "unsupported" | "disabled";

export interface BackendStatus {
  runtime: EvalRuntime;
  state: BackendState;
  /** Interpreter or runtime version, when known (`3.12.4`, `1.2.0`). */
  version?: string;
  /** Short, path-free explanation shown to the user and the caller when not ready. */
  reason?: string;
  /** Where the interpreter came from (`configured`, `active-env`, `project`, `system`); never a path. */
  source?: string;
  /** The interpreter lives in a virtual environment. */
  venv?: boolean;
  /** Whether the manager should retry later (provisioning, offline) or the answer is final (unsupported). */
  retryable?: boolean;
}

export interface KernelSpec {
  runtime: EvalRuntime;
  /** Directory the kernel starts in. */
  cwd: string;
  /** Private per-kernel directory (packages, scratch). Created 0700 by the manager; removed on dispose. */
  dir: string;
  /** Environment for the child: already filtered by the manager. */
  env: Record<string, string>;
  /** Random per kernel; frames from the kernel must carry it. */
  nonce: string;
  /** Hard limit of one control frame in bytes. */
  maxFrameBytes: number;
}

export interface KernelHandle {
  readonly runtime: EvalRuntime;
  readonly pid: number | undefined;
  /** Runs one cell and resolves when it ended (never rejects for an error in the user's code: that is a `failed` result). */
  execute(cell: EvalCell, events: KernelEvents, signal: AbortSignal): Promise<EvalCellResult>;
  /** Fresh globals. May restart the process. */
  reset(): Promise<void>;
  /** Stops the kernel and its whole process tree. */
  dispose(): Promise<Termination | undefined>;
  /** Settles once when the process is gone for any reason. */
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
}

export interface EvalBackend {
  readonly runtime: EvalRuntime;
  /** Cheap and bounded: version-checks an interpreter or asks the asset manager; never installs anything on its own. */
  probe(signal: AbortSignal): Promise<BackendStatus>;
  /** Starts a kernel; rejects with a `ProtocolError` carrying the reason when the runtime is not usable. */
  start(spec: KernelSpec, signal: AbortSignal): Promise<KernelHandle>;
}
