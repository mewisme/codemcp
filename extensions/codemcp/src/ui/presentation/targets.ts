// Checks of what a page asked for, against live state, before anything runs. A button carries an id; the host acts on it only
// if that thing still exists right now, so a stale page can never reach something that is gone or something it never listed.
import type { UiState } from "../models.js";
import { isModeId, type ActionSpec, type TargetKind } from "./actions.js";
import { OP_KIND_FILTERS, OP_STATE_FILTERS } from "./pages-core.js";
import type { ViewState } from "./pages.js";

export const AGENT_FILTERS = ["all", "needs", "active", "blocked", "finished"] as const;

/** Whether `target` names a thing of this kind that exists in the current state. */
export function knownTarget(kind: TargetKind, command: string, target: string, st: UiState): boolean {
  switch (kind) {
    case "agent": return st.agents?.some((a) => a.agentId === target) === true;
    case "provider": return st.providers?.some((p) => p.id === target) === true || (command === "codemcp.provider.login" && st.agents?.some((a) => a.provider === target) === true);
    case "operation": return [...(st.operations?.items ?? []), ...(st.operations?.blockers ?? [])].some((o) => o.id === target);
    case "mode": return isModeId(target);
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
    case "filter-activity": return undefined;
  }
}
