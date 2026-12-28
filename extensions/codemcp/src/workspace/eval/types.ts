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
  /** A short sentence for a model-readable result (shape of a table, size of an image); the structured view carries the data. */
  summary?: string;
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

/** What a tool call through the capability bridge returns to the cell: the same shape in both languages. */
export interface BridgeResult {
  /** The tool's content blocks as the gateway returned them (text and images), bounded. */
  content: unknown[];
  /** The tool's structured result, when it had one and it fits. */
  structured?: Record<string, unknown>;
  /** All text blocks joined. */
  text: string;
  images: { mime: string; data: string }[];
  /** The result was larger than a cell receives; the complete result is stored under this artifact (owner-scoped). */
  artifactId?: string;
  truncated?: boolean;
}

/** The tool ran and reported an error itself (an MCP server's or a workflow's `isError` result): for the cell it is a failed call like any other. */
export class ToolFailedError extends Error {
  readonly code = "ToolFailed";
}

/** One tool a cell may call. */
export interface BridgeToolInfo {
  name: string;
  title?: string;
  description: string;
  category: string;
  inputSchema?: Record<string, unknown>;
  /** Defined by code in this kernel (never a CodeMCP tool). */
  kernel?: boolean;
}

/** A tool that code in a kernel defines for that kernel (Python `@tool`, Bun `tool(fn, {...})`). */
export interface KernelToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments, in the bounded dialect of eval/schema.ts. */
  parameters: Record<string, unknown>;
  ttlMs?: number;
}

/** What the host tells a kernel about the capability bridge when it starts. */
export interface BridgeLimits {
  enabled: boolean;
  maxCallsPerCell: number;
  maxArgsBytes: number;
  /** Deepest nesting of a request's arguments (below the control channel's own limit, so a cell gets an error, never a violation). */
  maxArgsDepth: number;
  maxResultBytes: number;
  /** How deep the caller of this kernel is in a subagent tree (0: an ordinary caller); a subagent's own code cannot start subagents. */
  agentDepth?: number;
}

/** What a kernel reports while a cell runs. Order of calls is the order of output. Never throws into the kernel. */
export interface KernelEvents {
  stdout(text: string): void;
  stderr(text: string): void;
  display(d: EvalDisplay): void;
  /** Structured progress (`phase`, `log`, package installation). */
  status(s: { op: string; message?: string; data?: unknown }): void;
  /** A tool call made by the cell through the prelude bridge. Resolves with the authorized result or rejects with a typed error. */
  toolCall?(req: { requestId: string; tool: string; args: Record<string, unknown> }, signal: AbortSignal): Promise<BridgeResult>;
  /** The tools this cell's principal may call, plus the ones defined in this kernel. */
  toolList?(signal: AbortSignal): Promise<BridgeToolInfo[]>;
  /** The kernel defines a tool for itself; the host checks it and records owner, version and expiry. */
  toolRegister?(spec: KernelToolSpec, signal: AbortSignal): Promise<{ version: number; expiresAt: number }>;
  toolUnregister?(name: string, signal: AbortSignal): Promise<void>;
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
  /** Not ready, but starting a kernel installs the runtime (or waits for the running install), so a start is worth trying. */
  installable?: boolean;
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
  /** The capability bridge of this kernel; absent: the kernel's `tool` helpers answer with a typed `UnsupportedCapability`. */
  bridge?: BridgeLimits;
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
  /** Drops what the backend remembers about the runtime, so the next probe looks again. */
  forget?(): void;
}
