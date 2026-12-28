// The model of the sidebar view. Short on purpose: a name, a few words of state and, where something is waiting for the person,
// one visible next step. Everything else is a click away in the Control Center. Rows come from the shared summaries; clicking a
// row only navigates, it never changes anything. The page receives `view`; the commands behind its action keys stay here.
import { t } from "../../i18n.js";
import { redactReport, type UiState } from "../models.js";
import { computeOverall, updateNeeded, type Snapshot } from "../status.js";
import { approvalsWaiting, browserSummary, gatewaySummary, modeWords, noFolder, operationsView, overallTitle, policyView, workspaceSummary, type Summary } from "./selectors.js";
import type { Route } from "./actions.js";
import type { Topic } from "./store.js";
import { plain } from "./copy.js";
import { readinessBadge, subagentHead } from "./subagent-page.js";
import { noAuthRisk } from "../oauth.js";
import { decodeSidebarMessage, type SidebarAction, type SidebarNotice, type SidebarRow, type SidebarView } from "./sidebar-protocol.js";

/** The facts the rows are built from: polled while the sidebar is on screen. */
export const SIDEBAR_TOPICS: readonly Topic[] = ["operations", "policy", "approvals", "info", "oauth", "authPolicy", "subagent", "browserHub"];

export const OPEN_CC = "codemcp.controlCenter.open";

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

function row(act: Act, base: Pick<SidebarRow, "id" | "kind" | "title" | "status" | "tooltip" | "icon" | "tone" | "lead" | "quiet" | "notice">, route: Route, target?: string, buttons: SidebarAction[] = [], menu: SidebarAction[] = []): SidebarRow {
  const openAction = act(base.id, "open", OPEN_CC, t("ui.sidebar.open_in_control_center"), "go-to-file", { args: target ? [route, target] : [route] });
  return { ...base, open: openAction.key, buttons, menu: [...menu, openAction], menuLabel: t("ui.sidebar.more_actions_for", { name: base.title }) };
}

const tip = (title: string, status: string, detail?: string): string => `${title}: ${status}${detail ? `\n${detail}` : ""}`;

/** What stops this workspace from being used, for the row that names it: a tooltip alone would hide it. */
function workspaceNotice(s: Snapshot, w: Summary, g: Summary): SidebarNotice | undefined {
  if (g.health === "blocked") return { title: overallTitle(s), text: plain(redactReport(computeOverall(s).detail), 240), icon: g.icon, tone: g.tone };
  return s.coordination.problem && !noFolder(s) && w.detail ? { text: w.detail, icon: w.icon, tone: w.tone } : undefined;
}

/** The buttons of the workspace row (the first is the next step) and what its menu adds to them. */
function workspaceActions(s: Snapshot, act: Act): { buttons: SidebarAction[]; menu: SidebarAction[] } {
  const c = s.coordination;
  const pick = act("ws.workspace", "pick", "codemcp.pickWorkspace", t("ui.sidebar.choose_active_workspace"), "list-selection");
  const reconcile = c.state === "blocked" ? [at("block", act("ws.workspace", "reconcile", "codemcp.reconcile", t("presentation.selectors.reconcile"), "debug-restart"))] : [];
  if (c.state === "unknown") {
    // Nothing can be activated without the gateway. One that is still trying needs no step; one that stopped does.
    const update = updateNeeded(s) ? [
      act("ws.workspace", "extension", "codemcp.extension.open", t("presentation.selectors.open_extension_page"), "link-external"),
      act("ws.workspace", "retry", "codemcp.restartGateway", t("presentation.selectors.try_again"), "debug-restart"),
    ] : [];
    const stopped = s.link.state === "failed" || s.link.state === "stopped";
    return { buttons: stopped ? [at("block", act("ws.workspace", "diagnostics", OPEN_CC, t("common.open_diagnostics"), "pulse", { args: ["diagnostics"] }))] : [], menu: update };
  }
  if (noFolder(s)) return { buttons: [...reconcile, at("block", act("ws.workspace", "openFolder", "vscode.openFolder", t("presentation.selectors.open_folder"), "folder"))], menu: [pick] };
  const holds = c.role === "holder";
  // Activating or reconciling is the one thing to do; deactivating is rare and stays a quiet icon.
  const lease = holds
    ? at("icon", act("ws.workspace", "deactivate", "codemcp.deactivate", t("presentation.selectors.deactivate"), "circle-slash"))
    : at("block", act("ws.workspace", "activate", "codemcp.activateHere", t("ui.activate.activate_here"), "play"));
  return { buttons: [...reconcile, lease], menu: [pick] };
}

function workspaceRows(st: UiState, act: Act): SidebarRow[] {
  const snap = st.snapshot;
  const w = workspaceSummary(snap);
  const g = gatewaySummary(snap);
  const c = snap.coordination;
  const holds = c.role === "holder";
  const httpOn = snap.localHttp?.enabled === true;
  const rows: SidebarRow[] = [];

  const { buttons, menu } = workspaceActions(snap, act);
  const notice = workspaceNotice(snap, w, g);
  // Taking the workspace away from another window is named; with no active workspace the button already says it all.
  const status = c.state === "active" && !holds && !noFolder(snap) ? t("presentation.sidebar.active_in_window", { window: plain(c.holderLabel ?? t("presentation.selectors.another_window"), 40) }) : w.status;
  rows.push(row(act, { id: "ws.workspace", kind: "identity", title: w.title, status, ...(c.state === "none" && !c.problem && !noFolder(snap) ? { quiet: true as const } : {}), ...(notice ? { notice } : {}), lead: "folder", tooltip: tip(w.title, status, w.detail), icon: w.icon, tone: w.tone }, "overview", undefined, buttons, [...buttons, ...menu]));

  const gatewayTitle = t("presentation.sidebar.gateway");
  rows.push(row(act, { id: "ws.gateway", kind: "fact", title: gatewayTitle, status: g.status, tooltip: tip(g.title, g.status, g.detail), icon: g.icon, tone: g.tone }, g.health === "connected" ? "connections" : "diagnostics", undefined, [], [
    httpOn
      ? act("ws.gateway", "localHttpOff", "codemcp.localHttp.disable", t("ui.sidebar.turn_off_local_mcp_http"), "debug-stop")
      : act("ws.gateway", "localHttpOn", "codemcp.localHttp.enable", t("ui.sidebar.turn_on_local_mcp_http"), "play"),
    ...(httpOn ? [act("ws.gateway", "copyConnection", "codemcp.mcp.copyConnection", t("ui.activate.copy_connection"), "link")] : []),
    act("ws.gateway", "restart", "codemcp.restartGateway", t("common.restart_gateway"), "debug-restart", { danger: true }),
  ]));

  rows.push(row(act, { id: "ws.connections", kind: "fact", title: t("presentation.pages.authentication"), ...authFact(st) }, "authentication", (st.oauth?.pendingConsents ?? 0) > 0 ? "requests" : undefined, [], [
    act("ws.connections", "review", "codemcp.oauth.reviewPending", t("ui.sidebar.review_pending_connection"), "bell"),
    act("ws.connections", "clients", "codemcp.oauth.showClients", t("ui.sidebar.show_authorized_clients"), "verified"),
    act("ws.connections", "copyUrl", "codemcp.oauth.copyUrl", t("ui.sidebar.copy_oauth_url"), "link"),
  ]));

  const sub = readinessBadge(st);
  const busy = subagentHead(st).note;
  const subagentTitle = t("presentation.pages.subagent");
  rows.push(row(act, { id: "ws.subagent", kind: "fact", title: subagentTitle, status: (st.subagent?.running ?? 0) > 0 ? t("common.running_running", { running: st.subagent!.running }) : sub.label, tooltip: tip(subagentTitle, sub.label, busy), icon: sub.icon, tone: sub.tone }, "subagent"));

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
    const bits = [t("common.running_running", { running: ops.running })];
    if (ops.unknown > 0) bits.push(t("presentation.pages.unknown_outcomes", { count: ops.unknown }));
    else if (ops.blocking > 0) bits.push(t("presentation.sidebar.block_deactivate", { blocking: ops.blocking }));
    if (waiting > 0) bits.push(t("common.approvals_waiting", { count: waiting }));
    const runningPart = t("presentation.sidebar.operations_are", { count: ops.running });
    const blockPart = t("presentation.sidebar.blocking_block", { count: ops.blocking });
    const tooltip = [t("presentation.sidebar.running_deactivate", { runningPart, blockPart }), ops.unknown > 0 ? t("presentation.sidebar.operations_have_an_unknown_outcome", { count: ops.unknown }) : "", waiting > 0 ? t("presentation.sidebar.a_request_is_waiting_for_your") : t("presentation.sidebar.nothing_is_waiting_for_your_answer")].filter(Boolean).join(" ");
    rows.push(row(act, { id: "ws.operations", kind: "fact", title: t("common.operations"), status: bits.join(" · "), tooltip, icon: waiting > 0 ? "bell" : ops.unknown > 0 ? "question" : "pulse", tone: ops.unknown > 0 ? "error" : waiting > 0 || ops.blocking > 0 ? "warn" : "neutral" }, "operations", waiting > 0 ? "approvals" : undefined));
  } else {
    const why = ops.state === "unavailable" ? ops.reason : t("presentation.selectors.waiting_for_the_gateway");
    const base = ops.state === "loading" ? t("common.checking") : t("common.not_available");
    rows.push(row(act, { id: "ws.operations", kind: "fact", title: t("common.operations"), status: waiting > 0 ? `${base} · ${t("common.approvals_waiting", { count: waiting })}` : base, tooltip: why, icon: waiting > 0 ? "bell" : "pulse", tone: waiting > 0 ? "warn" : "neutral" }, "operations", waiting > 0 ? "approvals" : undefined));
  }

  const b = browserSummary(st);
  rows.push(row(act, { id: "browser", kind: "fact", title: b.title, status: b.status, tooltip: tip(b.title, b.status, b.detail), icon: b.tone === "ok" ? "pass" : b.tone === "neutral" ? "circle-outline" : "warning", tone: b.tone }, "browser", undefined, [], [
    act("browser", "test", "codemcp.browser.test", t("ui.sidebar.test_browser"), "beaker"),
    act("browser", "closeAll", "codemcp.browser.closeAll", t("ui.sidebar.close_all_sessions"), "close-all", { danger: true }),
  ]));
  return rows;
}

type Fact = Pick<SidebarRow, "status" | "tooltip" | "icon" | "tone">;

/** Which credentials the gateway accepts, as one value ("OAuth + Bearer"); a consent waiting for an answer is added to it. */
function authFact(st: UiState): Fact {
  const p = st.authPolicy;
  const waiting = st.oauth?.pendingConsents ?? 0;
  const title = t("presentation.pages.authentication");
  if (!p) {
    const status = st.snapshot.link.state === "attached" && st.authPolicyError === undefined ? t("common.checking") : t("common.not_available");
    return { status, tooltip: tip(title, status, st.authPolicyError === undefined ? undefined : plain(st.authPolicyError, 200)), icon: "shield", tone: "neutral" };
  }
  const methods = [p.methods.oauth ? "OAuth" : "", p.methods.bearer ? "Bearer" : ""].filter(Boolean).join(" + ");
  const open = !p.requireAuth || methods === "";
  const value = !p.requireAuth ? t("presentation.sidebar.no_authentication") : methods || t("presentation.sidebar.no_method_enabled");
  const status = waiting > 0 ? `${value} · ${t("common.approvals_waiting", { count: waiting })}` : value;
  const detail = [!p.requireAuth ? noAuthRisk() : "", waiting > 0 ? t("presentation.oauth_page.oauth_connections_are_waiting_for_your", { count: waiting }) : ""].filter(Boolean).join(" ");
  return { status, tooltip: tip(title, value, detail || undefined), icon: waiting > 0 ? "bell" : "warning", tone: open || waiting > 0 ? "warn" : "neutral" };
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
  const current = workspace.rows[0]!;
  const waiting = approvalsWaiting(st);
  const notice = current.notice;
  const announcement = [`${current.title}: ${current.status}`, ...(notice ? [notice.title === undefined ? notice.text : `${notice.title}: ${notice.text}`] : []), ...(waiting > 0 ? [t("common.approvals_waiting", { count: waiting })] : [])].join(". ");
  return { view: { header, workspace, announcement }, commands };
}

/** What a message from the page runs, or nothing: only an action key of the model posted last is honoured. */
export function resolveSidebarAction(model: SidebarModel | undefined, raw: unknown): SidebarCommand | undefined {
  const m = decodeSidebarMessage(raw);
  return m?.type === "action" ? model?.commands.get(m.key) : undefined;
}

/** The rows with their keys resolved to commands: what the test hooks report. */
export function inspectSidebar(model: SidebarModel) {
  const run = (a: SidebarAction) => ({ label: a.label, ...model.commands.get(a.key)! });
  return model.view.workspace.rows.map((r) => ({ id: r.id, label: r.title, description: r.status, icon: r.icon, command: model.commands.get(r.open)!, buttons: r.buttons.map(run), menu: r.menu.map(run) }));
}
