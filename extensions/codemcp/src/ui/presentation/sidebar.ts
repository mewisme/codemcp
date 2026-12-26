// The model of the sidebar view. Short on purpose: a name, a few words of state and, where something is waiting for the person,
// one visible next step. Everything else is a click away in the Control Center. Rows come from the shared summaries; clicking a
// row only navigates, it never changes anything. The page receives `view`; the commands behind its action keys stay here.
import { t } from "../../i18n.js";
import type { UiState } from "../models.js";
import { agentSummaries, agentsAvailability, approvalsWaiting, browserSummary, gatewaySummary, modeWords, operationsView, policyView, accountSummaries, workspaceSummary, type AgentSummary, type Summary } from "./selectors.js";
import type { Route } from "./actions.js";
import type { Tone } from "./blocks.js";
import { plain, truncate } from "./copy.js";
import { managedRow } from "./managed-page.js";
import { oauthRow } from "./oauth-page.js";
import { decodeSidebarMessage, type SidebarAction, type SidebarGroup, type SidebarRow, type SidebarView } from "./sidebar-protocol.js";

export const OPEN_CC = "codemcp.controlCenter.open";
/** Task rows shown before the rest is left to the Control Center. */
export const MAX_TASK_ROWS = 25;

export interface SidebarCommand { command: string; args: unknown[] }
export interface SidebarModel {
  view: SidebarView;
  /** Action key to the command it runs. */
  commands: Map<string, SidebarCommand>;
}

interface Extra { args?: unknown[]; danger?: boolean }
/** Registers an action under `owner`; the key names the action, so a key of a withdrawn action is unknown to the next model. */
type Act = (owner: string, slug: string, command: string, label: string, icon: string, extra?: Extra) => SidebarAction;

const at = (show: NonNullable<SidebarAction["show"]>, a: SidebarAction): SidebarAction => ({ ...a, show });

function row(act: Act, base: { id: string; kind: SidebarRow["kind"]; ref?: string; title: string; status: string; meta?: string; tooltip: string; icon: string; tone: Tone }, route: Route, target?: string, buttons: SidebarAction[] = [], menu: SidebarAction[] = []): SidebarRow {
  const openAction = act(base.id, "open", OPEN_CC, t("ui.sidebar.open_in_control_center"), "go-to-file", { args: target ? [route, target] : [route] });
  return { ...base, open: openAction.key, buttons, menu: [...menu, openAction], menuLabel: t("ui.sidebar.more_actions_for", { name: base.title }) };
}

const tip = (title: string, status: string, detail?: string): string => `${title}: ${status}${detail ? `\n${detail}` : ""}`;

function workspaceRows(st: UiState, act: Act): SidebarRow[] {
  const snap = st.snapshot;
  const w = workspaceSummary(snap);
  const g = gatewaySummary(snap);
  const holds = snap.coordination.role === "holder";
  const httpOn = snap.localHttp?.enabled === true;
  const rows: SidebarRow[] = [];

  const lease = holds
    ? act("ws.workspace", "deactivate", "codemcp.deactivate", t("presentation.selectors.deactivate"), "circle-slash")
    : act("ws.workspace", "activate", "codemcp.activateHere", t("ui.activate.activate_here"), "play");
  // Activating or reconciling is the one thing to do; deactivating is rare and stays a quiet icon.
  const leaseButton = at(holds ? "icon" : "block", lease);
  const buttons = snap.coordination.state === "blocked" ? [at("block", act("ws.workspace", "reconcile", "codemcp.reconcile", t("presentation.selectors.reconcile"), "debug-restart")), leaseButton] : [leaseButton];
  rows.push(row(act, { id: "ws.workspace", kind: "identity", title: w.title, status: w.status, tooltip: tip(w.title, w.status, w.detail), icon: w.icon, tone: w.tone }, "overview", undefined, buttons,
    [...buttons, act("ws.workspace", "pick", "codemcp.pickWorkspace", t("ui.sidebar.choose_active_workspace"), "list-selection")]));

  rows.push(row(act, { id: "ws.gateway", kind: "fact", title: g.title, status: g.status, tooltip: tip(g.title, g.status, g.detail), icon: g.icon, tone: g.tone }, g.health === "connected" ? "connections" : "diagnostics", undefined, [], [
    httpOn
      ? act("ws.gateway", "localHttpOff", "codemcp.localHttp.disable", t("ui.sidebar.turn_off_local_mcp_http"), "debug-stop")
      : act("ws.gateway", "localHttpOn", "codemcp.localHttp.enable", t("ui.sidebar.turn_on_local_mcp_http"), "play"),
    ...(httpOn ? [act("ws.gateway", "copyConnection", "codemcp.mcp.copyConnection", t("ui.activate.copy_connection"), "link")] : []),
    act("ws.gateway", "restart", "codemcp.restartGateway", t("common.restart_gateway"), "debug-restart", { danger: true }),
  ]));

  const oa = oauthRow(st);
  if (oa) rows.push(row(act, { id: "ws.connections", kind: "fact", title: t("presentation.pages.authentication"), status: oa.description, tooltip: oa.tooltip, icon: oa.icon, tone: oa.tone }, "authentication", undefined, [], [
    act("ws.connections", "review", "codemcp.oauth.reviewPending", t("ui.sidebar.review_pending_connection"), "bell"),
    act("ws.connections", "clients", "codemcp.oauth.showClients", t("ui.sidebar.show_authorized_clients"), "verified"),
    act("ws.connections", "copyUrl", "codemcp.oauth.copyUrl", t("ui.sidebar.copy_oauth_url"), "link"),
  ]));

  const mr = managedRow(st);
  if (mr) rows.push(row(act, { id: "ws.managed", kind: "fact", title: t("common.managed_agents"), status: mr.description, tooltip: mr.tooltip, icon: mr.icon, tone: mr.tone }, "managed", undefined, [], [
    act("ws.managed", "show", "codemcp.managed.showAgents", t("ui.sidebar.show_managed_agents"), "robot"),
  ]));

  const pv = policyView(st);
  const full = pv.state === "ready" && pv.fullControl;
  const change = act("ws.mode", "setMode", "codemcp.permissions.setMode", t("ui.sidebar.change_mode"), "shield");
  rows.push(row(act, {
    id: "ws.mode", kind: "fact", title: t("common.permissions"), status: modeWords(pv),
    tooltip: pv.state === "ready" ? `${t("ui.panels.permission_mode", { mode: pv.label })}\n${pv.meaning}` : `${t("ui.panels.permission_mode", { mode: modeWords(pv) })}${pv.state === "unavailable" ? `\n${pv.reason}` : ""}`,
    icon: full ? "warning" : "shield", tone: full ? "warn" : "neutral",
  }, "permissions", undefined, [], [change]));

  // One row for both: what is running and what is waiting for an answer.
  const ops = operationsView(st);
  const waiting = approvalsWaiting(st);
  if (ops.state === "ready") {
    const bits = [ops.running === 0 ? t("presentation.pages.nothing_running") : t("common.running_running", { running: ops.running })];
    if (ops.unknown > 0) bits.push(t("presentation.pages.unknown_outcomes", { count: ops.unknown }));
    else if (ops.blocking > 0) bits.push(t("presentation.sidebar.block_deactivate", { blocking: ops.blocking }));
    if (waiting > 0) bits.push(t("common.approvals_waiting", { count: waiting }));
    const runningPart = t("presentation.sidebar.operations_are", { count: ops.running });
    const blockPart = t("presentation.sidebar.blocking_block", { count: ops.blocking });
    const tooltip = [t("presentation.sidebar.running_deactivate", { runningPart, blockPart }), ops.unknown > 0 ? t("presentation.sidebar.operations_have_an_unknown_outcome", { count: ops.unknown }) : "", waiting > 0 ? t("presentation.sidebar.a_request_is_waiting_for_your") : t("presentation.sidebar.nothing_is_waiting_for_your_answer")].filter(Boolean).join(" ");
    rows.push(row(act, { id: "ws.operations", kind: "fact", title: t("common.operations"), status: bits.join(" · "), tooltip, icon: waiting > 0 ? "bell" : ops.unknown > 0 ? "question" : "pulse", tone: ops.unknown > 0 ? "error" : waiting > 0 || ops.blocking > 0 ? "warn" : "neutral" }, "operations"));
  } else {
    const why = ops.state === "unavailable" ? ops.reason : t("presentation.selectors.waiting_for_the_gateway");
    const base = ops.state === "loading" ? t("common.checking") : t("common.not_available");
    rows.push(row(act, { id: "ws.operations", kind: "fact", title: t("common.operations"), status: waiting > 0 ? `${base} · ${t("common.approvals_waiting", { count: waiting })}` : base, tooltip: why, icon: waiting > 0 ? "bell" : "pulse", tone: waiting > 0 ? "warn" : "neutral" }, "operations"));
  }
  return rows;
}

function taskRow(a: AgentSummary, act: Act): SidebarRow {
  const id = `agent.${a.agentId}`;
  const agent = (command: string, label: string, icon: string, danger?: boolean): SidebarAction => act(id, command, `codemcp.agent.${command}`, label, icon, { args: [a.agentId], ...(danger ? { danger } : {}) });
  const can = (action: string): boolean => a.actions.some((x) => x.action === action);
  const openChat = can("agent.openChat") ? agent("openChat", t("presentation.selectors.open_chat"), "comment-discussion") : undefined;
  const paste = can("agent.pasteReply") ? agent("pasteReply", t("presentation.selectors.paste_reply"), "arrow-down") : undefined;
  const revive = can("agent.revive") ? agent("revive", t("presentation.selectors.start_again"), "debug-restart") : undefined;
  const copy = a.group === "needs" ? agent("copyPrompt", t("presentation.selectors.copy_prompt"), "copy") : undefined;
  const result = a.hasResult ? agent("viewResult", t("presentation.selectors.view_result"), "eye") : undefined;
  const cancel = can("agent.cancel") ? agent("cancel", t("common.cancel_task"), "stop-circle", true) : undefined;
  // The primary next step: what the task waits for, else starting it again, else reading what came back.
  const first = a.actions[0];
  const login = a.group === "needs" && first?.action === "account.login" ? act(id, "login", "codemcp.account.login", first.label, "sign-in", { args: [a.provider] }) : undefined;
  const primary = login ?? (a.group === "needs" ? (first?.action === "agent.pasteReply" ? paste : openChat) : (revive ?? result));
  const attempt = a.attempt > 1 ? t("presentation.sidebar.attempt_attempt", { attempt: a.attempt }) : "";
  const meta = [a.providerName, attempt].filter(Boolean).join(" · ");
  const menu = [login, openChat, paste, revive, copy, result, cancel].filter((x): x is SidebarAction => x !== undefined);
  return row(act, {
    id, kind: "item", ref: a.agentId, title: truncate(a.purpose, 120), status: a.status, meta,
    tooltip: `${a.purpose}\n${a.status} · ${meta}${a.mode ? ` · ${a.mode}` : ""}${a.detail ? `\n${a.detail}` : ""}`,
    icon: a.icon, tone: a.tone,
  }, "agents", a.agentId, primary ? [at(a.group === "needs" || a.group === "blocked" ? "inline" : "hover", primary)] : [], menu);
}

function taskSection(st: UiState, act: Act): SidebarView["tasks"] {
  const title = t("ui.sidebar.chat_tasks");
  const av = agentsAvailability(st);
  if (av.state === "unavailable") {
    return { title, groups: [], notice: { title: t("presentation.sidebar.chat_tasks_unavailable"), text: plain(av.reason ?? "", 160), icon: "warning", tone: "warn", action: act("ag.unavailable", "open", OPEN_CC, t("common.open_diagnostics"), "pulse", { args: ["agents"] }) } };
  }
  if (av.state === "empty" || !st.agents) {
    return { title, groups: [], help: act("ag.how", "open", OPEN_CC, t("presentation.sidebar.how_chat_tasks_work"), "question", { args: ["agents"] }), notice: { title: t("common.no_chat_tasks_yet"), text: t("ui.sidebar.tasks_empty_hint"), icon: "comment-discussion", tone: "neutral" } };
  }
  const all = agentSummaries(st.agents, st.now);
  const shown = all.slice(0, MAX_TASK_ROWS);
  const group = (id: SidebarGroup["id"], name: string, fits: (a: AgentSummary) => boolean): SidebarGroup => ({ id, title: name, rows: shown.filter(fits).map((a) => taskRow(a, act)) });
  const groups = [
    group("attention", t("ui.sidebar.needs_attention"), (a) => a.group === "needs" || a.group === "blocked"),
    group("active", t("ui.sidebar.active"), (a) => a.group === "active"),
    group("recent", t("ui.sidebar.recent"), (a) => a.group === "finished"),
  ].filter((g) => g.rows.length > 0);
  if (all.length <= MAX_TASK_ROWS) return { title, groups };
  return { title, groups, more: act("ag.more", "open", OPEN_CC, t("presentation.sidebar.more_in_the_control_center", { value: all.length - MAX_TASK_ROWS }), "ellipsis", { args: ["agents"] }) };
}

function accountRow(p: Summary, act: Act): SidebarRow {
  const ref = p.id.slice("account.".length);
  const account = (slug: "login" | "done" | "verify" | "disconnect" | "forget", label: string, icon: string, danger?: boolean): SidebarAction => act(p.id, slug, `codemcp.account.${slug}`, label, icon, { args: [ref], ...(danger ? { danger } : {}) });
  const tab = p.actions.some((a) => a.action === "account.done");
  // An account is "known" once the gateway reported it: not merely absent, and not a placeholder for an unreachable gateway.
  const known = p.health !== "notConfigured" && !(p.health === "degraded" && p.status === t("presentation.selectors.gateway_unavailable"));
  const menu = [
    ...(p.health === "notConfigured" ? [account("login", t("presentation.copy.sign_in"), "sign-in")] : []),
    ...(tab ? [account("done", t("presentation.copy.done_signing_in"), "check")] : []),
    ...(known ? [
      account("verify", t("presentation.copy.check_sign_in"), "verified"),
      account("login", t("presentation.selectors.sign_in_again"), "sign-in"),
      account("disconnect", t("ui.sidebar.disconnect"), "debug-disconnect", true),
      account("forget", t("ui.sidebar.forget_sign_in_data"), "trash", true),
    ] : []),
  ];
  const first = p.actions[0];
  const step = first?.primary === true && (first.action === "account.login" || first.action === "account.done" || first.action === "account.verify")
    ? account(first.action.slice("account.".length) as "login" | "done" | "verify", first.label, first.icon ?? "arrow-right")
    : undefined;
  return row(act, { id: p.id, kind: "item", ref, title: p.title, status: p.status, tooltip: tip(p.title, p.status, p.detail), icon: p.icon, tone: p.tone }, "backends", ref, step ? [at("inline", step)] : [], menu);
}

function accountRows(st: UiState, act: Act): SidebarRow[] {
  const rows = accountSummaries(st).map((p) => accountRow(p, act));
  const b = browserSummary(st);
  const closeAll = act("browser", "closeAll", "codemcp.browser.closeAll", t("ui.sidebar.close_all_sessions"), "close-all", { danger: true });
  rows.push(row(act, { id: "browser", kind: "item", title: b.title, status: b.status, tooltip: tip(b.title, b.status, b.detail), icon: b.icon, tone: b.tone }, "browser", undefined, [], [
    act("browser", "test", "codemcp.browser.test", t("ui.sidebar.test_browser"), "beaker"),
    closeAll,
  ]));
  return rows;
}

export function sidebarModel(st: UiState): SidebarModel {
  const commands = new Map<string, SidebarCommand>();
  const act: Act = (owner, slug, command, label, icon, extra) => {
    const key = `${owner}/${slug}`;
    commands.set(key, { command, args: extra?.args ?? [] });
    return { key, label, icon, ...(extra?.danger ? { danger: true } : {}) };
  };
  const head = (slug: string, command: string, label: string, icon: string): SidebarAction => act("header", slug, command, label, icon);
  const holds = st.snapshot.coordination.role === "holder";
  const header: SidebarView["header"] = {
    title: "CodeMCP",
    open: head("open", OPEN_CC, t("presentation.sidebar.open_control_center"), "layout"),
    menu: [
      head("refresh", "codemcp.views.refresh", t("ui.panels.refresh"), "refresh"),
      head("operations", "codemcp.operations.show", t("ui.sidebar.show_operations"), "pulse"),
      head("pick", "codemcp.pickWorkspace", t("ui.sidebar.choose_active_workspace"), "list-selection"),
      head("setMode", "codemcp.permissions.setMode", t("ui.sidebar.set_permission_mode"), "shield"),
      ...(holds ? [head("stopAndDeactivate", "codemcp.operations.stopEligibleAndDeactivate", t("ui.sidebar.stop_and_deactivate"), "circle-slash")] : []),
      head("diagnostics", "codemcp.diagnostics.copy", t("ui.sidebar.copy_diagnostics"), "copy"),
      head("settings", "codemcp.settings.open", t("common.open_settings"), "gear"),
      head("about", "codemcp.about.show", t("ui.sidebar.about"), "info"),
    ],
    menuLabel: t("ui.sidebar.more_actions"),
  };
  const workspace = { title: t("ui.sidebar.workspace"), rows: workspaceRows(st, act) };
  const tasks = taskSection(st, act);
  const accounts = { title: t("ui.sidebar.accounts"), rows: accountRows(st, act) };
  const current = workspace.rows[0]!;
  const needs = st.agents ? agentSummaries(st.agents, st.now).filter((a) => a.group === "needs").length : 0;
  const waiting = approvalsWaiting(st);
  const announcement = [`${current.title}: ${current.status}`, ...(needs > 0 ? [t("presentation.selectors.chat_tasks_need_you", { count: needs })] : []), ...(waiting > 0 ? [t("common.approvals_waiting", { count: waiting })] : [])].join(". ");
  return { view: { header, workspace, tasks, accounts, announcement }, commands };
}

/** What a message from the page runs, or nothing: only an action key of the model posted last is honoured. */
export function resolveSidebarAction(model: SidebarModel | undefined, raw: unknown): SidebarCommand | undefined {
  const m = decodeSidebarMessage(raw);
  return m?.type === "action" ? model?.commands.get(m.key) : undefined;
}

export type SidebarSection = "workspace" | "agents" | "accounts";

/** One section with its keys resolved to commands: what the test hooks report. */
export function inspectSection(model: SidebarModel, section: SidebarSection) {
  const run = (a: SidebarAction) => ({ label: a.label, ...model.commands.get(a.key)! });
  const inspect = (r: SidebarRow) => ({ id: r.id, ...(r.ref !== undefined ? { ref: r.ref } : {}), label: r.title, description: r.status, icon: r.icon, command: model.commands.get(r.open)!, buttons: r.buttons.map(run), menu: r.menu.map(run) });
  const v = model.view;
  if (section === "workspace") return v.workspace.rows.map(inspect);
  if (section === "accounts") return v.accounts.rows.map(inspect);
  const notice = v.tasks.notice;
  if (notice) return [{ id: "ag.notice", label: notice.title, description: notice.text, buttons: notice.action ? [run(notice.action)] : [], menu: [] }];
  return v.tasks.groups.flatMap((g) => g.rows.map(inspect));
}
