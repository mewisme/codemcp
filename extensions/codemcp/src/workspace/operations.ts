import { ProtocolError, type ExecutionEnvelope } from "@codemcp/protocol";
import type { ToolCtx } from "./catalog.js";
import type { ToolResult } from "./files.js";
import { proofOf, type ProcessRecord } from "./processes.js";
import { maskSecrets, secretValues } from "./redact.js";
import { setTimeout as sleep } from "node:timers/promises";
import type { AssetOperation } from "./assets/index.js";

/** The caller id of the trusted local UI; the gateway uses it for these internal tools and for nothing else. */
export const OPERATIONS_CALLER = "ui-operations";

type Args = Record<string, unknown>;
type ResourceKind = "process" | "test" | "debug" | "eval_kernel" | "eval_cell" | "asset";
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
  /**
   * What is known about the end of the tree behind this resource, when the host can say: `gone` (demonstrated), `survivors`
   * (some remain) or `unknown` (not verified, or still running). Absent for kinds that keep no process tree of their own.
   * Anything but `gone` on a resource that is not running keeps it listed and blocking.
   */
  proof?: "gone" | "survivors" | "unknown";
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
  if (r.state !== "running" && proofOf(r) !== "gone") return "unknown";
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
    proof: proofOf(r),
    summary: summarize(r.command),
    parentId: r.parentId,
    owner: "mcp",
    // A record whose end is not proven can be stopped (checked) again.
    cancellable: running || proofOf(r) !== "gone",
    terminable: running || proofOf(r) !== "gone",
    ...(() => {
      const a = r.spill?.describe();
      return a ? { output: { bytes: a.bytes, complete: a.complete, capped: a.capped, state: a.state } } : {};
    })(),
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
  if (c.eval) resources.push(...c.eval.resources(g));
  if (c.assets) resources.push(...c.assets.operations().map((o) => assetResource(o, g)));
  return done({ resources });
}

/**
 * `operations_end`: ends everything a caller has running because its access, or its subagent run, ended. The caller is named
 * exactly (`caller`) or by the start of its id (`callerPrefix`), a run by `agentId`. With `keepProcesses` the processes and test
 * runs go on: they are the caller's, who can list and stop them, while nobody can reach the shells and kernels of an ended run.
 * Internal and idempotent. What cannot be proven gone stays listed by `operations_snapshot`.
 */
export async function operationsEnd(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  guard(env);
  const { caller, callerPrefix, agentId } = a;
  const named = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  if (named(caller) === named(callerPrefix) || (agentId !== undefined && !named(agentId))) throw new ProtocolError("InvalidRequest", "exactly one of caller and callerPrefix is required");
  const g = env.activationGeneration;
  const owns = (principal: string, run: string | undefined): boolean => (named(caller) ? principal === caller : principal.startsWith(callerPrefix as string)) && (agentId === undefined || run === agentId);
  const work: Promise<unknown>[] = [];
  if (a["keepProcesses"] !== true) {
    for (const r of c.processes.listAll(g)) if (r.state === "running" && owns(r.caller, r.agentId)) work.push(c.processes.stopAny(g, r.id));
  }
  // A subagent run has no debug sessions of its own.
  if (agentId === undefined) {
    for (const s of c.debug.listAllOwned(g)) if (s.origin === "codemcp" && owns(s.caller, undefined)) work.push(c.debug.stopOwned(g, s.session.id));
  }
  if (c.shellSessions) work.push(c.shellSessions.closeWhere((k) => k.generation === g && owns(k.caller, k.agentId)));
  if (c.eval) work.push(c.eval.stopWhere((o) => o.generation === g && owns(o.principal, o.agentId)));
  const results = await Promise.allSettled(work);
  return done({ failed: results.filter((r) => r.status === "rejected").length });
}

/** `operations_stop`: stops one resource, ignoring caller ownership because the trusted UI asks. Internal and idempotent. */
export async function operationsStop(a: Args, c: ToolCtx, env: ExecutionEnvelope): Promise<ToolResult> {
  guard(env);
  const kind = a["kind"];
  const id = a["id"];
  if (typeof id !== "string" || id.length === 0) throw new ProtocolError("InvalidRequest", "id is required");
  const g = env.activationGeneration;
  // `acknowledged: true` is the person's statement that they checked, outside CodeMCP, that what an unproven record stands for
  // no longer runs. It only drops that record from the host's list; it never reports the tree as gone (`proof` stays `unknown`).
  if (a["acknowledged"] === true && (kind === "process" || kind === "test" || kind === "eval_kernel" || kind === "eval_cell")) {
    const dropped = kind === "process" || kind === "test" ? c.processes.forget(g, id) : c.eval?.forgetEnded(g, kind, id) === true;
    if (!dropped) throw new ProtocolError("InvalidRequest", "nothing unverified to reconcile for this resource");
    return done({ state: "unknown", cancel: "unknown", confirmed: false, proof: "unknown", reconciled: true });
  }
  switch (kind) {
    case "process":
    case "test": {
      const r = await c.processes.stopAny(g, id);
      if (r.kind !== kind) throw new ProtocolError("InvalidRequest", "no such process");
      // `confirmed` mirrors the proof: a process that merely stopped running, without the tree demonstrably gone, is not confirmed.
      const proof = proofOf(r);
      return done({ state: processState(r), cancel: r.cancel, confirmed: r.state !== "running" && proof === "gone", proof });
    }
    case "debug": {
      const { confirmed } = await c.debug.stopOwned(g, id);
      return done({ state: confirmed ? "cancelled" : "terminating", cancel: confirmed ? "confirmed" : "requested", confirmed, proof: confirmed ? "gone" : "unknown" });
    }
    case "eval_kernel":
    case "eval_cell": {
      if (!c.eval) throw new ProtocolError("InvalidRequest", "no such eval resource");
      const stopped = await c.eval.stopResource(g, kind, id);
      return done({ ...stopped, proof: stopped.confirmed ? "gone" : "unknown" });
    }
    case "asset": {
      const assets = c.assets;
      if (!assets || !/^asset:[a-z][a-z0-9-]{0,31}$/.test(id)) throw new ProtocolError("InvalidRequest", "no such download");
      const running = (): boolean => assets.operations().some((o) => o.id === id);
      if (!running()) return done({ state: "cancelled", cancel: "confirmed", confirmed: true, proof: "gone" });
      assets.cancel(id.slice("asset:".length));
      // The install ends on its own once it notices the cancellation: wait briefly so "confirmed" is only said when it is gone.
      for (let i = 0; i < 30 && running(); i++) await sleep(100);
      const gone = !running();
      return done({ state: gone ? "cancelled" : "terminating", cancel: gone ? "confirmed" : "requested", confirmed: gone, proof: gone ? "gone" : "unknown" });
    }
    default:
      throw new ProtocolError("InvalidRequest", "kind must be process, test, debug, eval_kernel, eval_cell or asset");
  }
}
