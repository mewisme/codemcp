import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import type { ToolResult } from "./files.js";
import type { ProcessRecord } from "./processes.js";
import { maskSecrets, secretValues } from "./redact.js";
import { setTimeout as sleep } from "node:timers/promises";
import type { AssetOperation } from "./assets/index.js";

/** The caller id of the trusted local UI; the gateway uses it for these internal tools and for nothing else. */
export const OPERATIONS_CALLER = "ui-operations";

type Args = Record<string, unknown>;
type ResourceKind = "process" | "test" | "debug" | "chat_task" | "eval_kernel" | "eval_cell" | "asset";
type CancelWire = "none" | "requested" | "signal_sent" | "confirmed" | "unknown";

/** One long-lived thing a call created, as the gateway's operations registry consumes it. */
export interface HostResource {
  kind: ResourceKind;
  id: string;
  tool: string;
  principal: string;
  generation: number;
  state: string;
  startedAt: number;
  updatedAt: number;
  cancel: CancelWire;
  summary: string;
  parentId?: string;
  owner: "mcp" | "user";
  cancellable: boolean;
  terminable: boolean;
  stopDisabledReason?: string;
  /** Size and state of the stored output (never its id or content). */
  output?: { bytes: number; complete: boolean; capped: boolean; state: string };
}

const SUMMARY_MAX = 80;

/** Control characters become spaces, secrets are masked, then the text is cut (so a token is never cut in half unmasked). */
function summarize(text: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
  return maskSecrets(flat, secretValues(process.env)).slice(0, SUMMARY_MAX);
}

function processState(r: ProcessRecord): string {
  // A process the supervisor tried to stop but could not prove gone is never reported as finished.
  if (r.state !== "running" && (r.cancel === "unknown" || (r.termination !== undefined && r.termination.outcome !== "gone"))) return "unknown";
  switch (r.state) {
    case "running": return r.cancel === "requested" || r.cancel === "signal_sent" || r.cancel === "unknown" ? "terminating" : "running";
    case "exited": return r.exitCode === 0 ? "completed" : "failed";
    case "cancelled": return "cancelled";
    case "timed_out": return "failed";
    case "unknown": return "unknown";
  }
}

/** A running install of a downloaded program (Bun) as an operation: it is CodeMCP's own work, so it never blocks Deactivate, but it can be stopped. */
function assetResource(o: AssetOperation, generation: number): HostResource {
  return {
    kind: "asset",
    id: o.id,
    tool: o.tool,
    principal: "codemcp",
    generation,
    state: o.state,
    startedAt: o.startedAt,
    updatedAt: o.updatedAt,
    cancel: o.state === "terminating" ? "requested" : "none",
    summary: summarize(o.summary),
    owner: "mcp",
    cancellable: o.state === "running",
    terminable: o.state === "running",
  };
}

function processResource(r: ProcessRecord): HostResource {
  const running = r.state === "running";
  return {
    kind: r.kind,
    id: r.id,
    tool: r.kind === "test" ? "test_run" : "process_start",
    principal: r.caller,
    generation: r.generation,
    state: processState(r),
    startedAt: r.startedAt,
    updatedAt: r.endedAt ?? r.startedAt,
    cancel: r.cancel,
    summary: summarize(r.command),
    parentId: r.parentId,
    owner: "mcp",
    cancellable: running,
    terminable: running,
    ...(() => {
      const a = r.spill?.describe();
      return a ? { output: { bytes: a.bytes, complete: a.complete, capped: a.capped, state: a.state } } : {};
    })(),
  };
}

const AGENT_PENDING = new Set(["queued"]);
const AGENT_RUNNING = new Set(["starting", "working", "awaiting_login", "needs_user_action"]);

interface AgentRow {
  agentId: string;
  provider: string;
  state: string;
  controller: string;
  generation: number;
  createdAtUnixMs: number;
  updatedAtUnixMs: number;
}

const rowOf = (v: unknown): AgentRow | undefined => {
  if (typeof v !== "object" || v === null) return undefined;
  const g = (k: string): unknown => Reflect.get(v, k);
  const [agentId, provider, state, controller, generation] = [g("agentId"), g("provider"), g("state"), g("controller"), g("generation")];
  if (typeof agentId !== "string" || typeof provider !== "string" || typeof state !== "string" || typeof controller !== "string" || typeof generation !== "number") return undefined;
  const created = g("createdAtUnixMs");
  const updated = g("updatedAtUnixMs");
  return { agentId, provider, state, controller, generation, createdAtUnixMs: typeof created === "number" ? created : 0, updatedAtUnixMs: typeof updated === "number" ? updated : 0 };
};

/** Every agent of the workspace (all principals) through the engine's editor-user listing. */
function allAgents(c: ToolCtx, env: ExecutionEnvelope): AgentRow[] | undefined {
  const h = c.agents(env.workspaceIdentity);
  if (!h) return undefined;
  try {
    h.bind(env.activationGeneration);
    const out = JSON.parse(h.call("monitor", "{}", "editor-user")) as unknown;
    const list = typeof out === "object" && out !== null ? Reflect.get(out, "agents") : undefined;
    return (Array.isArray(list) ? list : []).map(rowOf).filter((a): a is AgentRow => a !== undefined);
  } catch {
    throw new ProtocolError("Internal", "listing chat tasks failed");
  }
}

const chatState = (state: string): string => {
  if (AGENT_PENDING.has(state)) return "pending";
  if (AGENT_RUNNING.has(state)) return "running";
  if (state === "cancelled") return "cancelled";
  if (state === "uncertain") return "unknown";
  if (state === "completed" || state === "idle") return "completed";
  return "failed";
};

function chatResource(a: AgentRow): HostResource {
  return {
    kind: "chat_task",
    id: a.agentId,
    tool: "agent_spawn",
    principal: a.controller,
    generation: a.generation,
    state: chatState(a.state),
    startedAt: a.createdAtUnixMs,
    updatedAt: a.updatedAtUnixMs,
    cancel: "none",
    // Provider and state only: the prompt is never part of the summary.
    summary: summarize(`${a.provider} ${a.state}`),
    owner: "mcp",
    cancellable: true,
    terminable: true,
  };
}

const guard = (env: ExecutionEnvelope): void => {
  if (env.callerId !== OPERATIONS_CALLER) throw new ProtocolError("InvalidRequest", "this tool is internal");
};

const done = (structured: Record<string, unknown>): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured });

/** `operations_snapshot`: all long-lived resources of the current generation, for every caller. Internal. */
export async function operationsSnapshot(_a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  guard(env);
  const g = env.activationGeneration;
  const resources: HostResource[] = c.processes.listAll(g).map(processResource);
  for (const s of c.debug.listAllOwned(g)) {
    resources.push({
      kind: "debug",
      id: s.session.id,
      tool: "debug_launch",
      principal: s.caller,
      generation: g,
      state: s.stopping ? "terminating" : "running",
      startedAt: s.startedAt,
      updatedAt: s.startedAt,
      cancel: s.stopping ? "requested" : "none",
      summary: summarize(`${s.session.type} ${s.session.name}`),
      ...(s.parentId !== undefined ? { parentId: s.parentId } : {}),
      owner: s.origin === "user" ? "user" : "mcp",
      cancellable: s.terminable,
      terminable: s.terminable,
      ...(s.stopDisabledReason !== undefined ? { stopDisabledReason: s.stopDisabledReason } : {}),
    });
  }
  for (const a of allAgents(c, env) ?? []) {
    if (a.generation === g && (AGENT_PENDING.has(a.state) || AGENT_RUNNING.has(a.state))) resources.push(chatResource(a));
  }
  if (c.eval) resources.push(...c.eval.resources(g));
  if (c.assets) resources.push(...c.assets.operations().map((o) => assetResource(o, g)));
  return done({ resources });
}

/** `operations_stop`: stops one resource, ignoring caller ownership because the trusted UI asks. Internal and idempotent. */
export async function operationsStop(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  guard(env);
  const kind = a["kind"];
  const id = a["id"];
  if (typeof id !== "string" || id.length === 0) throw new ProtocolError("InvalidRequest", "id is required");
  const g = env.activationGeneration;
  switch (kind) {
    case "process":
    case "test": {
      const r = await c.processes.stopAny(g, id);
      if (r.kind !== kind) throw new ProtocolError("InvalidRequest", "no such process");
      return done({ state: processState(r), cancel: r.cancel, confirmed: r.state !== "running" });
    }
    case "debug": {
      const { confirmed } = await c.debug.stopOwned(g, id);
      return done({ state: confirmed ? "cancelled" : "terminating", cancel: confirmed ? "confirmed" : "requested", confirmed });
    }
    case "chat_task": {
      const h = c.agents(env.workspaceIdentity);
      if (!h) throw new ProtocolError("UnsupportedCapability", "agents need the native module, which is unavailable");
      const find = (): AgentRow | undefined => allAgents(c, env)?.find((x) => x.agentId === id && x.generation === g);
      const before = find();
      if (!before) throw new ProtocolError("InvalidRequest", "no such chat task");
      if (AGENT_PENDING.has(before.state) || AGENT_RUNNING.has(before.state)) {
        try {
          h.call("cancel", JSON.stringify({ agentId: id }), before.controller);
        } catch {
          throw new ProtocolError("Internal", "cancelling the chat task failed");
        }
      }
      const after = find() ?? before;
      const terminal = !(AGENT_PENDING.has(after.state) || AGENT_RUNNING.has(after.state));
      return done({ state: terminal ? chatState(after.state) : "terminating", cancel: terminal ? "confirmed" : "requested", confirmed: terminal });
    }
    case "eval_kernel":
    case "eval_cell": {
      if (!c.eval) throw new ProtocolError("InvalidRequest", "no such eval resource");
      return done({ ...(await c.eval.stopResource(g, kind, id)) });
    }
    case "asset": {
      const assets = c.assets;
      if (!assets || !/^asset:[a-z][a-z0-9-]{0,31}$/.test(id)) throw new ProtocolError("InvalidRequest", "no such download");
      const running = (): boolean => assets.operations().some((o) => o.id === id);
      if (!running()) return done({ state: "cancelled", cancel: "confirmed", confirmed: true });
      assets.cancel(id.slice("asset:".length));
      // The install ends on its own once it notices the cancellation: wait briefly so "confirmed" is only said when it is gone.
      for (let i = 0; i < 30 && running(); i++) await sleep(100);
      const gone = !running();
      return done({ state: gone ? "cancelled" : "terminating", cancel: gone ? "confirmed" : "requested", confirmed: gone });
    }
    default:
      throw new ProtocolError("InvalidRequest", "kind must be process, test, debug, chat_task, eval_kernel, eval_cell or asset");
  }
}
