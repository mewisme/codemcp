// Plans and memory of a multi-root window: the workspace's and those of each open folder's own store (the ones an agent
// wrote with `project`). This wraps the user's `plans.call` and `memory.call` so every reader and every action reaches the
// store that holds the entry; nothing else changes. A folder that is no longer open is refused, never looked up elsewhere.
import { ProtocolError } from "@codemcp/protocol";
import { projectPlanNote, workspaceIdentityHash } from "../workspace/plans.js";
import { isPlanId } from "./plans.js";

export interface PlanProject {
  id: string;
  identity: string;
  name: string;
}

type Host = (method: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;

const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});

export function projectStoreHost(host: Host, workspace: () => string | undefined, projects: () => readonly PlanProject[]): Host {
  /** The store each plan was last found in (a plan never moves between stores). */
  const owners = new Map<string, string>();

  const locate = async (identity: string, planId: string, open: readonly PlanProject[]): Promise<PlanProject | undefined> => {
    const known = owners.get(planId);
    if (known !== undefined) {
      if (known === identity) return undefined;
      const project = open.find((p) => p.identity === known);
      if (!project) throw new ProtocolError("WorkspaceChanged", "the folder of this plan is no longer open");
      return project;
    }
    for (const store of [identity, ...open.map((p) => p.identity)]) {
      try {
        await host("plans.call", { identity: store, method: "status", args: { planId } });
      } catch (e) {
        if (e instanceof ProtocolError && e.code === "InvalidRequest") continue;
        throw e;
      }
      owners.set(planId, store);
      return open.find((p) => p.identity === store);
    }
    return undefined; // the workspace store answers that there is no such plan
  };

  /**
   * `memory.call`: `list` adds every open folder's memories, each naming its folder and store. Any other call names that
   * store in `project`, which must still be open and belong to the workspace the caller read it in.
   */
  const memory = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const { project, ...rest } = payload;
    if (project !== undefined) {
      const open = rest["identity"] === workspace() ? projects().find((p) => p.identity === project) : undefined;
      if (!open) throw new ProtocolError("WorkspaceChanged", "the folder of this memory is no longer open");
      return host("memory.call", { ...rest, identity: open.identity });
    }
    const out = await host("memory.call", rest);
    if (rest["method"] !== "list" || rest["identity"] !== workspace() || !Array.isArray(out["memories"])) return out;
    const own = await Promise.all(projects().map(async (p) => {
      const found = (await host("memory.call", { ...rest, identity: p.identity }))["memories"];
      return Array.isArray(found) ? (found as unknown[]).map((m) => ({ ...rec(m), project: p.name, store: p.identity })) : [];
    }));
    return own.length === 0 ? out : { ...out, memories: [...(out["memories"] as unknown[]), ...own.flat()] };
  };

  return async (method, payload) => {
    if (method === "memory.call") return memory(payload);
    const identity = payload["identity"];
    if (method !== "plans.call" || typeof identity !== "string" || identity !== workspace()) return host(method, payload);
    const open = projects();
    const args = rec(payload["args"]);
    if (payload["method"] === "list") {
      const lists = await Promise.all([undefined, ...open].map(async (project) => {
        const store = project?.identity ?? identity;
        const out = await host(method, { ...payload, identity: store });
        const plans = Array.isArray(out["plans"]) ? (out["plans"] as unknown[]).map(rec) : undefined;
        for (const p of plans ?? []) if (isPlanId(p["planId"])) owners.set(p["planId"], store);
        return { out, plans: plans && project ? plans.map((p) => ({ ...p, project: project.name })) : plans };
      }));
      // An unreadable workspace answer stays unreadable for the caller to report.
      const first = lists[0]!;
      return first.plans === undefined ? first.out : { ...first.out, plans: lists.flatMap((l) => l.plans ?? []) };
    }
    const planId = args["planId"];
    if (!isPlanId(planId)) return host(method, payload);
    const project = await locate(identity, planId, open);
    if (!project) return host(method, payload);
    const own = payload["method"] === "implement_prompt" ? { ...args, identity: workspaceIdentityHash(project.identity) } : args;
    const out = await host(method, { ...payload, identity: project.identity, args: own });
    if (typeof out["prompt"] === "string") return { ...out, prompt: `${out["prompt"]}${projectPlanNote(project.id)}` };
    return typeof out["plan"] === "object" && out["plan"] !== null ? { ...out, plan: { ...rec(out["plan"]), project: project.name } } : out;
  };
}
