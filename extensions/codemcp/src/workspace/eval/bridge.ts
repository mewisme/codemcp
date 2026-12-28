// The host side of the capability bridge: what a cell's `tool.*` helpers reach. A cell can call CodeMCP tools only by asking this
// broker; the broker asks the gateway, over this window's own authenticated connection, to run the call as a CHILD of the running
// `execute` operation (eval.toolCall). The gateway decides it exactly like a direct call (rate limit, subagent authority,
// permission mode, review, the person's own approval, session grants, audit); an approval of the eval call itself is never a
// grant for what its code calls. Nothing here runs a tool: `CATALOG[tool].run` is not reachable from this module, and nothing here
// can allow, deny or widen anything.
//
// The broker validates the shape of a request before it leaves the host, bounds what comes back, and after every await checks that
// the call still belongs to the live activation: a result that arrives after the cell was stopped, the kernel reset or the lease
// changed is dropped, never delivered.
import { randomBytes } from "node:crypto";
import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ArtifactStore } from "../artifacts.js";
import { checkSchema, kernelToolNameProblem } from "./schema.js";
import { ToolFailedError, type BridgeLimits, type BridgeResult, type BridgeToolInfo, type KernelEvents, type KernelToolSpec } from "./types.js";

/** The one connection to the gateway this window has (`Coordination.request`). Absent while detached. */
export interface GatewayLink {
  request(method: string, payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>>;
}

/** What the bridge needs to know about the cell that is asking. */
export interface BridgeCall {
  /** The envelope of the running `execute` call: the identity every nested call inherits. */
  env: ExecutionEnvelope;
  kernelId: string;
  cellId: string;
  /** The life of the eval call (deadline, cancellation, end of the lease). */
  signal: AbortSignal;
  /** Whether the eval call still belongs to the live workspace activation. */
  isCurrent(): boolean;
  artifacts: ArtifactStore | undefined;
}

export type CellBridge = Required<Pick<KernelEvents, "toolCall" | "toolList" | "toolRegister" | "toolUnregister">>;

export const BRIDGE_LIMITS: BridgeLimits & { maxInFlightPerKernel: number; maxInFlight: number; maxKernelTools: number; maxCallMs: number; maxImages: number; maxImageBytes: number; defaultToolTtlMs: number; maxToolTtlMs: number } = {
  enabled: true,
  maxCallsPerCell: 200,
  maxArgsBytes: 256 * 1024,
  maxArgsDepth: 20,
  maxResultBytes: 256 * 1024,
  maxInFlightPerKernel: 4,
  /** Window requests share one connection (32 at a time) with the rest of the editor; the bridge keeps well below that. */
  maxInFlight: 16,
  maxKernelTools: 32,
  maxCallMs: 10 * 60_000,
  maxImages: 8,
  /** Base64 characters. The gateway's answer is one frame of at most 1 MiB, so a larger limit would never apply. */
  maxImageBytes: 900 * 1024,
  defaultToolTtlMs: 60 * 60_000,
  maxToolTtlMs: 24 * 60 * 60_000,
};

/** The one place a cell's tool calls plug in. The manager asks for one {@link CellBridge} per cell and tells it when a kernel's tools end. */
export interface ToolBridge {
  readonly limits: BridgeLimits;
  forCell(call: BridgeCall): CellBridge;
  /** The kernel is gone or was reset: its pending calls are cancelled and the tools it defined are revoked. */
  revoke(kernelId: string): void;
  /** Tools a kernel defined (for the owner's subagent jobs and for diagnostics); never advertised to anyone else. */
  definedTools(kernelId: string): readonly DefinedTool[];
}

export interface DefinedTool {
  name: string;
  description: string;
  version: number;
  owner: { principal: string; agentId?: string; attempt?: number };
  registeredAt: number;
  expiresAt: number;
}

/** Tool names a cell may ask the gateway for: the shape of CodeMCP's own tool names. */
const GATEWAY_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** The tools a bridge never calls (the gateway refuses them too; this keeps the request from leaving the host). */
const REFUSED = new Set(["execute", "wait", "execute_sessions", "execute_status", "execute_interrupt", "execute_reset"]);

const hex = (n: number): string => randomBytes(n).toString("hex");
const noop = (): void => undefined;

function jsonDepth(v: unknown, d = 0): number {
  if (d > 64 || typeof v !== "object" || v === null) return d;
  let m = d;
  for (const x of Array.isArray(v) ? v : Object.values(v)) {
    m = Math.max(m, jsonDepth(x, d + 1));
    if (m > 64) break;
  }
  return m;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function asProtocolError(e: unknown): ProtocolError {
  if (e instanceof ProtocolError) return e;
  return new ProtocolError("TransportUnavailable", "the gateway did not answer the tool call");
}

export interface ToolBridgeDeps {
  link(): GatewayLink | undefined;
  limits?: Partial<typeof BRIDGE_LIMITS> | undefined;
  now?: (() => number) | undefined;
}

export function createToolBridge(deps: ToolBridgeDeps): ToolBridge {
  const limits = { ...BRIDGE_LIMITS, ...deps.limits };
  const now = deps.now ?? Date.now;
  /** Aborted when a kernel's tools are revoked (reset, dispose): everything it still has in flight ends. */
  const lives = new Map<string, AbortController>();
  const inFlight = new Map<string, number>();
  let inFlightTotal = 0;
  const defined = new Map<string, Map<string, DefinedTool & { parameters: Record<string, unknown> }>>();
  const versions = new Map<string, number>();
  const lifeOf = (kernelId: string): AbortController => {
    let l = lives.get(kernelId);
    if (!l) lives.set(kernelId, (l = new AbortController()));
    return l;
  };

  function forCell(call: BridgeCall): CellBridge {
    const life = lifeOf(call.kernelId);
    const alive = (signal: AbortSignal): void => {
      if (!call.isCurrent()) throw new ProtocolError("WorkspaceChanged", "the workspace activation ended; the tool call was dropped");
      if (life.signal.aborted) throw new ProtocolError("Cancelled", "the kernel was reset or stopped; the tool call was dropped");
      if (signal.aborted || call.signal.aborted) throw new ProtocolError("Cancelled", "the cell was stopped; the tool call was dropped");
    };
    let calls = 0;

    /** Holds one of the bounded in-flight slots until `fn` settles. */
    async function slot<T>(fn: () => Promise<T>): Promise<T> {
      const mine = inFlight.get(call.kernelId) ?? 0;
      if (mine >= limits.maxInFlightPerKernel) throw new ProtocolError("RateLimited", `this kernel already has ${limits.maxInFlightPerKernel} tool calls waiting`);
      if (inFlightTotal >= limits.maxInFlight) throw new ProtocolError("RateLimited", "too many tool calls of eval cells are waiting; try again shortly");
      inFlight.set(call.kernelId, mine + 1);
      inFlightTotal++;
      try {
        return await fn();
      } finally {
        inFlightTotal--;
        const left = (inFlight.get(call.kernelId) ?? 1) - 1;
        if (left <= 0) inFlight.delete(call.kernelId);
        else inFlight.set(call.kernelId, left);
      }
    }

    /** One request to the gateway, abandoned (and cancelled over there) the moment the cell or the kernel is stopped. */
    async function ask(method: "eval.toolCall" | "eval.toolList", payload: Record<string, unknown>, requestId: string, signal: AbortSignal): Promise<Record<string, unknown>> {
      const link = deps.link();
      if (!link) throw new ProtocolError("TransportUnavailable", "this window is not connected to the gateway");
      const remaining = call.env.deadlineUnixMs - now();
      if (remaining <= 0) throw new ProtocolError("DeadlineExceeded", "the eval call ran out of time");
      const timeoutMs = Math.min(remaining, limits.maxCallMs);
      // The kernel and the call outlive this request many times over: nothing of it stays behind on their signals.
      const listening = new AbortController();
      const aborted = new Promise<never>((_, reject) => {
        const onAbort = (): void => {
          listening.abort();
          // The gateway ends the child right away instead of at the end of the parent.
          void link.request("eval.toolCancel", { parentOperationId: call.env.operationId, requestId }, 5000).catch(noop);
          reject(new ProtocolError("Cancelled", "the tool call was cancelled"));
        };
        for (const s of [signal, call.signal, life.signal]) s.addEventListener("abort", onAbort, { signal: listening.signal });
      });
      aborted.catch(noop);
      try {
        return await Promise.race([link.request(method, { parentOperationId: call.env.operationId, requestId, ...payload }, timeoutMs).catch((e: unknown) => Promise.reject(asProtocolError(e))), aborted]);
      } finally {
        listening.abort();
      }
    }

    const toolCall: CellBridge["toolCall"] = async (req, signal) => {
      alive(signal);
      if (typeof req.tool !== "string" || !GATEWAY_TOOL_NAME.test(req.tool)) throw new ProtocolError("InvalidRequest", "a tool name is letters, digits and underscores, up to 64, starting with a letter");
      if (REFUSED.has(req.tool)) throw new ProtocolError("InvalidRequest", "execute, the tools that manage its sessions and wait cannot be called from a cell");
      if (!isObject(req.args)) throw new ProtocolError("InvalidRequest", "tool arguments must be an object");
      let text: string;
      try {
        text = JSON.stringify(req.args);
      } catch {
        throw new ProtocolError("InvalidRequest", "tool arguments must be plain JSON");
      }
      if (Buffer.byteLength(text, "utf8") > limits.maxArgsBytes) throw new ProtocolError("PayloadTooLarge", `tool arguments are larger than ${limits.maxArgsBytes} bytes`);
      if (jsonDepth(req.args) > limits.maxArgsDepth) throw new ProtocolError("InvalidRequest", `tool arguments nest deeper than ${limits.maxArgsDepth} levels`);
      if (++calls > limits.maxCallsPerCell) throw new ProtocolError("RateLimited", `a cell may make at most ${limits.maxCallsPerCell} tool calls`);
      const requestId = `b-${hex(8)}`;
      const payload = await slot(() => ask("eval.toolCall", { tool: req.tool, args: req.args }, requestId, signal));
      // The answer may have come after the end of whatever asked: it is then dropped, whatever it says.
      alive(signal);
      if (payload["isError"] === true) throw await failed(req.tool, payload, call);
      return shape(payload, call, limits);
    };

    const toolList: CellBridge["toolList"] = async (signal) => {
      alive(signal);
      const requestId = `l-${hex(8)}`;
      const payload = await slot(() => ask("eval.toolList", {}, requestId, signal));
      alive(signal);
      return [...gatewayTools(payload), ...kernelTools(call.kernelId)];
    };

    const kernelTools = (kernelId: string): BridgeToolInfo[] => {
      const t = now();
      return [...(defined.get(kernelId)?.values() ?? [])].filter((d) => d.expiresAt > t).map((d) => ({ name: d.name, description: d.description, category: "kernel", inputSchema: d.parameters, kernel: true }));
    };

    const toolRegister: CellBridge["toolRegister"] = async (spec: KernelToolSpec, signal) => {
      alive(signal);
      const bad = (m: string): ProtocolError => new ProtocolError("InvalidRequest", m);
      if (!isObject(spec)) throw bad("a tool definition must be an object");
      const nameProblem = kernelToolNameProblem(spec.name);
      if (nameProblem) throw bad(nameProblem);
      if (typeof spec.description !== "string" || spec.description.length > 500) throw bad("the description must be a string of at most 500 characters");
      const schemaProblem = checkSchema(spec.parameters);
      if (schemaProblem) throw bad(schemaProblem);
      let ttl = spec.ttlMs ?? limits.defaultToolTtlMs;
      if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl < 1000) throw bad("ttlMs must be at least 1000");
      ttl = Math.min(ttl, limits.maxToolTtlMs);
      // A kernel's tool never takes the place of a CodeMCP tool: its name must not be the name of anything the gateway advertises.
      const requestId = `l-${hex(8)}`;
      const advertised = gatewayTools(await slot(() => ask("eval.toolList", {}, requestId, signal)));
      alive(signal);
      if (advertised.some((a) => a.name === spec.name)) throw new ProtocolError("Conflict", `\`${spec.name}\` is the name of a CodeMCP tool`);
      // Read only now: another definition of this kernel may have been recorded during the wait.
      const mine = defined.get(call.kernelId) ?? new Map();
      const t = now();
      for (const [n, d] of mine) if (d.expiresAt <= t) mine.delete(n);
      if (!mine.has(spec.name) && mine.size >= limits.maxKernelTools) throw new ProtocolError("RateLimited", `a kernel may define at most ${limits.maxKernelTools} tools`);
      const key = `${call.kernelId}\u0000${spec.name}`;
      const version = (versions.get(key) ?? 0) + 1;
      versions.set(key, version);
      const owner: DefinedTool["owner"] = { principal: call.env.callerId, ...(call.env.agentId !== undefined ? { agentId: call.env.agentId } : {}), ...(call.env.attemptGeneration !== undefined ? { attempt: call.env.attemptGeneration } : {}) };
      mine.set(spec.name, { name: spec.name, description: spec.description, version, owner, registeredAt: t, expiresAt: t + ttl, parameters: spec.parameters });
      defined.set(call.kernelId, mine);
      return { version, expiresAt: t + ttl };
    };

    const toolUnregister: CellBridge["toolUnregister"] = async (name, signal) => {
      alive(signal);
      defined.get(call.kernelId)?.delete(name);
    };

    return { toolCall, toolList, toolRegister, toolUnregister };
  }

  return {
    limits,
    forCell,
    revoke(kernelId) {
      lives.get(kernelId)?.abort();
      lives.delete(kernelId);
      defined.delete(kernelId);
      for (const k of [...versions.keys()]) if (k.startsWith(`${kernelId}\u0000`)) versions.delete(k);
    },
    definedTools(kernelId) {
      const t = now();
      return [...(defined.get(kernelId)?.values() ?? [])].filter((d) => d.expiresAt > t).map((d) => ({ name: d.name, description: d.description, version: d.version, owner: d.owner, registeredAt: d.registeredAt, expiresAt: d.expiresAt }));
    },
  };
}

/** The gateway's `eval.toolList` answer as plain entries (anything malformed is left out, never guessed). */
function gatewayTools(payload: Record<string, unknown>): BridgeToolInfo[] {
  const list = payload["tools"];
  if (!Array.isArray(list)) return [];
  const out: BridgeToolInfo[] = [];
  for (const t of list) {
    if (!isObject(t) || typeof t["name"] !== "string" || !GATEWAY_TOOL_NAME.test(t["name"]) || typeof t["category"] !== "string") continue;
    const schema = t["inputSchema"];
    out.push({
      name: t["name"],
      ...(typeof t["title"] === "string" ? { title: t["title"].slice(0, 120) } : {}),
      description: (typeof t["description"] === "string" ? t["description"] : "").slice(0, 600),
      category: t["category"],
      ...(isObject(schema) && JSON.stringify(schema).length <= 16 * 1024 ? { inputSchema: schema } : {}),
    });
  }
  return out;
}

/** Keeps a complete answer as an artifact only the caller can read; its id, or undefined when it could not be stored. */
async function store(payload: Record<string, unknown>, call: BridgeCall): Promise<string | undefined> {
  const w = call.artifacts?.writer(call.env, "eval-tool", 0);
  if (!w) return undefined;
  w.write(JSON.stringify(payload));
  await w.end();
  const info = w.describe();
  return info && info.state !== "failed" ? info.id : undefined;
}

/** Of a failed tool's own text, what its error carries (a kernel receives at most 2000 characters of an error). */
const FAILED_TEXT_CHARS = 1500;

/** The error of a tool that answered with `isError`. An answer that says more than the message holds is stored whole. */
async function failed(tool: string, payload: Record<string, unknown>, call: BridgeCall): Promise<ToolFailedError> {
  const blocks = Array.isArray(payload["content"]) ? (payload["content"] as unknown[]).filter(isObject) : [];
  const texts = blocks.flatMap((b) => (b["type"] === "text" && typeof b["text"] === "string" ? [b["text"]] : []));
  const text = texts.join("\n").trim();
  const whole = text.length <= FAILED_TEXT_CHARS && texts.length === blocks.length && !isObject(payload["structuredContent"]);
  const id = whole ? undefined : await store(payload, call);
  const head = text.length > FAILED_TEXT_CHARS ? `${text.slice(0, FAILED_TEXT_CHARS)}\n[...]` : text;
  return new ToolFailedError(`${tool} reported an error: ${head || "(it gave no text)"}${id !== undefined ? `\n[read the complete answer with artifact_read ${id}]` : ""}`);
}

/**
 * The gateway's answer as what a cell receives: text and structured data within one limit, images within their own. An answer over
 * either is stored whole as an owner-scoped artifact and the cell gets what fits and its id (never a silently cut result).
 */
async function shape(payload: Record<string, unknown>, call: BridgeCall, limits: typeof BRIDGE_LIMITS): Promise<BridgeResult> {
  const blocks = Array.isArray(payload["content"]) ? (payload["content"] as unknown[]) : [];
  const structured = isObject(payload["structuredContent"]) ? payload["structuredContent"] : undefined;
  const texts: string[] = [];
  const images: BridgeResult["images"] = [];
  const kept: unknown[] = [];
  let imageBytes = 0;
  let dropped = 0;
  for (const b of blocks) {
    if (!isObject(b)) continue;
    if (b["type"] === "text" && typeof b["text"] === "string") {
      texts.push(b["text"]);
      kept.push({ type: "text", text: b["text"] });
    } else if (b["type"] === "image" && typeof b["data"] === "string") {
      const mime = typeof b["mimeType"] === "string" ? b["mimeType"].slice(0, 100) : "application/octet-stream";
      if (images.length >= limits.maxImages || imageBytes + b["data"].length > limits.maxImageBytes) {
        dropped++;
        continue;
      }
      imageBytes += b["data"].length;
      images.push({ mime, data: b["data"] });
      kept.push({ type: "image", mimeType: mime, data: b["data"] });
    }
  }
  const text = texts.join("\n");
  const inline = Buffer.byteLength(JSON.stringify({ texts, structured }), "utf8") <= limits.maxResultBytes;
  if (inline && dropped === 0) return { content: kept, ...(structured ? { structured } : {}), text, images };
  // Too much for a cell: the complete answer goes to an artifact only the caller can read; the cell gets what fits and the id.
  const artifactId = await store(payload, call);
  const head = !inline && text.length > 8192 ? `${text.slice(0, 8192)}\n[...]` : text;
  const over = [...(inline ? [] : ["the result is larger than a cell receives inline"]), ...(dropped > 0 ? [`${dropped} image(s) were left out`] : [])].join("; ");
  const note = artifactId !== undefined ? `[${over}; read all of it with artifact_read ${artifactId}]` : `[${over}; the rest could not be stored, ask for less of it]`;
  const said = `${head}\n${note}`;
  return { content: [{ type: "text", text: said }, ...images.map((i) => ({ type: "image", mimeType: i.mime, data: i.data }))], ...(inline && structured ? { structured } : {}), text: said, images, truncated: true, ...(artifactId !== undefined ? { artifactId } : {}) };
}
