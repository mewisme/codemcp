// Who owns a kernel and how a caller names one. Identity comes from the authenticated execution envelope, never from arguments:
// a `sessionId` is only an alias inside the owner's own namespace.
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import { runtimeOf, type EvalLanguage, type EvalRuntime } from "./types.js";

export const DEFAULT_SESSION = "default";
export const SESSION_ID = /^[A-Za-z0-9._:-]{1,64}$/;
export const MAX_CODE_CHARS = 65_536;
export const MAX_TITLE_CHARS = 120;
export const MAX_TIMEOUT_MS = 600_000;
export const DEFAULT_TIMEOUT_MS = 120_000;
/** The bytes of a cell the approval can show completely (mirrors `MAX_PREVIEW_BYTES` of the gateway). */
export const MAX_PREVIEW_BYTES = 256 * 1024;

/** Everything that decides whose a kernel is. */
export interface Owner {
  workspaceIdentity: string;
  generation: number;
  principal: string;
  /** Subagent run and attempt on whose behalf the call runs (both or neither). */
  agentId: string | undefined;
  attempt: number | undefined;
}

export const ownerOf = (env: ExecutionEnvelope): Owner => ({ workspaceIdentity: env.workspaceIdentity, generation: env.activationGeneration, principal: env.callerId, agentId: env.agentId, attempt: env.attemptGeneration });

/** The owner without the attempt: attempts of one subagent replace each other. */
export const lineageKey = (o: Owner): string => [o.workspaceIdentity, o.generation, o.principal, o.agentId ?? ""].join("\u0000");
export const ownerKey = (o: Owner): string => `${lineageKey(o)}\u0000${o.attempt ?? ""}`;

export interface SessionRef {
  runtime: EvalRuntime;
  sessionId: string;
  /** URI of the workspace folder the kernel was started in: never its index, which another folder may take over. */
  rootUri: string;
}

export const sessionKey = (o: Owner, s: SessionRef): string => `${ownerKey(o)}\u0000${s.rootUri}\u0000${s.runtime}\u0000${s.sessionId}`;

export interface EvalArgs {
  language: EvalLanguage;
  code: string;
  title: string | undefined;
  root: number;
  /** The caller's alias; `undefined` when the cell runs in a throw-away kernel. */
  sessionId: string | undefined;
  timeoutMs: number;
  reset: boolean;
  persistent: boolean;
  /** The call may return a job reference when the cell is still running after `foregroundMs`. */
  background: boolean;
  foregroundMs: number;
}

const bad = (m: string): ProtocolError => new ProtocolError("InvalidRequest", m);
const LANGUAGES: readonly string[] = ["py", "js", "ts"];
const EVAL_KEYS = new Set(["language", "code", "title", "root", "sessionId", "timeoutMs", "reset", "persistent", "background", "foregroundMs"]);
const SELECT_KEYS = new Set(["language", "sessionId", "root"]);
const JOB_KEYS = new Set(["language", "sessionId", "root", "jobId", "waitMs"]);
export const JOB_ID = /^evj-[0-9a-f]{16}$/;
export const DEFAULT_FOREGROUND_MS = 5000;
export const MAX_FOREGROUND_MS = 30_000;
const count = (s: string): number => [...s].length;

// Characters that would make the shown text differ from what runs: controls other than newline and tab, zero-width and
// bidirectional formatting characters. A carriage return is allowed in code (the preview shows it faithfully), not in a title.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
// eslint-disable-next-line no-control-regex
const CODE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;

function rootOf(v: unknown): number {
  if (v === undefined) return 0;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 63) throw bad("root must be an integer from 0 to 63");
  return v;
}

function sessionOf(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !SESSION_ID.test(v)) throw bad("sessionId must be 1 to 64 characters of letters, digits, '.', '_', ':' or '-'");
  return v;
}

function languageOf(v: unknown): EvalLanguage {
  if (typeof v !== "string" || !LANGUAGES.includes(v)) throw bad("language must be py, js or ts");
  return v as EvalLanguage;
}

/**
 * Validates `execute` arguments exactly as the gateway does (schema plus approval review); the two are held together by a shared
 * fixture (`crates/gateway/tests/fixtures/eval-args.json`).
 */
export function parseEvalArgs(a: Record<string, unknown>): EvalArgs {
  for (const k of Object.keys(a)) if (!EVAL_KEYS.has(k)) throw bad(`unknown argument ${k.slice(0, 40)}`);
  const language = languageOf(a["language"]);
  const code = a["code"];
  if (typeof code !== "string" || code.length === 0) throw bad("code must be a non-empty string");
  if (count(code) > MAX_CODE_CHARS) throw bad(`code is longer than ${MAX_CODE_CHARS} characters`);
  if (Buffer.byteLength(code, "utf8") > MAX_PREVIEW_BYTES) throw bad("code is larger than the approval can show completely");
  if (CODE_CONTROL.test(code)) throw bad("code contains control or bidirectional formatting characters that cannot be shown faithfully");
  const title = a["title"];
  if (title !== undefined && (typeof title !== "string" || title.length === 0 || count(title) > MAX_TITLE_CHARS || CONTROL.test(title))) throw bad("title must be 1 to 120 characters without control characters");
  const timeout = a["timeoutMs"];
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS)) throw bad(`timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
  for (const k of ["reset", "persistent", "background"] as const) if (a[k] !== undefined && typeof a[k] !== "boolean") throw bad(`${k} must be a boolean`);
  const foreground = a["foregroundMs"];
  if (foreground !== undefined && (typeof foreground !== "number" || !Number.isInteger(foreground) || foreground < 0 || foreground > MAX_FOREGROUND_MS)) throw bad(`foregroundMs must be an integer from 0 to ${MAX_FOREGROUND_MS}`);
  if (foreground !== undefined && a["background"] !== true) throw bad("foregroundMs only applies with background=true");
  const persistent = a["persistent"] !== false;
  const sessionId = sessionOf(a["sessionId"]);
  const reset = a["reset"] === true;
  if (!persistent && sessionId !== undefined) throw bad("sessionId cannot be combined with persistent=false: a throw-away kernel has no session");
  if (!persistent && reset) throw bad("reset cannot be combined with persistent=false: a throw-away kernel always starts fresh");
  return { language, code, title: title as string | undefined, root: rootOf(a["root"]), sessionId: persistent ? (sessionId ?? DEFAULT_SESSION) : undefined, timeoutMs: (timeout as number | undefined) ?? DEFAULT_TIMEOUT_MS, reset, persistent, background: a["background"] === true, foregroundMs: (foreground as number | undefined) ?? DEFAULT_FOREGROUND_MS };
}

/** The arguments of `execute_status`, `execute_interrupt` and `execute_reset`: a language (runtime), a session alias and a root. */
export interface Selector {
  runtime: EvalRuntime | undefined;
  sessionId: string;
  root: number;
}

/** A selector whose root index has been resolved to the folder it names now. */
export type BoundSelector = Omit<Selector, "root"> & { rootUri: string };

export function parseSelector(a: Record<string, unknown>, languageRequired: boolean): Selector {
  for (const k of Object.keys(a)) if (!SELECT_KEYS.has(k)) throw bad(`unknown argument ${k.slice(0, 40)}`);
  if (a["language"] === undefined && languageRequired) throw bad("language must be py, js or ts");
  return { runtime: a["language"] === undefined ? undefined : runtimeOf(languageOf(a["language"])), sessionId: sessionOf(a["sessionId"]) ?? DEFAULT_SESSION, root: rootOf(a["root"]) };
}

/** The arguments of `execute_status` and `execute_interrupt`: either a session selector or the id of a background job. */
export type JobOrSelector = { jobId: string; waitMs: number } | { jobId?: undefined; selector: Selector };

export function parseJobOrSelector(a: Record<string, unknown>, tool: "execute_status" | "execute_interrupt"): JobOrSelector {
  for (const k of Object.keys(a)) if (!JOB_KEYS.has(k)) throw bad(`unknown argument ${k.slice(0, 40)}`);
  const id = a["jobId"];
  if (id === undefined) {
    if (a["waitMs"] !== undefined) throw bad("waitMs only applies with jobId");
    return { selector: parseSelector(a, tool === "execute_interrupt") };
  }
  if (typeof id !== "string" || !JOB_ID.test(id)) throw bad("jobId is the id a background eval returned");
  if (a["language"] !== undefined || a["sessionId"] !== undefined || a["root"] !== undefined) throw bad("jobId cannot be combined with language, sessionId or root");
  const wait = a["waitMs"];
  if (wait !== undefined && (tool !== "execute_status" || typeof wait !== "number" || !Number.isInteger(wait) || wait < 0 || wait > MAX_FOREGROUND_MS)) throw bad(`waitMs must be an integer from 0 to ${MAX_FOREGROUND_MS} and only applies to execute_status`);
  return { jobId: id, waitMs: (wait as number | undefined) ?? 0 };
}

/** What became of a session's kernel while nobody was running a cell in it: the next cell starts empty and says why. */
export class Tombstones {
  private readonly map = new Map<string, string>();

  constructor(private readonly max = 256) {}

  set(key: string, reason: string): void {
    this.map.delete(key);
    this.map.set(key, reason);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }

  take(key: string): string | undefined {
    const r = this.map.get(key);
    this.map.delete(key);
    return r;
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}
