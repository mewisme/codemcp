// A LABELLED DOUBLE of the managed-agent backend, at the one place the host cannot reach: the gateway. It implements the real tool
// contract of `agent_spawn`, `agent_get`, `agent_poll`, `agent_cancel`, `agent_send`, `agent_fanout` (the shapes the gateway returns:
// structuredContent.agentId/state/status/summary/result/attemptExited, capacity.available/effectiveParallel...) with scripted agents
// that "work" for a while and then report a result. The real gateway side (scopes, ownership, caps, cleanup) is tested in the
// gateway's own suite (crates/gateway/tests/eval_bridge.rs); what is under test here is the kernels' preludes and the broker.
import { ProtocolError } from "@codemcp/protocol";
import type { GatewayDouble } from "./eval-real.js";

export interface AgentScript {
  /** How long the agent works before it reports. */
  workMs?: number;
  /** The final state (default `completed`). */
  end?: "completed" | "failed";
  /** The text it reports. */
  result?: string;
}

export interface FakeAgentsOptions {
  /** Whether managed agents can start at all; false makes `agent_spawn` and `agent_fanout` say why. */
  available?: boolean;
  /** What the double reports as the backend's parallel capacity. */
  parallel?: number;
  /** The categories of the calling credential: a spawn asking for more is refused. */
  ceiling?: string[];
  /** Decides the script of the n-th agent (by the prompt text). */
  script?: (prompt: string, n: number) => AgentScript;
  /** `agent_spawn` never answers (the person's approval cannot be serviced). */
  hangSpawn?: boolean;
}

interface Agent {
  id: string;
  prompt: string;
  scopes: string[];
  state: string;
  summary?: string;
  result?: string;
  cancelledAt?: number;
  timer?: NodeJS.Timeout;
  waiters: (() => void)[];
}

const FINAL_NOT = new Set(["queued", "starting", "working", "fencing", "backoff"]);

export interface FakeAgents {
  agents: Agent[];
  /** `agent_spawn` calls seen, with their arguments. */
  spawns: Record<string, unknown>[];
  cancelled: string[];
  /** Cancellations of in-flight tool calls the host forwarded (`eval.toolCancel`). */
  toolCancels: number;
  maxWorking: number;
  working(): number;
  stop(): void;
}

const out = (text: string, structured: Record<string, unknown>): Record<string, unknown> => ({ content: [{ type: "text", text }], structuredContent: structured });

export function fakeAgents(gw: GatewayDouble, o: FakeAgentsOptions = {}): FakeAgents {
  const available = o.available ?? true;
  const ceiling = o.ceiling ?? ["read", "write", "execute", "network"];
  const fake: FakeAgents = { agents: [], spawns: [], cancelled: [], toolCancels: 0, maxWorking: 0, working: () => fake.agents.filter((a) => FINAL_NOT.has(a.state)).length, stop: () => fake.agents.forEach((a) => clearTimeout(a.timer)) };
  const view = (a: Agent): Record<string, unknown> => ({ id: a.id, agentId: a.id, state: a.state, status: a.result !== undefined ? (a.state === "completed" ? "completed" : a.state) : a.state, ...(a.summary !== undefined ? { summary: a.summary } : {}), turn: 1, revision: 1, ...(a.result !== undefined ? { result: { status: a.state === "completed" ? "completed" : "blocked", summary: a.summary, resultMarkdown: a.result, provenance: "child-attested" } } : {}) });
  const settle = (a: Agent, state: string, result?: string): void => {
    if (!FINAL_NOT.has(a.state)) return;
    a.state = state;
    if (result !== undefined) {
      a.result = result;
      a.summary = result.slice(0, 40);
    }
    for (const w of a.waiters.splice(0)) w();
  };
  const find = (id: unknown): Agent => {
    const a = fake.agents.find((x) => x.id === id);
    if (!a) throw new ProtocolError("InvalidRequest", "no such agent");
    return a;
  };
  gw.handler = async (method, payload) => {
    if (method === "eval.toolCancel") {
      fake.toolCancels++;
      return { cancelled: true };
    }
    if (method === "eval.toolList") return { tools: ["agent_spawn", "agent_get", "agent_poll", "agent_send", "agent_cancel", "agent_fanout", "read_file"].map((name) => ({ name, category: name === "agent_spawn" ? "control" : "read", description: `${name} (double)` })) };
    const tool = String(payload["tool"]);
    const args = (payload["args"] ?? {}) as Record<string, unknown>;
    switch (tool) {
      case "agent_fanout":
        return out("fanout", { capacity: { available, unavailableBecause: available ? [] : ["managed agents are off"], effectiveParallel: available ? (o.parallel ?? 2) : 0, freeNow: available ? (o.parallel ?? 2) : 0 } });
      case "agent_spawn": {
        fake.spawns.push(args);
        if (o.hangSpawn) return new Promise<never>(() => undefined);
        if (!available) throw new ProtocolError("UnsupportedCapability", "managed ChatGPT Web agents are off: enable them in CodeMCP Settings > Managed agents");
        const scopes = (args["scopes"] as string[] | undefined) ?? ["read"];
        if (scopes.some((s) => !ceiling.includes(s))) throw new ProtocolError("InvalidRequest", "a requested scope is outside your own scopes");
        const n = fake.agents.length;
        const prompt = String(args["prompt"]);
        const script = o.script?.(prompt, n) ?? {};
        const a: Agent = { id: `magent-${n + 1}`, prompt, scopes, state: "working", waiters: [] };
        fake.agents.push(a);
        fake.maxWorking = Math.max(fake.maxWorking, fake.agents.filter((x) => FINAL_NOT.has(x.state)).length);
        a.timer = setTimeout(() => settle(a, script.end ?? "completed", script.result ?? `done: ${prompt}`), script.workMs ?? 100);
        a.timer.unref();
        return out(`Started ${a.id}`, { ...view(a), created: true });
      }
      case "agent_get":
        return out("agent", view(find(args["agentId"])));
      case "agent_poll": {
        const a = find((args["agentIds"] as unknown[])[0]);
        if (FINAL_NOT.has(a.state)) await new Promise<void>((resolve) => { a.waiters.push(resolve); setTimeout(resolve, Number(args["timeoutMs"] ?? 25_000)).unref(); });
        return out("agent", { agents: [view(a)] });
      }
      case "agent_cancel": {
        const a = find(args["agentId"]);
        fake.cancelled.push(a.id);
        clearTimeout(a.timer);
        settle(a, "cancelled");
        return out("cancelled", { ...view(a), attemptExited: true });
      }
      case "agent_send": {
        const a = find(args["agentId"]);
        return out("sent", view(a));
      }
      default:
        throw new ProtocolError("InvalidRequest", "unknown tool");
    }
  };
  return fake;
}
