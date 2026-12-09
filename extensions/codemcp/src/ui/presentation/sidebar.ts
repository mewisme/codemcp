// Rows of the three native views. Short on purpose: a name, a few words of state and, where something is waiting for the
// person, one visible next step. Everything else is a click away in the Control Center. Rows come from the shared summaries;
// clicking a status row only navigates, it never changes anything.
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
  if (oa) rows.push(tint({ id: "ws.connections", label: "Authentication", description: oa.description, tooltip: oa.tooltip, icon: oa.icon, context: "ws.connections", command: open("authentication") }, oa.tone));
  const mr = managedRow(st);
  if (mr) rows.push(tint({ id: "ws.managed", label: "Managed agents", description: mr.description, tooltip: mr.tooltip, icon: mr.icon, context: "ws.managed", command: open("managed") }, mr.tone));
  const pv = policyView(st);
  rows.push(tint({ id: "ws.mode", label: "Permissions", description: modeWords(pv), tooltip: pv.state === "ready" ? `Permission mode: ${pv.label}\n${pv.meaning}` : `Permission mode: ${modeWords(pv)}${pv.state === "unavailable" ? `\n${pv.reason}` : ""}`, icon: pv.state === "ready" && pv.fullControl ? "warning" : "shield", context: "ws.mode", command: open("permissions") }, pv.state === "ready" && pv.fullControl ? "warn" : "neutral"));
  const ops = operationsView(st);
  const waiting = approvalsWaiting(st);
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  // One row for both: what is running and what is waiting for an answer (a second row would push the Control Center link out of the short view).
  if (ops.state === "ready") {
    const bits = [ops.running === 0 ? "Nothing running" : `${ops.running} running`];
    if (ops.unknown > 0) bits.push(plural(ops.unknown, "unknown outcome", "unknown outcomes"));
    else if (ops.blocking > 0) bits.push(`${ops.blocking} block Deactivate`);
    if (waiting > 0) bits.push(plural(waiting, "approval waiting", "approvals waiting"));
    const tip = [`${plural(ops.running, "operation is", "operations are")} running; ${ops.blocking} block${ops.blocking === 1 ? "s" : ""} Deactivate.`, ops.unknown > 0 ? `${plural(ops.unknown, "operation has", "operations have")} an unknown outcome.` : "", waiting > 0 ? "A request is waiting for your answer in the editor. It is denied if it is not answered in time." : "Nothing is waiting for your answer."].filter(Boolean).join(" ");
    rows.push(tint({ id: "ws.operations", label: "Operations", description: bits.join(" · "), tooltip: tip, icon: waiting > 0 ? "bell" : ops.unknown > 0 ? "question" : "pulse", context: "ws.operations", command: open("operations") }, ops.unknown > 0 ? "error" : waiting > 0 || ops.blocking > 0 ? "warn" : "neutral"));
  } else {
    const why = ops.state === "unavailable" ? ops.reason : "Waiting for the gateway.";
    const base = ops.state === "loading" ? "Checking…" : "Not available";
    rows.push(tint({ id: "ws.operations", label: "Operations", description: waiting > 0 ? `${base} · ${plural(waiting, "approval waiting", "approvals waiting")}` : base, tooltip: why, icon: waiting > 0 ? "bell" : "pulse", context: "ws.operations", command: open("operations") }, waiting > 0 ? "warn" : "neutral"));
  }
  rows.push(actionRow("ws.open", { label: "Open Control Center", icon: "layout" }, open("overview")));
  return rows;
}

const taskRow = (a: AgentSummary): Node => {
  const first = a.actions[0];
  const n: Node = {
    id: a.id,
    label: truncate(a.purpose, 26),
    description: `${a.status} · ${a.providerName}`,
    tooltip: `${a.purpose}\n${a.status} · ${a.providerName}${a.attempt > 1 ? ` · attempt ${a.attempt}` : ""}${a.mode ? ` · ${a.mode}` : ""}${a.detail ? `\n${a.detail}` : ""}`,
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
  if (av.state === "unavailable") return [{ id: "ag.unavailable", label: "Chat tasks unavailable", description: plain(av.reason ?? "", 60), tooltip: av.reason ?? "", icon: "warning", color: WARN, command: open("agents") }];
  if (av.state === "empty" || !st.agents) {
    return [
      { id: "ag.empty", label: "No chat tasks yet", description: "Your MCP client creates them", tooltip: "When an MCP client starts a chat task it appears here and waits for you. CodeMCP never sends a message for you.", icon: "info" },
      actionRow("ag.how", { label: "How chat tasks work", icon: "question" }, open("agents")),
    ];
  }
  const all = agentSummaries(st.agents, st.now);
  const rows = all.slice(0, MAX_TASK_ROWS).map(taskRow);
  if (all.length > MAX_TASK_ROWS) rows.push(actionRow("ag.more", { label: `${all.length - MAX_TASK_ROWS} more in the Control Center`, icon: "ellipsis" }, open("agents")));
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
    context: `pv pv.${p.health}${p.actions.some((a) => a.action === "provider.done") ? " pv.tab" : ""}${p.health === "notConfigured" ? "" : p.health === "degraded" && p.status.startsWith("Gateway") ? "" : " pv.known"}`,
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
