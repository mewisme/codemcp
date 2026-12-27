import { createHash } from "node:crypto";
import { ProtocolError } from "@codemcp/protocol";

/** One workspace's private work-plan database (the NAPI PlanStore). */
export interface PlanHandle {
  call(method: string, argsJson: string, principal: string): string;
  close(): void;
}

/** Who a store call acts for: MCP tools are always `assistant`; the Control Center bridge is `user`. */
export type PlanActor = "assistant" | "user";

/** Opens the plan database of a workspace identity; undefined when the native module is unavailable. */
export type PlanOpener = (identity: string) => PlanHandle | undefined;

/** Turns the store's `{code,message}` JSON error into a protocol error; anything else is an opaque internal failure. */
export function planError(e: unknown): ProtocolError {
  if (e instanceof ProtocolError) return e;
  try {
    const p = JSON.parse(e instanceof Error ? e.message : "") as { code?: string; message?: string };
    if (typeof p.code === "string" && typeof p.message === "string") return new ProtocolError(p.code as ProtocolError["code"], p.message);
  } catch {
    /* not a native JSON error */
  }
  return new ProtocolError("Internal", "plan operation failed");
}

/** The handle of a workspace's plan store, or the standard capability error. */
export function requirePlans(open: PlanOpener | undefined, identity: string): PlanHandle {
  const h = open?.(identity);
  if (!h) throw new ProtocolError("UnsupportedCapability", "work plans need the native module, which is unavailable");
  return h;
}

/**
 * Calls one store method. The actor is injected last, so a caller-supplied `_actor` can never survive; the store enforces
 * which methods each actor may use.
 */
export function callPlan(handle: PlanHandle, method: string, args: Record<string, unknown>, principal: string, actor: PlanActor): Record<string, unknown> {
  const payload = { ...args, _actor: actor };
  try {
    return JSON.parse(handle.call(method, JSON.stringify(payload), principal)) as Record<string, unknown>;
  } catch (e) {
    throw planError(e);
  }
}

/** What a hand-off prompt adds for a plan in a folder's own store. */
export function projectPlanNote(projectId: string): string {
  return `\nThis is a project plan: pass project "${projectId}" to every plan_* call and read it with plan_read (resource_read reads the workspace plans only).\n`;
}

/** Short stable label of a workspace identity (12 hex of its SHA-256), shown to people and pinned in hand-off prompts. */
export function workspaceIdentityHash(identity: string): string {
  return createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 12);
}
