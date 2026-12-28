import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import type { BreakpointInfo, DebugApi, DebugConfig, DebugSessionInfo } from "./editor-api.js";
import { resolveTarget, type ToolResult } from "./files.js";
import { isSensitivePath, splitRelative } from "./fsguard.js";
import { maskSecrets, secretValues } from "./redact.js";

type Args = Record<string, unknown>;
const num = (a: Args, k: string): number | undefined => (typeof a[k] === "number" ? (a[k] as number) : undefined);
const str = (a: Args, k: string): string | undefined => (typeof a[k] === "string" ? (a[k] as string) : undefined);
const result = (structured: Record<string, unknown>, summary: string): ToolResult => ({ content: [{ type: "text", text: summary }], structuredContent: structured });

type Origin = "codemcp" | "user";

interface Control {
  caller: string;
  generation: number;
  origin: Origin;
  /** The call that launched or adopted the session. */
  operationId: string;
  startedAt: number;
}

/** A debug session as the trusted operations view sees it. */
export interface OwnedSession {
  session: DebugSessionInfo;
  origin: Origin;
  caller: string;
  parentId: string | undefined;
  startedAt: number;
  stopping: boolean;
  terminable: boolean;
  stopDisabledReason: string | undefined;
}

export const USER_SESSION_REASON = "This is your own debug session; CodeMCP can only stop sessions it started.";

const MAX_ITEMS = 200;
const MAX_TEXT = 4000;

/**
 * Who may drive which debug session. A session CodeMCP started belongs to its caller for the activation that started
 * it. A session the user started is visible but untouchable until it is adopted, which needs approval, and an adoption
 * covers one caller in one activation.
 */
export class DebugRegistry {
  private readonly controlled = new Map<string, Control>();
  private readonly firstSeen = new Map<string, number>();
  private readonly stopping = new Set<string>();
  /** Sessions whose termination was observed after a stop: id -> generation (so a repeated stop stays idempotent). */
  private readonly ended = new Map<string, number>();

  /** Counts the activations that ended, so a launch that outlives its own is noticed. */
  private epoch = 0;

  constructor(private readonly api: DebugApi, private readonly confirmMs = 3000) {}

  private mine(env: ExecutionEnvelope, id: string): Control | undefined {
    const c = this.controlled.get(id);
    return c && c.caller === env.callerId && c.generation === env.activationGeneration ? c : undefined;
  }

  list(env: ExecutionEnvelope): { session: DebugSessionInfo; origin: Origin; controllable: boolean }[] {
    const live = this.api.sessions();
    for (const id of this.controlled.keys()) if (!live.some((s) => s.id === id)) this.controlled.delete(id);
    return live.map((session) => ({ session, origin: this.controlled.get(session.id)?.origin ?? "user", controllable: this.mine(env, session.id) !== undefined }));
  }

  /**
   * Starts a configuration and waits for its sessions until shortly before the call's deadline. The editor cannot be told to give
   * up a launch, so one that is still going then keeps its owner: its sessions become the caller's when they start. They
   * are stopped instead when the call was cancelled or the activation ended.
   */
  async launch(env: ExecutionEnvelope, config: string | DebugConfig, folderUri: string, noDebug: boolean, signal: AbortSignal): Promise<[DebugSessionInfo, ...DebugSessionInfo[]]> {
    if (signal.aborted) throw new ProtocolError("Cancelled", "the call was cancelled");
    const epoch = this.epoch;
    let cancelled = false;
    const started = this.api.launch(config, folderUri, noDebug).then((sessions) => {
      for (const s of sessions) this.controlled.set(s.id, { caller: env.callerId, generation: env.activationGeneration, origin: "codemcp", operationId: env.operationId, startedAt: Date.now() });
      if (!cancelled && this.epoch === epoch) return sessions;
      for (const s of sessions) void this.api.stop(s.id).catch(() => undefined);
      throw new ProtocolError("Cancelled", "the call ended before the debug session started; the session was stopped");
    });
    started.catch(() => undefined); // it can settle after the call was answered
    let release = (): void => undefined;
    const ended = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new ProtocolError("DeadlineExceeded", "the debug session has not started yet (its preLaunchTask may still be running); it will be yours when it starts, so wait for it in debug_sessions instead of launching again")), Math.max(1000, env.deadlineUnixMs - Date.now() - 2000));
      const onAbort = (): void => {
        cancelled = true;
        reject(new ProtocolError("Cancelled", "the call was cancelled; the debug session will be stopped if it still starts"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      release = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
    });
    try {
      return await Promise.race([started, ended]);
    } finally {
      release();
    }
  }

  adopt(env: ExecutionEnvelope, id: string): DebugSessionInfo {
    const s = this.api.sessions().find((x) => x.id === id);
    if (!s) throw new ProtocolError("InvalidRequest", "no such debug session");
    const existing = this.controlled.get(id);
    if (existing && existing.origin === "codemcp" && existing.caller !== env.callerId) throw new ProtocolError("InvalidRequest", "this session belongs to another caller");
    this.controlled.set(id, { caller: env.callerId, generation: env.activationGeneration, origin: existing?.origin ?? "user", operationId: env.operationId, startedAt: existing?.startedAt ?? Date.now() });
    return s;
  }

  /** The session if `env` may drive it; otherwise it looks like it does not exist or must be adopted first. */
  require(env: ExecutionEnvelope, id: string): DebugSessionInfo {
    const s = this.api.sessions().find((x) => x.id === id);
    if (!s) throw new ProtocolError("InvalidRequest", "no such debug session (it may have ended)");
    if (!this.mine(env, id)) {
      if (!this.controlled.has(id)) throw new ProtocolError("InvalidRequest", "this debug session was not started by CodeMCP; ask the user and adopt it with debug_adopt first");
      throw new ProtocolError("InvalidRequest", "no such debug session (it belongs to another caller or workspace activation)");
    }
    return s;
  }

  private readonly breakpointsAdded = new Map<string, { caller: string; generation: number }>();

  breakpoints(): BreakpointInfo[] {
    const live = this.api.breakpoints();
    for (const id of this.breakpointsAdded.keys()) if (!live.some((b) => b.id === id)) this.breakpointsAdded.delete(id);
    return live;
  }

  ownsBreakpoint(id: string): boolean {
    return this.breakpointsAdded.has(id);
  }

  addBreakpoint(env: ExecutionEnvelope, uri: string, line: number, opts: { condition?: string | undefined; logMessage?: string | undefined }): BreakpointInfo {
    const b = this.api.addBreakpoint(uri, line, opts);
    this.breakpointsAdded.set(b.id, { caller: env.callerId, generation: env.activationGeneration });
    return b;
  }

  /** Removes only breakpoints this caller added in this activation; the user's own are never touched. */
  removeOwnBreakpoints(env: ExecutionEnvelope, ids: string[]): number {
    const mine = ids.filter((id) => {
      const o = this.breakpointsAdded.get(id);
      return o !== undefined && o.caller === env.callerId && o.generation === env.activationGeneration;
    });
    for (const id of mine) this.breakpointsAdded.delete(id);
    return this.api.removeBreakpoints(mine);
  }

  request(id: string, command: string, args: Args): Promise<Record<string, unknown>> {
    return this.api.request(id, command, args);
  }

  stop(id: string): Promise<void> {
    return this.api.stop(id);
  }

  /** Every session CodeMCP started in `generation` plus the user's own (never stoppable), for all callers. */
  listAllOwned(generation: number): OwnedSession[] {
    const live = this.api.sessions();
    for (const id of this.controlled.keys()) if (!live.some((s) => s.id === id)) this.controlled.delete(id);
    for (const id of this.stopping) if (!live.some((s) => s.id === id)) this.stopping.delete(id);
    for (const id of this.firstSeen.keys()) if (!live.some((s) => s.id === id)) this.firstSeen.delete(id);
    const out: OwnedSession[] = [];
    for (const session of live) {
      const c = this.controlled.get(session.id);
      if (c !== undefined && c.origin === "codemcp") {
        if (c.generation !== generation) continue;
        out.push({ session, origin: "codemcp", caller: c.caller, parentId: c.operationId, startedAt: c.startedAt, stopping: this.stopping.has(session.id), terminable: true, stopDisabledReason: undefined });
      } else {
        if (!this.firstSeen.has(session.id)) this.firstSeen.set(session.id, Date.now());
        out.push({ session, origin: "user", caller: "user", parentId: undefined, startedAt: this.firstSeen.get(session.id)!, stopping: false, terminable: false, stopDisabledReason: USER_SESSION_REASON });
      }
    }
    return out;
  }

  /**
   * Stops a session CodeMCP started (any caller, current generation). Only that session id is stopped; the editor ends its
   * child sessions itself. Reports `confirmed` only once the session is gone from the editor's list.
   */
  async stopOwned(generation: number, id: string): Promise<{ confirmed: boolean }> {
    if (this.ended.get(id) === generation) return { confirmed: true };
    const live = this.api.sessions();
    const c = this.controlled.get(id);
    if (!live.some((s) => s.id === id)) {
      if (c !== undefined && c.origin === "codemcp" && c.generation === generation) {
        this.controlled.delete(id);
        this.stopping.delete(id);
        this.ended.set(id, generation);
        return { confirmed: true };
      }
      throw new ProtocolError("InvalidRequest", "no such debug session (it may have ended)");
    }
    if (c === undefined || c.origin !== "codemcp") throw new ProtocolError("InvalidRequest", USER_SESSION_REASON);
    if (c.generation !== generation) throw new ProtocolError("InvalidRequest", "no such debug session (it belongs to another workspace activation)");
    this.stopping.add(id);
    await this.api.stop(id);
    const end = Date.now() + this.confirmMs;
    for (;;) {
      if (!this.api.sessions().some((s) => s.id === id)) {
        this.controlled.delete(id);
        this.stopping.delete(id);
        this.ended.set(id, generation);
        return { confirmed: true };
      }
      if (Date.now() >= end) return { confirmed: false };
      await new Promise<void>((r) => setTimeout(r, 25).unref());
    }
  }

  /**
   * Ends the sessions CodeMCP started (the workspace changed). Sessions of the user are left alone. Resolves with the ids that
   * the editor still lists after `boundMs`; they stay on record (and listed) instead of being forgotten.
   */
  async clear(boundMs: number = this.confirmMs): Promise<string[]> {
    this.epoch++;
    const mine = [...this.controlled].filter(([, c]) => c.origin === "codemcp").map(([id]) => id);
    await Promise.all(mine.map((id) => this.api.stop(id).catch(() => undefined)));
    const end = Date.now() + boundMs;
    const left = (): string[] => {
      const live = this.api.sessions();
      return mine.filter((id) => live.some((s) => s.id === id));
    };
    while (left().length > 0 && Date.now() < end) await new Promise<void>((r) => setTimeout(r, 25).unref());
    const remaining = left();
    for (const [id, c] of [...this.controlled]) if (c.origin !== "codemcp" || !remaining.includes(id)) this.controlled.delete(id); // adopted sessions of the user are released, never stopped
    return remaining;
  }
}

const sessionView = (x: { session: DebugSessionInfo; origin: Origin; controllable: boolean }): Record<string, unknown> => ({
  sessionId: x.session.id,
  name: x.session.name,
  type: x.session.type,
  request: x.session.request,
  origin: x.origin,
  controllable: x.controllable,
  stoppedThreadId: x.session.stoppedThreadId ?? null,
  capabilities: x.session.capabilities === undefined ? "not reported" : Object.fromEntries(Object.entries(x.session.capabilities).filter(([k, v]) => k.startsWith("supports") && typeof v === "boolean")),
});

export async function debugSessions(_a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const items = c.debug.list(env).map(sessionView);
  return result({ count: items.length, sessions: items }, items.length === 0 ? "No debug sessions." : items.map((i) => `${String(i["sessionId"])}: ${String(i["name"])} (${String(i["type"])}, ${String(i["origin"])}${i["controllable"] === true ? ", yours" : ""})`).join("\n"));
}

/** `debug_launch`: starts a session from a launch.json configuration name or an inline configuration. */
export async function debugLaunch(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const root = c.roots[num(a, "root") ?? 0];
  if (!root) throw new ProtocolError("InvalidRequest", "no such workspace root");
  const cfg: unknown = a["configuration"];
  let config: string | DebugConfig;
  if (typeof cfg === "string") config = cfg;
  else if (typeof cfg === "object" && cfg !== null && "type" in cfg && "request" in cfg && "name" in cfg && typeof cfg.type === "string" && typeof cfg.name === "string" && (cfg.request === "launch" || cfg.request === "attach")) {
    config = { ...(cfg as Record<string, unknown>), type: cfg.type, request: cfg.request, name: cfg.name };
  } else throw new ProtocolError("InvalidRequest", "configuration must be a launch.json name or an object with type, request (launch or attach) and name");
  const [s, ...others] = await c.debug.launch(env, config, root.uri, a["noDebug"] === true, c.signal);
  return result(
    { ...sessionView({ session: s, origin: "codemcp", controllable: true }), ...(others.length === 0 ? {} : { otherSessionIds: others.map((o) => o.id) }) },
    `Started debug session ${[s, ...others].map((x) => `${x.id} (${x.name})`).join(", ")}.`,
  );
}

export async function debugAdopt(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const s = c.debug.adopt(env, str(a, "sessionId") ?? "");
  return result({ ...sessionView({ session: s, origin: "user", controllable: true }) }, `Adopted debug session ${s.id}.`);
}

const STEPS: Record<string, string> = { continue: "continue", pause: "pause", stepOver: "next", stepIn: "stepIn", stepOut: "stepOut" };

/** `debug_control`: continue, pause, step or terminate a session you may drive. */
export async function debugControl(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const s = c.debug.require(env, str(a, "sessionId") ?? "");
  const action = str(a, "action") ?? "";
  if (action === "terminate") {
    await c.debug.stop(s.id);
    return result({ sessionId: s.id, action, requested: true }, `Termination of ${s.id} requested.`);
  }
  const command = STEPS[action];
  if (!command) throw new ProtocolError("InvalidRequest", `action must be one of ${Object.keys(STEPS).join(", ")}, terminate`);
  const threadId = num(a, "threadId") ?? s.stoppedThreadId ?? (await firstThread(c, s.id));
  await c.debug.request(s.id, command, { threadId });
  return result({ sessionId: s.id, action, threadId }, `${action} sent to thread ${threadId}.`);
}

async function firstThread(c: ToolCtx, id: string): Promise<number> {
  const body = await c.debug.request(id, "threads", {});
  const threads = Array.isArray(body["threads"]) ? body["threads"] : [];
  const first: unknown = threads[0];
  if (typeof first === "object" && first !== null && "id" in first && typeof first.id === "number") return first.id;
  throw new ProtocolError("InvalidRequest", "the session reports no threads; pass threadId");
}

const clipText = (v: unknown, masks: string[]): string => maskSecrets(String(v ?? ""), masks).slice(0, MAX_TEXT);

/**
 * `debug_inspect`: threads, stack frames, scopes or variables of a session you may drive. Values are masked for secrets and
 * bounded; they can still contain program data, which is why the session must be yours or adopted.
 */
export async function debugInspect(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const s = c.debug.require(env, str(a, "sessionId") ?? "");
  const what = str(a, "what") ?? "";
  const masks = secretValues(process.env);
  const max = Math.min(num(a, "maxItems") ?? 50, MAX_ITEMS);
  const items = (b: unknown): Record<string, unknown>[] => (Array.isArray(b) ? b.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null) : []);
  if (what === "threads") {
    const b = await c.debug.request(s.id, "threads", {});
    const out = items(b["threads"]).slice(0, max).map((t) => ({ id: t["id"], name: clipText(t["name"], masks) }));
    return result({ sessionId: s.id, threads: out }, out.map((t) => `${String(t.id)}: ${t.name}`).join("\n") || "No threads.");
  }
  if (what === "stack") {
    const threadId = num(a, "threadId") ?? s.stoppedThreadId ?? (await firstThread(c, s.id));
    const b = await c.debug.request(s.id, "stackTrace", { threadId, startFrame: 0, levels: max });
    const out = items(b["stackFrames"]).slice(0, max).map((f) => {
      const src = typeof f["source"] === "object" && f["source"] !== null && "path" in f["source"] ? clipText(f["source"].path, []) : null;
      return { id: f["id"], name: clipText(f["name"], masks), path: src, line: f["line"], column: f["column"] };
    });
    return result({ sessionId: s.id, threadId, frames: out }, out.map((f) => `#${String(f.id)} ${f.name} ${f.path ?? ""}:${String(f.line)}`).join("\n") || "No frames (the thread is not stopped).");
  }
  if (what === "scopes") {
    const frameId = num(a, "frameId");
    if (frameId === undefined) throw new ProtocolError("InvalidRequest", "scopes needs frameId");
    const b = await c.debug.request(s.id, "scopes", { frameId });
    const out = items(b["scopes"]).slice(0, max).map((x) => ({ name: clipText(x["name"], masks), variablesReference: x["variablesReference"], expensive: x["expensive"] === true }));
    return result({ sessionId: s.id, frameId, scopes: out }, out.map((x) => `${x.name} (ref ${String(x.variablesReference)})`).join("\n") || "No scopes.");
  }
  if (what === "variables") {
    const ref = num(a, "variablesReference");
    if (ref === undefined) throw new ProtocolError("InvalidRequest", "variables needs variablesReference");
    const b = await c.debug.request(s.id, "variables", { variablesReference: ref, start: 0, count: max });
    const out = items(b["variables"]).slice(0, max).map((v) => ({ name: clipText(v["name"], masks), value: clipText(v["value"], masks), type: v["type"] === undefined ? null : clipText(v["type"], masks), variablesReference: v["variablesReference"] }));
    return result({ sessionId: s.id, variables: out }, out.map((v) => `${v.name} = ${v.value}`).join("\n") || "No variables.");
  }
  throw new ProtocolError("InvalidRequest", "what must be threads, stack, scopes or variables");
}

/** `debug_evaluate`: evaluates an expression in the debuggee. It can have side effects, so it is approved every time. */
export async function debugEvaluate(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const s = c.debug.require(env, str(a, "sessionId") ?? "");
  const expression = str(a, "expression") ?? "";
  const frameId = num(a, "frameId");
  const b = await c.debug.request(s.id, "evaluate", { expression, context: str(a, "context") ?? "repl", ...(frameId === undefined ? {} : { frameId }) });
  const masks = secretValues(process.env);
  return result({ sessionId: s.id, result: clipText(b["result"], masks), type: b["type"] === undefined ? null : clipText(b["type"], masks), variablesReference: b["variablesReference"] ?? 0 }, clipText(b["result"], masks));
}

// ---- breakpoints ---------------------------------------------------------------------------------------------------

/** `debug_breakpoints`: breakpoints in the editor, relative to the workspace roots. */
export function debugBreakpoints(_a: Args, c: ToolCtx): Promise<ToolResult> {
  const items = c.debug.breakpoints().flatMap((b) => {
    const r = c.roots.find((x) => b.uri.startsWith(x.uri.replace(/\/+$/, "") + "/"));
    if (!r) return [];
    return [{ id: b.id, root: r.index, path: decodeURIComponent(b.uri.slice(r.uri.replace(/\/+$/, "").length + 1)), line: b.line, enabled: b.enabled, condition: b.condition ?? null, logMessage: b.logMessage ?? null, addedByCodeMcp: c.debug.ownsBreakpoint(b.id) }];
  });
  return Promise.resolve(result({ count: items.length, breakpoints: items }, items.map((b) => `${b.path}:${b.line}${b.condition ? ` if ${b.condition}` : ""}`).join("\n") || "No breakpoints."));
}

export async function debugBreakpointAdd(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const t = await resolveTarget(c.files, c.roots, str(a, "path") ?? "", num(a, "root") ?? 0, true);
  if (isSensitivePath(splitRelative(t.rel))) throw new ProtocolError("InvalidRequest", "credential files cannot hold breakpoints");
  const line = num(a, "line");
  if (line === undefined || line < 1) throw new ProtocolError("InvalidRequest", "line must be 1 or more");
  const b = c.debug.addBreakpoint(env, t.uri, line, { condition: str(a, "condition"), logMessage: str(a, "logMessage") });
  return result({ id: b.id, path: t.rel, line }, `Breakpoint set at ${t.rel}:${line}.`);
}

export function debugBreakpointRemove(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  const ids = Array.isArray(a["ids"]) ? a["ids"].filter((x): x is string => typeof x === "string") : [];
  const removed = c.debug.removeOwnBreakpoints(env, ids);
  return Promise.resolve(result({ requested: ids.length, removed }, `Removed ${removed} of ${ids.length} breakpoint(s); only breakpoints you added can be removed.`));
}
