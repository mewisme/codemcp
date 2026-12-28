// A LABELLED DOUBLE of the gateway's subagent tools, at the one place the host cannot reach: the gateway. It implements the tool contract
// of `subagent_start`, `subagent_get`, `subagent_wait`, `subagent_cancel` and `subagent_capacity` (run views and details, a wait that
// answers when ANY named run has ended, one refusal for unknown ids) with scripted runs that "work" for a while and then end. The real
// gateway side is tested in the gateway's own suite; what is under test here is the kernels' preludes and the broker.
import { ProtocolError } from "@codemcp/protocol";
import type { GatewayDouble } from "./eval-real.js";

export interface RunScript {
  /** How long the run works before it ends. */
  workMs?: number;
  /** The final state (default `completed`). */
  end?: "completed" | "failed" | "interrupted" | "unknown";
  reason?: string;
  /** More about the reason. */
  detail?: string;
  /** The text it reports; null: it ends without a result. */
  result?: string | null;
  /** An answer about several runs has no room for its result. */
  omitted?: boolean;
}

export interface FakeSubagentsOptions {
  /** Whether runs can start at all; false makes `subagent_start` and `subagent_capacity` say why. */
  ready?: boolean;
  /** How many runs the double reports it runs at once. */
  maxRunning?: number;
  /** The owner's scope ceiling: a start asking for more is refused. */
  ceiling?: string[];
  script?: (task: string) => RunScript;
  /** `subagent_start` never answers (the person's approval cannot be serviced). */
  hangStart?: boolean;
}

interface Run {
  id: string;
  title: string | null;
  state: string;
  reason: string | null;
  detail: string | null;
  omitted: boolean;
  result: string | null;
  timer?: NodeJS.Timeout;
  waiters: Set<() => void>;
}

export interface FakeSubagents {
  runs: Run[];
  /** The arguments of every `subagent_start` call. */
  starts: Record<string, unknown>[];
  /** The arguments of every `subagent_wait` call. */
  waits: { runIds: string[]; timeoutMs: number }[];
  cancelled: string[];
  /** Cancellations of in-flight tool calls the host forwarded (`eval.toolCancel`). */
  toolCancels: number;
  maxWorking: number;
  /** Forgets a run, as the gateway does after a restart. */
  forget(id: string): void;
}

const TOOLS = ["subagent_start", "subagent_get", "subagent_wait", "subagent_cancel", "subagent_capacity", "read_file"];
const active = (r: Run): boolean => r.state === "running";
const out = (text: string, structured: Record<string, unknown>): Record<string, unknown> => ({ content: [{ type: "text", text }], structuredContent: structured });

export function fakeSubagents(gw: GatewayDouble, o: FakeSubagentsOptions = {}): FakeSubagents {
  const ready = o.ready ?? true;
  const ceiling = o.ceiling ?? ["read", "write", "execute", "network"];
  const fake: FakeSubagents = { runs: [], starts: [], waits: [], cancelled: [], toolCancels: 0, maxWorking: 0, forget: (id) => void (fake.runs = fake.runs.filter((r) => r.id !== id)) };
  const view = (r: Run): Record<string, unknown> => ({ runId: r.id, title: r.title, state: r.state, reason: r.reason, detail: r.detail, progress: null, route: null, usage: { requests: 1 } });
  const detail = (r: Run): Record<string, unknown> => ({ ...view(r), result: r.result === null ? null : { text: r.result, truncated: false }, events: [] });
  const among = (r: Run, n: number): Record<string, unknown> => (n > 1 && r.omitted && !active(r) ? { ...detail(r), result: null, resultOmitted: true } : detail(r));
  const settle = (r: Run, state: string, reason: string | null, result: string | null): void => {
    if (!active(r)) return;
    clearTimeout(r.timer);
    Object.assign(r, { state, reason, result });
    for (const w of [...r.waiters]) w();
  };
  const find = (id: unknown): Run => {
    const r = fake.runs.find((x) => x.id === id);
    if (!r) throw new ProtocolError("InvalidRequest", "unknown subagent run");
    return r;
  };
  gw.handler = async (method, payload) => {
    if (method === "eval.toolCancel") {
      fake.toolCancels++;
      return { cancelled: true };
    }
    if (method === "eval.toolList") return { tools: TOOLS.map((name) => ({ name, category: name === "subagent_start" || name === "subagent_cancel" ? "control" : "read", description: `${name} (double)` })) };
    const args = (payload["args"] ?? {}) as Record<string, unknown>;
    switch (String(payload["tool"])) {
      case "subagent_capacity":
        return out("capacity", { ready, reason: ready ? null : "subagents are off", running: fake.runs.filter(active).length, maxRunning: o.maxRunning ?? 2, queued: 0, maxQueued: 16 });
      case "subagent_start": {
        fake.starts.push(args);
        if (o.hangStart) return new Promise<never>(() => undefined);
        if (!ready) throw new ProtocolError("UnsupportedCapability", "subagents are off: turn them on in the CodeMCP Control Center");
        const scopes = (args["scopes"] as string[] | undefined) ?? ["read"];
        if (scopes.some((s) => !ceiling.includes(s))) throw new ProtocolError("InvalidRequest", "a requested scope is above the owner's ceiling");
        const task = String(args["task"]);
        const script = o.script?.(task) ?? {};
        const r: Run = { id: `run-${fake.starts.length}`, title: (args["title"] as string | undefined) ?? null, state: "running", reason: null, detail: null, omitted: script.omitted ?? false, result: null, waiters: new Set() };
        fake.runs.push(r);
        fake.maxWorking = Math.max(fake.maxWorking, fake.runs.filter(active).length);
        r.timer = setTimeout(() => { r.detail = script.detail ?? null; settle(r, script.end ?? "completed", script.reason ?? null, script.result === undefined ? `done: ${task}` : script.result); }, script.workMs ?? 100);
        r.timer.unref();
        return out(`Started ${r.id}`, view(r));
      }
      case "subagent_get":
        return out("run", detail(find(args["runId"])));
      case "subagent_wait": {
        const ids = args["runIds"] as string[];
        const timeoutMs = args["timeoutMs"] as number;
        fake.waits.push({ runIds: ids, timeoutMs });
        if (ids.length < 1 || ids.length > 8 || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60_000) throw new ProtocolError("InvalidRequest", "arguments out of range");
        const runs = ids.map(find);
        if (runs.every(active))
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, timeoutMs).unref();
            const wake = (): void => {
              clearTimeout(timer);
              for (const r of runs) r.waiters.delete(wake);
              resolve();
            };
            for (const r of runs) r.waiters.add(wake);
          });
        return out("runs", { runs: runs.map((r) => among(r, runs.length)), timedOut: runs.every(active) });
      }
      case "subagent_cancel": {
        const r = find(args["runId"]);
        fake.cancelled.push(r.id);
        settle(r, "cancelled", "cancelled", null);
        return out("cancelled", view(r));
      }
      default:
        throw new ProtocolError("InvalidRequest", "unknown tool");
    }
  };
  return fake;
}
