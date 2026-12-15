// Rows of the three native views. Short on purpose: a name, a few words of state and, where something is waiting for the
// person, one visible next step. Everything else is a click away in the Control Center. Rows come from the shared summaries;
// clicking a status row only navigates, it never changes anything.
import { t } from "../../i18n.js";
import { ERR, OK, WARN, type UiState } from "../models.js";
import { agentSummaries, agentsAvailability, approvalsWaiting, browserSummary, gatewaySummary, modeWords, operationsView, policyView, providerSummaries, workspaceSummary, type AgentSummary, type Summary } from "./selectors.js";
import type { Button, Route } from "./actions.js";
import type { Tone } from "./blocks.js";
import { plain, truncate } from "./copy.js";
import { managedRow } from "./managed-page.js";
import { oauthRow } from "./oauth-page.js";

export interface Node {
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  /** Codicon id. */
  icon: string;
  /** Theme color token (high-contrast aware). */
  color?: string;
  /** `contextValue` for menu `when` clauses. */
  context?: string;
  children?: Node[];
  expanded?: boolean;
  /** The agent or provider id this row stands for; commands run from the row read it. */
  ref?: string;
  command?: { command: string; args?: unknown[] };
}

const COLOR: Record<Tone, string | undefined> = { ok: OK, warn: WARN, error: ERR, neutral: undefined };
export const OPEN_CC = "codemcp.controlCenter.open";
/** Rows shown before the rest is left to the Control Center. */
export const MAX_TASK_ROWS = 25;

const tint = (n: Node, tone: Tone): Node => { const c = COLOR[tone]; if (c) n.color = c; return n; };
const open = (route: Route, target?: string): { command: string; args: unknown[] } => ({ command: OPEN_CC, args: target ? [route, target] : [route] });

/** A button as a row: the verb is the label, so it is readable without hovering. */
function actionRow(id: string, b: Button, command: NonNullable<Node["command"]>): Node {
  return { id, label: b.label, icon: b.icon ?? "arrow-right", tooltip: b.label, command };
}

export function workspaceRows(st: UiState): Node[] {
  const w = workspaceSummary(st.snapshot);
  const g = gatewaySummary(st.snapshot);
  const rows: Node[] = [];
  rows.push(tint({ id: "ws.workspace", label: w.title, description: w.status, tooltip: `${w.title}: ${w.status}${w.detail ? `\n${w.detail}` : ""}`, icon: w.icon, context: st.snapshot.coordination.role === "holder" ? "ws.holder" : "ws.other", command: open("overview") }, w.tone));
  rows.push(tint({ id: "ws.gateway", label: g.title, description: g.status, tooltip: `${g.title}: ${g.status}${g.detail ? `\n${g.detail}` : ""}`, icon: g.icon, context: "gateway", command: open(g.health === "connected" ? "connections" : "diagnostics") }, g.tone));
  const oa = oauthRow(st);
  if (oa) rows.push(tint({ id: "ws.connections", label: t("presentation.pages.authentication"), description: oa.description, tooltip: oa.tooltip, icon: oa.icon, context: "ws.connections", command: open("authentication") }, oa.tone));
  const mr = managedRow(st);
  if (mr) rows.push(tint({ id: "ws.managed", label: t("common.managed_agents"), description: mr.description, tooltip: mr.tooltip, icon: mr.icon, context: "ws.managed", command: open("managed") }, mr.tone));
  const pv = policyView(st);
  rows.push(tint({ id: "ws.mode", label: t("common.permissions"), description: modeWords(pv), tooltip: pv.state === "ready" ? `${t("ui.panels.permission_mode", { mode: pv.label })}\n${pv.meaning}` : `${t("ui.panels.permission_mode", { mode: modeWords(pv) })}${pv.state === "unavailable" ? `\n${pv.reason}` : ""}`, icon: pv.state === "ready" && pv.fullControl ? "warning" : "shield", context: "ws.mode", command: open("permissions") }, pv.state === "ready" && pv.fullControl ? "warn" : "neutral"));
  const ops = operationsView(st);
  const waiting = approvalsWaiting(st);
  // One row for both: what is running and what is waiting for an answer (a second row would push the Control Center link out of the short view).
  if (ops.state === "ready") {
    const bits = [ops.running === 0 ? t("presentation.pages.nothing_running") : t("common.running_running", { running: ops.running })];
    if (ops.unknown > 0) bits.push(t("presentation.pages.unknown_outcomes", { count: ops.unknown }));
    else if (ops.blocking > 0) bits.push(t("presentation.sidebar.block_deactivate", { blocking: ops.blocking }));
    if (waiting > 0) bits.push(t("common.approvals_waiting", { count: waiting }));
    const runningPart = t("presentation.sidebar.operations_are", { count: ops.running });
    const blockPart = t("presentation.sidebar.blocking_block", { count: ops.blocking });
    const tip = [t("presentation.sidebar.running_deactivate", { runningPart, blockPart }), ops.unknown > 0 ? (t("presentation.sidebar.operations_have_an_unknown_outcome", { count: ops.unknown })) : "", waiting > 0 ? t("presentation.sidebar.a_request_is_waiting_for_your") : t("presentation.sidebar.nothing_is_waiting_for_your_answer")].filter(Boolean).join(" ");
    rows.push(tint({ id: "ws.operations", label: t("common.operations"), description: bits.join(" · "), tooltip: tip, icon: waiting > 0 ? "bell" : ops.unknown > 0 ? "question" : "pulse", context: "ws.operations", command: open("operations") }, ops.unknown > 0 ? "error" : waiting > 0 || ops.blocking > 0 ? "warn" : "neutral"));
  } else {
    const why = ops.state === "unavailable" ? ops.reason : t("presentation.selectors.waiting_for_the_gateway");
    const base = ops.state === "loading" ? t("common.checking") : t("common.not_available");
    rows.push(tint({ id: "ws.operations", label: t("common.operations"), description: waiting > 0 ? `${base} · ${t("common.approvals_waiting", { count: waiting })}` : base, tooltip: why, icon: waiting > 0 ? "bell" : "pulse", context: "ws.operations", command: open("operations") }, waiting > 0 ? "warn" : "neutral"));
  }
  rows.push(actionRow("ws.open", { label: t("presentation.sidebar.open_control_center"), icon: "layout" }, open("overview")));
  return rows;
}

const taskRow = (a: AgentSummary): Node => {
  const first = a.actions[0];
  const n: Node = {
    id: a.id,
    label: truncate(a.purpose, 26),
    description: `${a.status} · ${a.providerName}`,
    tooltip: `${a.purpose}\n${a.status} · ${a.providerName}${a.attempt > 1 ? ` · ${t("presentation.sidebar.attempt_attempt", { attempt: a.attempt })}` : ""}${a.mode ? ` · ${a.mode}` : ""}${a.detail ? `\n${a.detail}` : ""}`,
    icon: a.icon,
    context: `agent agent.${a.group}${a.actions.some((x) => x.action === "agent.cancel") ? " agent.cancellable" : ""}${a.actions.some((x) => x.action === "agent.revive") ? " agent.revivable" : ""}${a.actions.some((x) => x.action === "agent.pasteReply") ? " agent.reply" : ""}${a.actions.some((x) => x.action === "agent.openChat") ? " agent.open" : ""}${a.hasResult ? " agent.hasresult" : ""}`,
    ref: a.agentId,
    command: open("agents", a.agentId),
  };
  tint(n, a.tone);
  if (a.group === "needs" && first?.action) {
    // VS Code keeps the open/closed state of an id it has seen: a row that gains its step row is a new row, so it opens.
    n.id = `${a.id}+next`;
    n.expanded = true;
    n.children = [actionRow(`${a.id}.next`, first, { command: commandOf(first.action), args: [first.action === "provider.login" ? a.provider : a.agentId] })];
  }
  return n;
};

/** The extension command behind a sidebar action row (the same table the Control Center uses). */
function commandOf(action: string): string {
  return ({
    "provider.login": "codemcp.provider.login", "provider.done": "codemcp.provider.done", "provider.verify": "codemcp.provider.verify",
    "agent.openChat": "codemcp.agent.openChat", "agent.pasteReply": "codemcp.agent.pasteReply",
  } as Record<string, string>)[action] ?? OPEN_CC;
}

export function agentRows(st: UiState): Node[] {
  const av = agentsAvailability(st);
  if (av.state === "unavailable") return [{ id: "ag.unavailable", label: t("presentation.sidebar.chat_tasks_unavailable"), description: plain(av.reason ?? "", 60), tooltip: av.reason ?? "", icon: "warning", color: WARN, command: open("agents") }];
  if (av.state === "empty" || !st.agents) {
    return [
      { id: "ag.empty", label: t("common.no_chat_tasks_yet"), description: t("presentation.sidebar.your_mcp_client_creates_them"), tooltip: t("presentation.sidebar.when_an_mcp_client_starts_a"), icon: "info" },
      actionRow("ag.how", { label: t("presentation.sidebar.how_chat_tasks_work"), icon: "question" }, open("agents")),
    ];
  }
  const all = agentSummaries(st.agents, st.now);
  const rows = all.slice(0, MAX_TASK_ROWS).map(taskRow);
  if (all.length > MAX_TASK_ROWS) rows.push(actionRow("ag.more", { label: t("presentation.sidebar.more_in_the_control_center", { value: all.length - MAX_TASK_ROWS }), icon: "ellipsis" }, open("agents")));
  return rows;
}

const providerRow = (p: Summary): Node => {
  const id = p.id.slice("provider.".length);
  const n: Node = {
    id: p.id,
    label: p.title,
    description: p.status,
    tooltip: `${p.title}: ${p.status}${p.detail ? `\n${p.detail}` : ""}`,
    icon: p.icon,
    context: `pv pv.${p.health}${p.actions.some((a) => a.action === "provider.done") ? " pv.tab" : ""}${p.health === "notConfigured" ? "" : p.health === "degraded" && p.status === t("presentation.selectors.gateway_unavailable") ? "" : " pv.known"}`,
    ref: id,
    command: open("providers", id),
  };
  tint(n, p.tone);
  const first = p.actions[0];
  if (first?.action && first.primary === true) {
    n.id = `${p.id}+next`;
    n.expanded = true;
    n.children = [actionRow(`${p.id}.next`, first, { command: commandOf(first.action), args: [id] })];
  }
  return n;
};

export function providerRows(st: UiState): Node[] {
  const rows = providerSummaries(st).map(providerRow);
  const b = browserSummary(st);
  rows.push(tint({ id: "browser", label: b.title, description: b.status, tooltip: `${b.title}: ${b.status}${b.detail ? `\n${b.detail}` : ""}`, icon: b.icon, context: "browser", command: open("browser") }, b.tone));
  return rows;
}
