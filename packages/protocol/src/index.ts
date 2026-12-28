/**
 * Versioned, bounded message envelope shared by every CodeMCP component.
 * Mirrors `crates/protocol`; both are tested against `fixtures/cases.json`. An optional field that is null counts as absent in
 * both. JSON numbers differ in one way no sender uses: `1.0` is the integer 1 here and not one there.
 */

export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 1024 * 1024;
export const MAX_ID_LEN = 128;
export const MAX_METHOD_LEN = 64;
/** Most levels of objects and arrays in a frame, the frame itself included: the limit of the Rust JSON parser. */
export const MAX_DEPTH = 127;

export const ERROR_CODES = [
  "NotActive",
  "WorkspaceChanged",
  "UntrustedWorkspace",
  "ApprovalDenied",
  "Cancelled",
  "DeadlineExceeded",
  "RemoteDisconnected",
  "UnsupportedCapability",
  "TransportUnavailable",
  "ProtocolMismatch",
  "PayloadTooLarge",
  "InvalidRequest",
  "UnknownMethod",
  "Conflict",
  "RateLimited",
  "Internal",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface WireError {
  code: ErrorCode;
  message: string;
}

/** Typed protocol error. Messages are sanitized: no secrets, no absolute paths. */
export class ProtocolError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }
  toWire(): WireError {
    return { code: this.code, message: this.message };
  }
}

export type Kind = "request" | "response" | "event";

export interface Envelope {
  v: number;
  kind: Kind;
  id: string;
  windowInstanceId?: string;
  correlationId?: string;
  deadlineUnixMs?: number;
  cancellationId?: string;
  /** Pairing secret of the workspace bridge (UI host to workspace host only); never logged or echoed. */
  proof?: string;
  method?: string;
  payload: Record<string, unknown>;
  error?: WireError;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ENVELOPE_KEYS = new Set([
  "v", "kind", "id", "windowInstanceId", "correlationId", "deadlineUnixMs",
  "cancellationId", "proof", "method", "payload", "error",
]);
const IDENT = /^[A-Za-z0-9._:-]+$/;
const encoder = new TextEncoder();

function byteLength(raw: string | Uint8Array): number {
  if (typeof raw !== "string") return raw.byteLength;
  // UTF-8 is at most 3 bytes per UTF-16 unit; avoid encoding obviously small strings.
  if (raw.length * 3 <= MAX_FRAME_BYTES) return 0;
  return encoder.encode(raw).byteLength;
}

const invalid = (m: string) => new ProtocolError("InvalidRequest", m);
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const validIdent = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max && IDENT.test(v);

/** Whether `v` has more than `levels` levels of objects and arrays. */
function deeperThan(v: unknown, levels: number): boolean {
  if (typeof v !== "object" || v === null) return false;
  return levels === 0 || (Array.isArray(v) ? v : Object.values(v)).some((x) => deeperThan(x, levels - 1));
}

/** Parses and validates one envelope. Size is checked before parsing. */
export function parseEnvelope(raw: string | Uint8Array): Envelope {
  if (byteLength(raw) > MAX_FRAME_BYTES) {
    throw new ProtocolError("PayloadTooLarge", "frame exceeds the size limit");
  }
  const text = typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(raw);
  let value: unknown;
  try {
    value = JSON.parse(text, (key, v: unknown) => {
      if (FORBIDDEN_KEYS.has(key)) throw new Error("forbidden key");
      return v;
    });
  } catch (e) {
    throw invalid(e instanceof Error && e.message === "forbidden key" ? "forbidden object key" : "frame is not valid JSON");
  }
  if (deeperThan(value, MAX_DEPTH)) throw invalid("frame is not valid JSON");
  if (isObject(value) && "v" in value) {
    if (value["v"] !== PROTOCOL_VERSION) {
      throw new ProtocolError("ProtocolMismatch", `unsupported protocol version (expected ${PROTOCOL_VERSION})`);
    }
  }
  if (!isObject(value)) throw invalid("frame is not a valid envelope");
  for (const k of Object.keys(value)) if (!ENVELOPE_KEYS.has(k)) throw invalid("frame is not a valid envelope");
  if (value["v"] !== PROTOCOL_VERSION) throw invalid("frame is not a valid envelope");
  const kind = value["kind"];
  if (kind !== "request" && kind !== "response" && kind !== "event") throw invalid("frame is not a valid envelope");
  if (typeof value["id"] !== "string") throw invalid("frame is not a valid envelope");
  const env: Envelope = { v: PROTOCOL_VERSION, kind, id: value["id"], payload: {} };
  for (const k of ["windowInstanceId", "correlationId", "cancellationId", "method", "proof"] as const) {
    const x = value[k] ?? undefined;
    if (x === undefined) continue;
    if (typeof x !== "string") throw invalid("frame is not a valid envelope");
    env[k] = x;
  }
  const dl = value["deadlineUnixMs"] ?? undefined;
  if (dl !== undefined) {
    if (typeof dl !== "number" || !Number.isSafeInteger(dl) || dl < 0) throw invalid("frame is not a valid envelope");
    env.deadlineUnixMs = dl;
  }
  const err = value["error"] ?? undefined;
  if (err !== undefined) {
    if (!isObject(err)) throw invalid("frame is not a valid envelope");
    const keys = Object.keys(err);
    const code = err["code"];
    if (keys.some((k) => k !== "code" && k !== "message") || typeof err["message"] !== "string" ||
        typeof code !== "string" || !(ERROR_CODES as readonly string[]).includes(code)) {
      throw invalid("frame is not a valid envelope");
    }
    env.error = { code: code as ErrorCode, message: err["message"] };
  }
  const payload = "payload" in value ? value["payload"] : {};
  if (!isObject(payload)) throw invalid("payload must be an object");
  env.payload = payload;

  if (!validIdent(env.id, MAX_ID_LEN)) throw invalid("invalid id");
  for (const k of ["windowInstanceId", "correlationId", "cancellationId", "proof"] as const) {
    const x = env[k];
    if (x !== undefined && !validIdent(x, MAX_ID_LEN)) throw invalid("invalid identifier field");
  }
  if (env.method !== undefined && !validIdent(env.method, MAX_METHOD_LEN)) throw invalid("invalid method");
  if (kind === "response") {
    if (env.correlationId === undefined && env.error === undefined) throw invalid("correlationId is required on successful responses");
    if (env.method !== undefined) throw invalid("responses carry no method");
  } else {
    if (env.method === undefined) throw invalid("method is required");
    if (env.error !== undefined || env.correlationId !== undefined) throw invalid("requests and events carry neither error nor correlationId");
  }
  return env;
}

/**
 * `end`, or one unit less when a cut there would split a surrogate pair. Every bound on text that is handed out in pieces uses it, so
 * that no piece begins or ends with half a character.
 */
export function charBoundary(text: string, end: number): number {
  const split = end > 0 && end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(end) & 0xfc00) === 0xdc00;
  return split ? end - 1 : end;
}

/**
 * Replaces the escape of a lone surrogate in JSON text with U+FFFD. `JSON.stringify` writes one for text that was cut inside a character,
 * and the gateway's parser refuses the whole frame for it. Escaped backslashes are consumed in pairs, so a literal `\\ud83d` stays.
 */
function wellFormedJson(json: string): string {
  return json.includes("\\ud") ? json.replace(/\\(?:ud[89a-f][0-9a-f]{2}|[^])/g, (m) => (m.length === 6 ? "\ufffd" : m)) : json;
}

/** Serializes an envelope, enforcing the frame bounds: the other side could not read a frame beyond them, so nobody would answer it. */
export function encodeEnvelope(env: Envelope): string {
  if (deeperThan(env, MAX_DEPTH)) throw new ProtocolError("PayloadTooLarge", "the message is nested too deeply");
  const s = wellFormedJson(JSON.stringify(env));
  if (encoder.encode(s).byteLength > MAX_FRAME_BYTES) {
    throw new ProtocolError("PayloadTooLarge", "encoded frame too large");
  }
  return s;
}

export interface RequestOptions {
  windowInstanceId?: string;
  deadlineUnixMs?: number;
  cancellationId?: string;
  proof?: string;
}

export function makeRequest(id: string, method: string, payload: Record<string, unknown> = {}, opts: RequestOptions = {}): Envelope {
  const env: Envelope = { v: PROTOCOL_VERSION, kind: "request", id, method, payload };
  if (opts.windowInstanceId !== undefined) env.windowInstanceId = opts.windowInstanceId;
  if (opts.deadlineUnixMs !== undefined) env.deadlineUnixMs = opts.deadlineUnixMs;
  if (opts.cancellationId !== undefined) env.cancellationId = opts.cancellationId;
  if (opts.proof !== undefined) env.proof = opts.proof;
  return env;
}

export function okResponse(request: Envelope, id: string, payload: Record<string, unknown>): Envelope {
  const env: Envelope = { v: PROTOCOL_VERSION, kind: "response", id, correlationId: request.id, payload };
  if (request.windowInstanceId !== undefined) env.windowInstanceId = request.windowInstanceId;
  return env;
}

export function errorResponse(request: Envelope | undefined, id: string, error: WireError): Envelope {
  const env: Envelope = { v: PROTOCOL_VERSION, kind: "response", id, payload: {}, error };
  if (request !== undefined) env.correlationId = request.id;
  return env;
}

/** Turns a response envelope into its payload or throws the carried typed error. */
export function unwrapResponse(response: Envelope, expectedCorrelationId: string): Record<string, unknown> {
  if (response.kind !== "response" || response.correlationId !== expectedCorrelationId) {
    throw new ProtocolError("InvalidRequest", "response does not correlate with the request");
  }
  if (response.error) throw new ProtocolError(response.error.code, response.error.message);
  return response.payload;
}

// ---- Command bridge (UI companion -> workspace companion) ----------------------------------------------

/** Versioned, unique command ids. A new bridge contract gets a new id; old ids are never reused. */
export const BRIDGE_COMMANDS = {
  hello: "codemcp.ws.v1.hello",
  call: "codemcp.ws.v1.call",
} as const;

export interface BuildIdentity {
  /** Version shared by both extensions, the native module and the gateway. */
  componentVersion: string;
  protocolVersion: number;
}

export interface NativeState {
  state: "loaded" | "unavailable";
  version?: string;
  /** Sanitized reason; never an absolute path. */
  reason?: string;
}

/** Payload of the `hello` response. The per-activation nonce travels beside the frame, not inside it. */
export interface HelloResult extends BuildIdentity {
  remoteName: string | null;
  platform: string;
  arch: string;
  native: NativeState;
}

/** Returns a typed error when two components must not talk to each other. */
export function checkCompatibility(local: BuildIdentity, remote: BuildIdentity): ProtocolError | undefined {
  if (local.protocolVersion !== remote.protocolVersion) {
    return new ProtocolError("ProtocolMismatch", `protocol version mismatch (local ${local.protocolVersion}, remote ${remote.protocolVersion})`);
  }
  if (local.componentVersion !== remote.componentVersion) {
    return new ProtocolError("ProtocolMismatch", `component version mismatch (local ${local.componentVersion}, remote ${remote.componentVersion})`);
  }
  return undefined;
}

let knownFolders: RegExp | undefined;

/**
 * Names the folders of this machine that diagnostic text is likely to mention (home directory, workspace folders, extension).
 * {@link sanitizeDiagnostic} finds a path below them also when a folder name holds spaces, where no pattern can tell the path's end.
 */
export function setDiagnosticFolders(folders: readonly string[]): void {
  const patterns = folders
    .map((f) => f.split(/[\\/]+/).filter((s) => s !== ""))
    .filter((segs) => segs.some((s) => !/^[A-Za-z]:$/.test(s))) // a whole drive or `/` names nothing
    .sort((a, b) => b.length - a.length)
    // A drive may follow `\\?\`; any other path starts with its separator, so that the word `root` alone is not the folder `/root`.
    .map((segs) => (/^[A-Za-z]:$/.test(segs[0]!) ? "[\\\\/?.]*" : "[\\\\/]+") + segs.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]+"));
  knownFolders = patterns.length === 0 ? undefined : new RegExp(`(?<![\\w.-])(?:${patterns.join("|")})(?![^\\s'"\`<>|:*?\\\\/])(?:[\\\\/]+[^\\s'"\`<>|:*?\\\\/]*)*`, "gi");
}

/** Strips absolute filesystem paths and the user name from diagnostic text. */
export function sanitizeDiagnostic(text: string): string {
  return (knownFolders ? text.replace(knownFolders, "<path>") : text)
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s'"`<>|:*?\\/]+[\\/])+[^\s'"`<>|:*?\\/]*/g, "<path>")
    // A file in the root of a drive; the letter before a colon in a URL is part of a longer word.
    .replace(/(?<![A-Za-z0-9+.-])[A-Za-z]:(?:\\\\|[\\/])[^\s'"`<>|:*?\\/]+/g, "<path>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

// ---- Execution binding -----------------------------------------------------------------------------------

export const CATEGORIES = ["read", "write", "execute", "network", "control"] as const;
export type Category = (typeof CATEGORIES)[number];

/**
 * Everything a tool call is bound to. Admission and final execution both re-validate every field;
 * an activation change fences the call, it is never re-routed to the newly active workspace.
 */
export interface ExecutionEnvelope {
  requestId: string;
  operationId: string;
  callerId: string;
  windowInstanceId: string;
  workspaceIdentity: string;
  activationGeneration: number;
  taskId?: string;
  tool: string;
  category: Category;
  args: Record<string, unknown>;
  deadlineUnixMs: number;
  cancellationId?: string;
  /** Logical agent on whose behalf the call runs. */
  agentId?: string;
  /** Physical attempt of that agent; calls from an older attempt are refused. */
  attemptGeneration?: number;
  /** Isolated child workspace the call targets (owned by the active workspace, never activated itself). */
  executionWorkspaceId?: string;
  /** Revision of the source text the caller based the call on. */
  sourceRevision?: string;
  /** Short description of what the caller intends. */
  intent?: string;
  /** Caller-chosen key; an effectful operation with a used key is refused, never re-run. */
  idempotencyKey?: string;
  /** Operation of the `eval` call whose code made this call through the capability bridge (set by the gateway). */
  parentOperationId?: string;
  /** Path confinement the host enforces for this call (set by the gateway for agents with a path policy). */
  pathPolicy?: PathPolicy;
  /** What the host leaves out of skills and definition rules for this caller, on top of the workspace's own choice. */
  contextFilter?: ContextFilter;
  /** The ordered folders the call was admitted against; the host refuses the call when its live folders differ. */
  roots?: RootBinding;
}

/** The folders of a window at admission, in the editor's order. */
export interface RootBinding {
  /** Token of the ordered folder list (`t1:…`). */
  topology: string;
  /** Stable root id (`r1:…`) per folder index. */
  ids: string[];
  /** Display name per folder index; never an absolute path. */
  names: string[];
}

/** Most folders in a root binding. */
export const MAX_ROOTS = 64;

/** One path policy; `read`/`write` absent = unrestricted, `[]` = nothing allowed. Mirrors `codemcp-path-policy`. */
export interface PolicySpec extends PolicyRules {
  /**
   * Extra rules per workspace folder, keyed by root id or unique folder name. The lists above apply to every folder;
   * when this is present a folder must also pass its entry, and a folder without an entry is denied.
   */
  roots?: Record<string, PolicyRules>;
}

export interface PolicyRules {
  read?: string[];
  write?: string[];
  deny?: string[];
}

/** Layers of path policy; a path is allowed only when every layer allows it. */
export interface PathPolicy {
  layers: PolicySpec[];
}

/** The narrowing of one caller's skills and definition rules. */
export interface ContextFilter {
  /** Selector lists (exact name or `prefix*`); a skill has to match every one of them. */
  skills: string[][];
  /** Definition rules that are left out, by name. */
  excludedRules: string[];
}

export const MAX_INTENT_CHARS = 200;
/** Most layers in a path policy. */
export const MAX_POLICY_LAYERS = 8;
/** Most patterns in one list. */
export const MAX_POLICY_PATTERNS = 64;
/** Longest pattern in bytes. */
export const MAX_POLICY_PATTERN_BYTES = 256;
/** Longest JSON text of one layer in bytes. */
export const MAX_POLICY_LAYER_BYTES = 8 * 1024;

const EXEC_KEYS = new Set([
  "requestId", "operationId", "callerId", "windowInstanceId", "workspaceIdentity", "activationGeneration",
  "taskId", "tool", "category", "args", "deadlineUnixMs", "cancellationId",
  "agentId", "attemptGeneration", "executionWorkspaceId", "sourceRevision", "intent", "idempotencyKey",
  "parentOperationId", "pathPolicy", "contextFilter", "roots",
]);
const POLICY_KEYS = new Set(["read", "write", "deny"]);

function utf8Len(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Same checks and caps as the Rust `PathPolicy`: shape, list sizes, pattern length, layer JSON size. */
function parsePathPolicy(value: unknown, bad: () => ProtocolError): PathPolicy {
  if (!isObject(value)) throw bad();
  for (const k of Object.keys(value)) if (k !== "layers") throw bad();
  const raw = value["layers"];
  if (!Array.isArray(raw) || raw.length > MAX_POLICY_LAYERS) throw bad();
  const layers: PolicySpec[] = [];
  for (const item of raw as unknown[]) {
    if (!isObject(item)) throw bad();
    const { roots, ...lists } = item;
    const layer: PolicySpec = parsePolicyRules(lists, bad);
    if (roots !== undefined && roots !== null) {
      if (!isObject(roots)) throw bad();
      const entries = Object.entries(roots);
      if (entries.length > MAX_ROOTS) throw bad();
      layer.roots = Object.fromEntries(entries.map(([key, rules]) => {
        // eslint-disable-next-line no-control-regex
        if (utf8Len(key) > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(key) || !isObject(rules)) throw bad();
        return [key, parsePolicyRules(rules, bad)];
      }));
    }
    // Rust skips an empty deny and an absent list.
    if (utf8Len(JSON.stringify(layer)) > MAX_POLICY_LAYER_BYTES) throw bad();
    layers.push(layer);
  }
  return { layers };
}

function parsePolicyRules(item: Record<string, unknown>, bad: () => ProtocolError): PolicyRules {
  for (const k of Object.keys(item)) if (!POLICY_KEYS.has(k)) throw bad();
  const rules: PolicyRules = {};
  for (const k of ["read", "write", "deny"] as const) {
    const list = item[k];
    // JSON null is an absent optional list in serde; it is never a list.
    if (list === undefined || (list === null && k !== "deny")) continue;
    if (!Array.isArray(list) || list.length > MAX_POLICY_PATTERNS) throw bad();
    for (const p of list as unknown[]) {
      if (typeof p !== "string" || utf8Len(p) > MAX_POLICY_PATTERN_BYTES) throw bad();
    }
    if (k === "deny" && list.length === 0) continue;
    rules[k] = list as string[];
  }
  return rules;
}

export function parseExecution(value: unknown): ExecutionEnvelope {
  const bad = () => new ProtocolError("InvalidRequest", "not a valid execution envelope");
  if (!isObject(value)) throw bad();
  for (const k of Object.keys(value)) if (!EXEC_KEYS.has(k)) throw bad();
  const str = (k: string, max: number): string => {
    const v = value[k];
    if (!validIdent(v, max)) throw bad();
    return v;
  };
  const gen = value["activationGeneration"];
  const dl = value["deadlineUnixMs"];
  const cat = value["category"];
  const args = value["args"];
  if (typeof gen !== "number" || !Number.isSafeInteger(gen) || gen < 0) throw bad();
  if (typeof dl !== "number" || !Number.isSafeInteger(dl) || dl < 0) throw bad();
  if (typeof cat !== "string" || !(CATEGORIES as readonly string[]).includes(cat)) throw bad();
  if (!isObject(args)) throw bad();
  const env: ExecutionEnvelope = {
    requestId: str("requestId", MAX_ID_LEN),
    operationId: str("operationId", MAX_ID_LEN),
    callerId: str("callerId", MAX_ID_LEN),
    windowInstanceId: str("windowInstanceId", MAX_ID_LEN),
    workspaceIdentity: str("workspaceIdentity", MAX_ID_LEN),
    activationGeneration: gen,
    tool: str("tool", MAX_METHOD_LEN),
    category: cat as Category,
    args,
    deadlineUnixMs: dl,
  };
  for (const k of ["taskId", "cancellationId", "agentId", "executionWorkspaceId", "sourceRevision", "idempotencyKey", "parentOperationId"] as const) {
    if ((value[k] ?? undefined) !== undefined) env[k] = str(k, MAX_ID_LEN);
  }
  const attempt = value["attemptGeneration"] ?? undefined;
  if (attempt !== undefined) {
    if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 0) throw bad();
    env.attemptGeneration = attempt;
  }
  const intent = value["intent"] ?? undefined;
  if (intent !== undefined) {
    // eslint-disable-next-line no-control-regex
    if (typeof intent !== "string" || intent.length === 0 || [...intent].length > MAX_INTENT_CHARS || /[\u0000-\u001f\u007f-\u009f]/.test(intent)) throw bad();
    env.intent = intent;
  }
  if (value["pathPolicy"] !== undefined && value["pathPolicy"] !== null) env.pathPolicy = parsePathPolicy(value["pathPolicy"], bad);
  if (value["contextFilter"] !== undefined && value["contextFilter"] !== null) env.contextFilter = parseContextFilter(value["contextFilter"], bad);
  if (value["roots"] !== undefined && value["roots"] !== null) env.roots = parseRootBinding(value["roots"], bad);
  return env;
}

function parseRootBinding(value: unknown, bad: () => ProtocolError): RootBinding {
  if (!isObject(value)) throw bad();
  for (const k of Object.keys(value)) if (k !== "topology" && k !== "ids" && k !== "names") throw bad();
  const { topology, ids, names } = value;
  if (!validIdent(topology, MAX_ID_LEN) || !isStrings(ids) || !isStrings(names) || ids.length > MAX_ROOTS || ids.length !== names.length) throw bad();
  if (!ids.every((s) => validIdent(s, MAX_ID_LEN))) throw bad();
  // eslint-disable-next-line no-control-regex
  if (!names.every((s) => utf8Len(s) <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(s))) throw bad();
  return { topology, ids, names };
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

function parseContextFilter(value: unknown, bad: () => ProtocolError): ContextFilter {
  if (!isObject(value)) throw bad();
  for (const k of Object.keys(value)) if (k !== "skills" && k !== "excludedRules") throw bad();
  const { skills, excludedRules } = value;
  if (!Array.isArray(skills) || !skills.every(isStrings) || !isStrings(excludedRules)) throw bad();
  return { skills, excludedRules };
}

// ---- Coordination wire types (gateway <-> window) ------------------------------------------------------------

export type LeaseState = "none" | "active" | "transferring" | "blocked";
export type BlockReason = "unknownInflight" | "holderLost" | "remoteDisconnected";

export interface WireLease {
  state: LeaseState;
  windowId: string | null;
  workspaceIdentity: string | null;
  generation: number;
  pendingTarget: string | null;
  blockedReason: BlockReason | null;
}

export interface WireWindow {
  windowId: string;
  label: string;
  editor: string;
  environment: string;
  workspaceIdentity: string | null;
  isHolder: boolean;
  hostConnected: boolean;
}

export interface CoordinationSnapshot {
  lease: WireLease;
  windows: WireWindow[];
}

export interface WorkspaceRoot {
  name: string;
  uri: string;
  scheme: string;
  authority: string;
  index: number;
  /** Stable root id, in `workspace_info` of a call that carries a root binding. */
  id?: string;
}

/** Result of the `workspace_info` tool: the exact active roots, build versions and health. */
export interface WorkspaceInfoResult {
  tool: "workspace_info";
  version: string;
  protocolVersion: number;
  remoteName: string | null;
  platform: string;
  arch: string;
  trusted: boolean;
  native: NativeState;
  workspaceIdentity: string;
  generation: number;
  roots: WorkspaceRoot[];
  /** Token of the current folder order; send it with a numeric `root`. */
  rootTopology?: string;
  /** Where the project rules are: the call to make and how many memory rules and notes `project_context` will list. */
  projectContext: { call: string; memoryRules: number; memoryNotes: number };
}

/** Folder as sent to the gateway for identity computation (the gateway owns canonicalisation). */
export interface FolderUri {
  scheme: string;
  authority: string;
  path: string;
}
