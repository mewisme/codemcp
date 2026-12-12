// Checks of what a page asked for, against live state, before anything runs. A button carries an id; the host acts on it only
// if that thing still exists right now, so a stale page can never reach something that is gone or something it never listed.
import type { UiState } from "../models.js";
import { isManagedAgentId } from "../managed.js";
import { GRANT_ID, isAuthMode, PAGE_SIZE } from "../oauth.js";
import { isModeId, type ActionSpec, type TargetKind } from "./actions.js";
import { isConnTab } from "./connections-page.js";
import { isAuthTab } from "./oauth-page.js";
import { OP_KIND_FILTERS, OP_STATE_FILTERS } from "./pages-core.js";
import type { ViewState } from "./pages.js";

export const AGENT_FILTERS = ["all", "needs", "active", "blocked", "finished"] as const;

/** Whether `target` names a thing of this kind that exists in the current state. */
export function knownTarget(kind: TargetKind, command: string, target: string, st: UiState): boolean {
  switch (kind) {
    case "agent": return st.agents?.some((a) => a.agentId === target) === true;
    case "provider": return st.providers?.some((p) => p.id === target) === true || (command === "codemcp.provider.login" && st.agents?.some((a) => a.provider === target) === true);
    case "operation": return [...(st.operations?.items ?? []), ...(st.operations?.blockers ?? [])].some((o) => o.id === target);
    case "change": return st.changes?.recent.some((r) => r.files.some((f) => `${f.root}:${f.path}` === target)) === true;
    case "mode": return isModeId(target);
    case "authMode": return isAuthMode(target);
    case "grant": return GRANT_ID.test(target) && st.oauthGrants?.grants.some((g) => g.id === target) === true;
    case "asset": return st.runtimes?.assets.some((a) => a.id === target) === true;
    case "kernel": return st.runtimes?.kernels.some((k) => k.kernelId === target) === true;
    case "log": return st.logs?.logs.some((l) => l.id === target) === true;
    case "tracePayload": {
      const [span, kind] = target.split(":");
      const t = st.trace;
      return t !== undefined && (kind === "input" || kind === "output" || kind === "error") && (t.detail?.call.spanId === span || t.rows.some((r) => r.spanId === span));
    }
    case "managedAgent": return isManagedAgentId(target) && (st.managedAgents?.agents.some((a) => a.id === target) === true || st.managedDetail?.id === target);
  }
}

/** The page state after an in-page action, or undefined when the target is not valid (nothing changes then). */
export function applyUi(ui: Extract<ActionSpec, { kind: "ui" }>["ui"], target: string | undefined, st: UiState, view: ViewState): ViewState | undefined {
  if (!target) return undefined;
  switch (ui) {
    case "select-agent": return st.agents?.some((a) => a.agentId === target) ? { ...view, selectedAgent: target } : undefined;
    case "filter-agents": return (AGENT_FILTERS as readonly string[]).includes(target) ? { ...view, agentFilter: target as ViewState["agentFilter"] } : undefined;
    case "select-operation": return st.operations?.items.some((o) => o.id === target) ? { ...view, selectedOperation: view.selectedOperation === target ? undefined : target } : undefined;
    case "filter-operation-kind": return (OP_KIND_FILTERS as readonly string[]).includes(target) ? { ...view, opKind: target } : undefined;
    case "filter-operation-state": return (OP_STATE_FILTERS as readonly string[]).includes(target) ? { ...view, opState: target as ViewState["opState"] } : undefined;
    case "oauth-page": {
      const page = st.oauthGrants;
      if (!page || (target !== "next" && target !== "prev")) return undefined;
      const offset = target === "next" ? page.offset + PAGE_SIZE : Math.max(0, page.offset - PAGE_SIZE);
      return (target === "next" ? offset < page.total : page.offset > 0) ? { ...view, oauthOffset: offset } : undefined;
    }
    case "select-managed": return isManagedAgentId(target) && st.managedAgents?.agents.some((a) => a.id === target) === true ? { ...view, selectedManaged: view.selectedManaged === target ? undefined : target } : undefined;
    case "auth-tab": return isAuthTab(target) ? { ...view, authTab: target } : undefined;
    case "connections-tab": return isConnTab(target) ? { ...view, connTab: target } : undefined;
    // The trace explorer acts on the live feed, not on page state: the Control Center handles these before it gets here.
    case "filter-activity":
    case "select-trace":
    case "trace-tab":
    case "trace-status":
    case "trace-scope":
    case "trace-live":
    case "trace-more": return undefined;
  }
}
