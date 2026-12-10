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
  /** Managed agent and attempt on whose behalf the call runs (both or neither). */
  agentId: string | undefined;
  attempt: number | undefined;
}

export const ownerOf = (env: ExecutionEnvelope): Owner => ({ workspaceIdentity: env.workspaceIdentity, generation: env.activationGeneration, principal: env.callerId, agentId: env.agentId, attempt: env.attemptGeneration });

/** The owner without the attempt: attempts of one agent replace each other. */
export const lineageKey = (o: Owner): string => [o.workspaceIdentity, o.generation, o.principal, o.agentId ?? ""].join("\u0000");
export const ownerKey = (o: Owner): string => `${lineageKey(o)}\u0000${o.attempt ?? ""}`;

export interface SessionRef {
  runtime: EvalRuntime;
  sessionId: string;
  root: number;
}

export const sessionKey = (o: Owner, s: SessionRef): string => `${ownerKey(o)}\u0000${s.root}\u0000${s.runtime}\u0000${s.sessionId}`;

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
}

const bad = (m: string): ProtocolError => new ProtocolError("InvalidRequest", m);
const LANGUAGES: readonly string[] = ["py", "js", "ts"];
const EVAL_KEYS = new Set(["language", "code", "title", "root", "sessionId", "timeoutMs", "reset", "persistent"]);
const SELECT_KEYS = new Set(["language", "sessionId", "root"]);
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
 * Validates `eval` arguments exactly as the gateway does (schema plus approval review); the two are held together by a shared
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
  for (const k of ["reset", "persistent"] as const) if (a[k] !== undefined && typeof a[k] !== "boolean") throw bad(`${k} must be a boolean`);
  const persistent = a["persistent"] !== false;
  const sessionId = sessionOf(a["sessionId"]);
  const reset = a["reset"] === true;
  if (!persistent && sessionId !== undefined) throw bad("sessionId cannot be combined with persistent=false: a throw-away kernel has no session");
  if (!persistent && reset) throw bad("reset cannot be combined with persistent=false: a throw-away kernel always starts fresh");
  return { language, code, title: title as string | undefined, root: rootOf(a["root"]), sessionId: persistent ? (sessionId ?? DEFAULT_SESSION) : undefined, timeoutMs: (timeout as number | undefined) ?? DEFAULT_TIMEOUT_MS, reset, persistent };
}

/** The arguments of `eval_status`, `eval_interrupt` and `eval_reset`: a language (runtime), a session alias and a root. */
export interface Selector {
  runtime: EvalRuntime | undefined;
  sessionId: string;
  root: number;
}

export function parseSelector(a: Record<string, unknown>, languageRequired: boolean): Selector {
  for (const k of Object.keys(a)) if (!SELECT_KEYS.has(k)) throw bad(`unknown argument ${k.slice(0, 40)}`);
  if (a["language"] === undefined && languageRequired) throw bad("language must be py, js or ts");
  return { runtime: a["language"] === undefined ? undefined : runtimeOf(languageOf(a["language"])), sessionId: sessionOf(a["sessionId"]) ?? DEFAULT_SESSION, root: rootOf(a["root"]) };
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
