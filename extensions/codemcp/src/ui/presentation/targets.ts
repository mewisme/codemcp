// Checks of what a page asked for, against live state, before anything runs. A button carries an id; the host acts on it only
// if that thing still exists right now, so a stale page can never reach something that is gone or something it never listed.
import type { UiState } from "../models.js";
import { isBackendId, isEndpointId } from "../backends.js";
import { isManagedAgentId } from "../managed.js";
import { CLIENT_ID, GRANT_ID, PAGE_SIZE } from "../oauth.js";
import { isModeId, type ActionSpec, type TargetKind } from "./actions.js";
import { isBackendsTab } from "./backends-page.js";
import { applyEndpointsNav } from "./endpoints-page.js";
import { isBrowserTab } from "./browser-page.js";
import { grantRef, PROFILE_ID, SESSION_ID, TAB_ID } from "../browser-hub.js";
import { isConnTab } from "./connections-page.js";
import { isAuthTab } from "./oauth-page.js";
import { activityTypeFor, isTelegramTab } from "./telegram-page.js";
import { isPlanTab } from "./plans-page.js";
import { applyCapControl, definitionTab, isCapTab } from "./capabilities-page.js";
import { bundleKey, callerKey, findDefinition, findServer } from "../capabilities-model.js";
import { actionWire } from "../whats-new.js";
import { COMMENT_ID, ITEM_ID, SESSION_HANDLE, isPlanId } from "../plans.js";
import { isBotLanguage, isLevel, isMode, isRole, USER_ID } from "../telegram.js";
import { OP_KIND_FILTERS, OP_STATE_FILTERS, isOpTab } from "./pages-core.js";
import { isRuntimeTab } from "./runtimes-page.js";
import type { ViewState } from "./pages.js";
import { changeKey, changeWire, clientWire, modelWire } from "./wire-ids.js";

/** `userId:thing` targets of the Telegram page: split at the first colon. */
const pair = (t: string): [string, string] | undefined => { const i = t.indexOf(":"); return i > 0 ? [t.slice(0, i), t.slice(i + 1)] : undefined; };
const hasAccount = (st: UiState, id: string): boolean => USER_ID.test(id) && st.telegramAccounts?.some((a) => a.userId === id) === true;
const notifies = (st: UiState, id: string): boolean => USER_ID.test(id) && st.telegramNotifications?.accounts.some((a) => a.userId === id) === true;

export const AGENT_FILTERS = ["all", "needs", "active", "blocked", "finished"] as const;

/** The argument the command of a button gets, or undefined when `target` names nothing that exists now. */
export function targetArg(kind: TargetKind, command: string, target: string, st: UiState): string | undefined {
  switch (kind) {
    case "change": {
      for (const r of st.changes?.recent ?? []) {
        const file = r.files.find((f) => changeWire(f) === target);
        if (file) return changeKey(file);
      }
      return undefined;
    }
    case "mcpClient": return st.snapshot.mcp?.actual?.clients.find((c) => clientWire(c.principal) === target)?.principal;
    case "endpointModel": {
      for (const e of st.endpoints?.endpoints ?? []) {
        const model = e.models.find((m) => modelWire(e.id, m.id) === target);
        if (model) return `${e.id}:${model.id}`;
      }
      return undefined;
    }
    default: return knownTarget(kind, command, target, st) ? target : undefined;
  }
}

/** Whether `target` names a thing of this kind that exists in the current state. */
export function knownTarget(kind: TargetKind, command: string, target: string, st: UiState): boolean {
  switch (kind) {
    case "agent": return st.agents?.some((a) => a.agentId === target) === true;
    case "account": return st.accounts?.some((p) => p.id === target) === true || (command === "codemcp.account.login" && st.agents?.some((a) => a.provider === target) === true);
    case "operation": return [...(st.operations?.items ?? []), ...(st.operations?.blockers ?? [])].some((o) => o.id === target);
    case "change":
    case "mcpClient":
    case "endpointModel": return targetArg(kind, command, target, st) !== undefined;
    case "mode": return isModeId(target);
    case "grant": return GRANT_ID.test(target) && st.oauthGrants?.grants.some((g) => g.id === target && (command !== "codemcp.oauth.deleteRevoked" || g.status === "revoked")) === true;
    case "oauthClient": return CLIENT_ID.test(target) && st.oauthClients?.clients.some((c) => c.clientId === target) === true;
    case "asset": return st.runtimes?.assets.some((a) => a.id === target) === true;
    case "kernel": return st.runtimes?.kernels.some((k) => k.kernelId === target) === true;
    case "log": return st.logs?.logs.some((l) => l.id === target) === true;
    case "tracePayload": {
      const [span, kind] = target.split(":");
      const t = st.trace;
      return t !== undefined && (kind === "input" || kind === "output" || kind === "error" || kind === "code") && (t.detail?.call.spanId === span || t.rows.some((r) => r.spanId === span));
    }
    case "tgRequest": return st.telegramPending?.some((r) => r.requestId === target && r.state === "pending") === true;
    case "tgAccount": return hasAccount(st, target) || notifies(st, target);
    case "tgAccountRole": { const p = pair(target); return p !== undefined && isRole(p[1]) && hasAccount(st, p[0]); }
    case "tgAccountCap": { const p = pair(target); return p !== undefined && hasAccount(st, p[0]) && st.telegramFeatures?.features.some((f) => f.id === p[1] && f.supported) === true; }
    case "tgLanguage": return isBotLanguage(target);
    case "tgFeature": return st.telegramFeatures?.features.some((f) => f.id === target && f.supported) === true;
    case "tgNotifyEvent": { const p = pair(target); return p !== undefined && notifies(st, p[0]) && st.telegramNotifications?.catalog.some((c) => c.id === p[1] && c.supported) === true; }
    case "tgNotifyLevel": { const p = pair(target); return p !== undefined && isLevel(p[1]) && notifies(st, p[0]); }
    case "tgNotifyMode": { const p = pair(target); return p !== undefined && isMode(p[1]) && notifies(st, p[0]); }
    case "browserProfile": return PROFILE_ID.test(target) && st.browserHub?.profiles.some((p) => p.profileId === target && p.kind === "tool-persisted") === true;
    case "browserGrant": { const p = pair(target); return p !== undefined && PROFILE_ID.test(p[0]) && st.browserHub?.profiles.some((x) => x.profileId === p[0] && x.kind === "tool-persisted" && x.grants.some((g) => grantRef(g) === p[1])) === true; }
    case "browserSession": return SESSION_ID.test(target) && st.browserHub?.sessions.some((s) => s.sessionId === target) === true;
    case "browserTab": { const p = pair(target); return p !== undefined && SESSION_ID.test(p[0]) && TAB_ID.test(p[1]) && st.browserHub?.sessions.some((s) => s.sessionId === p[0] && s.tabIds.includes(p[1])) === true; }
    case "backend": return isBackendId(target) && st.managed?.backends.some((b) => b.id === target) === true;
    case "endpoint": return isEndpointId(target) && st.endpoints?.endpoints.some((e) => e.id === target) === true;
    case "endpointTemplate": return isEndpointId(target) && st.endpoints?.templates.some((p) => p.id === target && !p.builtIn) === true;
    case "endpointAccount": { const p = pair(target); return p !== undefined && st.endpoints?.endpoints.some((e) => e.id === p[0] && e.accounts.some((a) => a.label === p[1])) === true; }
    case "plan": return isPlanId(target) && st.plans?.some((p) => p.planId === target) === true;
    case "planDecision": { const p = pair(target); return p !== undefined && isPlanId(p[0]) && ITEM_ID.test(p[1]) && st.planDetail?.read.plan.planId === p[0] && st.planDetail.read.ledger.lockedDecisions.some((d) => d.id === p[1]); }
    case "planComment": { const p = pair(target); return p !== undefined && isPlanId(p[0]) && COMMENT_ID.test(p[1]) && st.planDetail?.read.plan.planId === p[0] && st.planDetail.comments.some((c) => c.commentId === p[1] && !c.resolved); }
    case "planSession": return SESSION_HANDLE.test(target) && st.planSessions?.some((s) => s.handle === target) === true;
    case "releaseAction": return st.snapshot.whatsNew?.releases.some((r) => r.actions.some((a) => actionWire(r.version, a) === target)) === true;
    case "managedAgent": return isManagedAgentId(target) && (st.managedAgents?.agents.some((a) => a.id === target) === true || st.managedDetail?.id === target);
    case "capServer": return findServer(st.capSnapshot, target) !== undefined;
    case "capDefinition": return findDefinition(st.capSnapshot, target) !== undefined;
    case "capBundle": return st.capSecrets?.bundles?.some((b) => bundleKey(b) === target) === true;
    case "capCaller": {
      const profile = st.capSnapshot?.profile;
      return profile !== undefined && (target === "default" || [...profile.principals, ...Object.keys(profile.byPrincipal)].some((id) => callerKey(id) === target));
    }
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
    // The value is a key made from a caller's name; a key no row has simply matches nothing.
    case "filter-operation-caller": return { ...view, opCaller: target };
    case "operation-tab": return isOpTab(target) ? { ...view, opTab: target } : undefined;
    case "runtimes-tab": return isRuntimeTab(target) ? { ...view, runtimeTab: target } : undefined;
    case "oauth-page": {
      const page = st.oauthGrants;
      if (!page || (target !== "next" && target !== "prev")) return undefined;
      const offset = target === "next" ? page.offset + PAGE_SIZE : Math.max(0, page.offset - PAGE_SIZE);
      return (target === "next" ? offset < page.total : page.offset > 0) ? { ...view, oauthOffset: offset } : undefined;
    }
    case "select-managed": return isManagedAgentId(target) && st.managedAgents?.agents.some((a) => a.id === target) === true ? { ...view, selectedManaged: view.selectedManaged === target ? undefined : target } : undefined;
    case "permissions-preview": return st.policy?.modes.some((m) => m.id === target) === true ? { ...view, permissionPreview: target } : undefined;
    case "auth-tab": return isAuthTab(target) ? { ...view, authTab: target } : undefined;
    // The tokens tab's own buttons are run by the Control Center through tokens-flow.ts.
    case "tokens": return undefined;
    // Drafts are resumed and discarded by the editor service.
    case "editor": return undefined;
    case "connections-tab": return isConnTab(target) ? { ...view, connTab: target } : undefined;
    case "backends-tab": return isBackendsTab(target) ? { ...view, backendsTab: target } : undefined;
    case "endpoints-nav": { const next = applyEndpointsNav(target, st, view.endpointsView ?? {}); return next ? { ...view, ...next } : undefined; }
    case "telegram-tab": return isTelegramTab(target) ? { ...view, telegramTab: target } : undefined;
    case "browser-tab": return isBrowserTab(target) ? { ...view, browserTab: target } : undefined;
    // Selecting the plan that is already open closes it (the Back button of the details).
    case "select-plan": return isPlanId(target) && st.plans?.some((p) => p.planId === target) === true ? { ...view, selectedPlan: view.selectedPlan === target ? undefined : target, planTab: "draft" } : undefined;
    case "plans-tab": return isPlanTab(target) ? { ...view, planTab: target } : undefined;
    case "telegram-activity-filter": { const t = activityTypeFor(st, target); return t !== undefined ? { ...view, telegramActivityType: t } : undefined; }
    case "telegram-activity-page": {
      const page = st.telegramActivity;
      return page !== undefined && ((target === "older" && page.nextBefore !== undefined) || (target === "newest" && page.before !== undefined)) ? view : undefined;
    }
    case "capabilities-tab": return isCapTab(target) ? { ...view, capTab: target } : undefined;
    case "capabilities-filter":
    case "capabilities-page": return applyCapControl(ui, target, view);
    // Selecting from another tab (the overview) goes to the server; selecting the open one again closes it.
    case "capabilities-select": return findServer(st.capSnapshot, target) ? { ...view, capTab: "servers", capSelected: view.capTab === "servers" && view.capSelected === target ? undefined : target } : undefined;
    case "capabilities-definition": {
      const found = findDefinition(st.capSnapshot, target);
      return found ? { ...view, capTab: definitionTab(found.kind), capSelected: target } : undefined;
    }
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
