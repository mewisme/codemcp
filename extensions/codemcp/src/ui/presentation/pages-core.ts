// The Operations page. It reads the shared selector the sidebar reads (operationsView), so a
// number can never differ between the two surfaces. Everything shown is sanitized text; every control is a route or
// an allowlisted action, and a control that cannot be used stays visible with the reason as text.
import { t } from "../../i18n.js";
import type { UiState } from "../models.js";
import type { Button } from "./actions.js";
import type { Block, PageHead, Picker, Row } from "./blocks.js";
import { capped } from "./common.js";
import { agoBare, kindWord, plain } from "./copy.js";
import type { ViewState } from "./pages.js";
import { operationsView, type OperationRow } from "./selectors.js";
import { clearLogsButtons, logOf, logsBlocks, openLogButton } from "./logs-blocks.js";

const MAX_ROWS = 100;
/** Up to this many running operations are drawn as cards; beyond it they are rows, and the chosen one opens as a card. */
const MAX_CARDS = 3;
const diagnosticsButton = (): Button => ({ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" });

export const OP_TABS = ["running", "approvals", "logs", "history"] as const;
export type OpTab = (typeof OP_TABS)[number];
export const isOpTab = (v: unknown): v is OpTab => typeof v === "string" && (OP_TABS as readonly string[]).includes(v);

export const OP_KIND_FILTERS = ["all", "call", "process", "test", "debug", "browser", "subagent", "eval_kernel", "eval_cell", "asset"] as const;
export const OP_STATE_FILTERS = ["all", "active", "ended", "unknown"] as const;
const hasTerminal = (r: OperationRow): boolean => r.kind === "process" || r.kind === "test" || (r.kind === "call" && r.title.startsWith("run_command"));
const groupOf = (r: OperationRow): "active" | "ended" | "unknown" => (r.unknown ? "unknown" : r.terminal ? "ended" : "active");
/** A caller's name as a picker value: the page protocol only accepts short plain targets. */
const callerKey = (caller: string): string => caller.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 80) || "_";

const KIND_ICON: Record<string, string> = { call: "tools", process: "terminal", test: "beaker", debug: "debug", browser: "globe", subagent: "hubot", eval_kernel: "server-process", eval_cell: "code", asset: "cloud-download" };

function stopButton(r: OperationRow): Button {
  const b: Button = { label: t("common.stop"), icon: "stop-circle", action: "operation.stop", target: r.id, danger: true };
  if (!r.canStop) b.disabledReason = r.stopReason ?? t("presentation.pages_core.codemcp_cannot_stop_this");
  return b;
}

/** Where to look at what an operation is doing: the Subagent page, its terminal and its log. Never changes the run. */
function openButtons(r: OperationRow, st: UiState): Button[] {
  const out: Button[] = [];
  if (r.kind === "subagent") out.push({ label: t("presentation.pages_core.open_subagent"), icon: "chevron-right", route: "subagent" });
  if (hasTerminal(r)) out.push({ label: t("presentation.pages_core.open_terminal"), icon: "terminal", action: "terminal.open", target: r.id });
  const log = logOf(st.logs?.logs, r);
  if (log) out.push(openLogButton(log));
  return out;
}

const allFacts = (r: OperationRow): { k: string; v: string }[] => [
  { k: t("presentation.pages_core.operation_id"), v: r.id },
  { k: t("common.kind"), v: r.kindLabel },
  { k: t("presentation.pages_core.subtask_of"), v: r.parentId ?? t("common.none_2") },
  { k: t("presentation.pages_core.generation"), v: String(r.generation) },
  { k: t("common.caller"), v: r.caller },
  { k: t("presentation.activity_page.reached_codemcp_through"), v: r.ingress },
  { k: t("common.state"), v: r.stateLabel },
  { k: t("presentation.pages_core.outcome"), v: r.outcome ?? t("presentation.activity_page.not_finished") },
  { k: t("presentation.pages_core.cancellation"), v: r.cancellation },
  { k: t("presentation.pages_core.confirmed"), v: r.confirmation },
  { k: t("presentation.pages_core.started_by"), v: r.owner === "user" ? t("presentation.pages_core.you_codemcp_only_noticed_it_and") : t("presentation.pages_core.an_mcp_client_or_codemcp") },
  { k: t("presentation.pages_core.blocks_deactivate"), v: r.blocking ? t("presentation.pages_core.yes") : t("presentation.pages_core.no") },
  ...(r.output ? [{ k: t("presentation.pages_core.stored_output"), v: r.output }] : []),
];

/** One operation as a card: the few facts that matter, Stop apart from the ways to look at it, the rest folded. */
function operationCard(r: OperationRow, st: UiState, open: boolean): Block {
  const body: Block[] = [{ t: "facts", items: [
    { k: t("common.kind"), v: r.kindLabel },
    { k: t("presentation.activity_page.reached_codemcp_through"), v: r.ingress },
    { k: t("common.time"), v: r.duration },
    { k: t("presentation.pages_core.cancellation"), v: r.cancellation },
  ] }];
  const stop = !r.terminal || r.unknown ? stopButton(r) : undefined;
  if (r.blocking || stop) body.push({ t: "toolbar", label: t("presentation.pages_core.operation_actions"), ...(r.blocking ? { lead: { label: t("presentation.pages_core.blocks_workspace_deactivation"), tone: "warn" as const, icon: "warning" } } : {}), ...(stop ? { buttons: [{ ...stop, link: true }] } : {}) });
  if (stop?.disabledReason !== undefined) body.push({ t: "text", small: true, text: stop.disabledReason });
  if (r.unknown) body.push({ t: "text", tone: "error", text: t("presentation.pages_core.codemcp_lost_track_of_how_this") });
  body.push({ t: "disclosure", summary: t("presentation.pages_core.details_title", { title: r.title }), open, blocks: [{ t: "facts", items: allFacts(r) }] });
  return { t: "card", tone: r.tone, icon: KIND_ICON[r.kind] ?? "pulse", title: r.title, text: `${r.stateLabel} · ${r.caller}`, buttons: openButtons(r, st), body };
}

function operationRows(rows: OperationRow[], st: UiState, v: ViewState): Row[] {
  return capped(rows, MAX_ROWS, (r) => r.id === v.selectedOperation).map((r): Row => {
    const log = logOf(st.logs?.logs, r);
    return {
      id: r.id,
      icon: KIND_ICON[r.kind] ?? "pulse",
      title: r.title,
      text: `${r.kindLabel} · ${r.caller} · ${r.ingress} · ${r.duration}`,
      status: { label: r.stateLabel, tone: r.tone, icon: r.icon },
      ...(log ? { button: openLogButton(log) } : {}),
      go: { label: r.title, action: "ui.operation.select", target: r.id },
      selected: r.id === v.selectedOperation,
    };
  });
}

/** The filters of one tab: a count covers only the rows that tab lists, while every caller stays offered so a choice survives a change of tab. */
function pickers(all: OperationRow[], listed: OperationRow[], v: ViewState, state: boolean): Picker[] {
  const count = (n: number, label: string): string => `${label} (${n})`;
  const out: Picker[] = [
    { id: "op-kind", label: t("common.kind"), value: v.opKind, action: "ui.operation.filterKind", options: OP_KIND_FILTERS.map((k) => ({ value: k, label: k === "all" ? t("presentation.pages_core.all_kinds") : count(listed.filter((r) => r.kind === k).length, kindWord(k) ?? k) })) },
  ];
  const callers = new Map<string, string>();
  for (const r of all) callers.set(callerKey(r.caller), r.caller);
  if (v.opCaller !== "all" && !callers.has(v.opCaller)) callers.set(v.opCaller, v.opCaller);
  out.push({ id: "op-caller", label: t("common.caller"), value: v.opCaller, action: "ui.operation.filterCaller", options: [{ value: "all", label: t("presentation.pages_core.any_caller") }, ...[...callers].map(([value, label]) => ({ value, label }))] });
  if (state) out.push({ id: "op-state", label: t("common.state"), value: v.opState === "active" ? "all" : v.opState, action: "ui.operation.filterState", options: [{ value: "all", label: t("presentation.pages_core.any_state") }, { value: "ended", label: count(listed.filter((r) => groupOf(r) === "ended").length, t("presentation.logs_blocks.ended")) }, { value: "unknown", label: count(listed.filter((r) => groupOf(r) === "unknown").length, t("common.outcome_unknown")) }] });
  return out;
}

const matches = (r: OperationRow, v: ViewState): boolean => (v.opKind === "all" || r.kind === v.opKind) && (v.opCaller === "all" || callerKey(r.caller) === v.opCaller);
const emptyRows = (all: number): { title: string; text: string } => (all === 0
  ? { title: t("presentation.pages_core.no_operations"), text: t("presentation.pages_core.nothing_is_running_and_nothing_has") }
  : { title: t("presentation.pages_core.nothing_matches_these_filters"), text: t("presentation.pages_core.choose_all_kinds_and_all_states") });

type View = Extract<ReturnType<typeof operationsView>, { rows: OperationRow[] }>;

/** The operations as a list whose selected one shows its card beside it, or right under its row when narrow. */
function operationList(label: string, rows: OperationRow[], st: UiState, v: ViewState, empty?: { title: string; text: string }): Block {
  const selected = rows.find((r) => r.id === v.selectedOperation);
  return {
    t: "split", label,
    primary: [{ t: "rows", label, items: operationRows(rows, st, v), ...(empty ? { empty } : {}) }],
    detail: selected ? [operationCard(selected, st, true)] : [],
    ...(selected ? { detailKey: selected.id } : {}),
  };
}

/** A waiting request is one quiet link beside the filters; the Approvals tab already counts them, and the tab is never switched for the reader. */
function approvalsLink(st: UiState): { buttons?: Button[] } {
  const count = st.gatewayApprovals?.length ?? 0;
  return count === 0 ? {} : { buttons: [{ label: t("presentation.pages_core.approvals_wait_for_you", { count }), icon: "bell", action: "ui.operation.tab", target: "approvals", link: true }] };
}

function runningBlocks(view: View, st: UiState, v: ViewState): Block[] {
  const active = view.rows.filter((r) => groupOf(r) === "active");
  const shown = active.filter((r) => matches(r, v));
  const blocks: Block[] = [{ t: "toolbar", label: t("common.operations"), pickers: pickers(view.rows, active, v, false), ...(view.blocking > 0 ? { status: { label: t("presentation.pages_core.operations_block_deactivate", { count: view.blocking }), tone: "warn" as const, icon: "warning" } } : {}), ...approvalsLink(st) }];
  blocks.push({ t: "heading", text: t("presentation.pages_core.active_now"), level: 2 });
  if (shown.length === 0) blocks.push({ t: "rows", label: t("presentation.pages_core.active_now"), items: [], empty: active.length === 0 ? { title: t("presentation.pages_core.nothing_is_running"), text: t("presentation.pages_core.work_an_mcp_client_starts_appears_here") } : emptyRows(active.length) });
  else if (shown.length <= MAX_CARDS) blocks.push(...shown.map((r) => operationCard(r, st, r.id === v.selectedOperation)));
  else {
    blocks.push(operationList(t("presentation.pages_core.active_now"), shown, st, v));
    if (shown.length > MAX_ROWS) blocks.push({ t: "text", small: true, text: t("common.showing_of", { count: MAX_ROWS, total: shown.length }) });
  }
  const holder = st.snapshot.coordination.role === "holder";
  const stopAll: Button = { label: t("presentation.pages_core.stop_deactivate"), icon: "circle-slash", action: "operations.stopEligibleAndDeactivate" };
  const why = !holder ? t("presentation.pages_core.this_window_is_not_the_active")
    : view.blocking === 0 ? t("presentation.pages_core.nothing_blocks_deactivate_use_deactivate")
    : view.eligible === 0 ? t("presentation.pages_core.none_of_the_blocking_operations_can", { blocking: view.blocking })
    : undefined;
  if (why) stopAll.disabledReason = why;
  blocks.push({ t: "heading", text: t("presentation.pages_core.workspace_controls"), level: 2 });
  blocks.push({ t: "rows", label: t("presentation.pages_core.workspace_controls"), items: [{ id: "workspace.deactivate", icon: "folder", title: t("presentation.pages_core.deactivate_workspace"), text: why ?? t("presentation.pages_core.stop_eligible_operations_before_deactivating"), button: stopAll }] });
  blocks.push({ t: "text", small: true, text: t("presentation.pages_core.terminals_only_show_a_run_cleaning") });
  return blocks;
}

function historyBlocks(view: View, st: UiState, v: ViewState): Block[] {
  const done = view.rows.filter((r) => groupOf(r) !== "active");
  const shown = done.filter((r) => matches(r, v) && (v.opState === "all" || v.opState === "active" || groupOf(r) === v.opState));
  const blocks: Block[] = [{ t: "toolbar", label: t("common.operations"), pickers: pickers(view.rows, done, v, true), ...approvalsLink(st) }];
  blocks.push(operationList(t("common.operations"), shown, st, v, emptyRows(done.length)));
  if (shown.length > MAX_ROWS) blocks.push({ t: "text", small: true, text: t("common.showing_of", { count: MAX_ROWS, total: shown.length }) });
  else if (view.total > view.rows.length) blocks.push({ t: "text", small: true, text: t("presentation.logs_blocks.showing_the_newest_of", { count: view.rows.length, count2: view.total }) });
  return blocks;
}

function approvalBlocks(st: UiState): Block[] {
  const pending = st.gatewayApprovals;
  if (!pending) return [{ t: "text", small: true, text: st.gatewayApprovalsError ? t("presentation.pages_core.waiting_approvals_could_not_be_listed", { listed: plain(st.gatewayApprovalsError, 160) }) : t("presentation.pages_core.checking_for_approvals_that_wait_for") }];
  const blocks: Block[] = [{
    t: "rows", label: t("presentation.pages_core.approvals_waiting"),
    items: pending.slice(0, MAX_ROWS).map((p): Row => ({ id: `approval.${plain(p.approvalId, 40)}`, icon: "bell", title: plain(p.tool, 60), text: t("presentation.pages_core.value_waiting_waiting", { value: plain(p.principal, 40), waiting: agoBare(st.now - p.createdAt) }), status: { label: t("common.waiting_for_you"), tone: "warn", icon: "bell" } })),
    empty: { title: t("presentation.pages_core.no_approvals_waiting"), text: t("presentation.pages_core.when_the_permission_mode_asks_first") },
  }];
  if (pending.length > 0) blocks.push({ t: "text", small: true, text: t("presentation.pages_core.answer_in_the_editor_s_prompt") });
  return blocks;
}

/** Refresh stays in sight; clearing finished terminals and logs is maintenance. */
export function operationsHead(st: UiState): PageHead {
  return {
    buttons: [{ label: t("presentation.pages_core.refresh"), icon: "refresh", action: "data.refresh", iconOnly: true }],
    menu: { label: t("presentation.pages_core.maintenance"), items: [{ label: t("presentation.pages_core.clean_finished_terminals"), icon: "clear-all", action: "terminals.cleanup" }, ...clearLogsButtons(st.logs)] },
  };
}

export function operationsPage(st: UiState, v: ViewState): Block[] {
  const view = operationsView(st);
  const pending = st.gatewayApprovals;
  const ready = view.state === "unavailable" || view.state === "loading" ? undefined : view;
  const running = ready?.rows.filter((r) => groupOf(r) === "active").length;
  const tab = (id: OpTab, label: string, count: number | undefined) => ({ label, ...(count === undefined ? {} : { count }), action: "ui.operation.tab" as const, target: id, active: v.opTab === id });
  const blocks: Block[] = [{ t: "filters", tabs: true, label: t("common.operations"), items: [
    tab("running", t("common.running"), running),
    tab("approvals", t("presentation.pages_core.approvals"), pending?.length),
    tab("logs", t("forms.registry.execution_logs"), undefined),
    tab("history", t("presentation.pages_core.history"), undefined),
  ] }];
  if (view.state === "unavailable") {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages_core.operations_are_unavailable"), text: view.reason, actions: [diagnosticsButton()] });
  } else if (view.state === "loading") {
    blocks.push({ t: "banner", tone: "neutral", icon: "sync", title: t("presentation.pages_core.checking_operations"), text: t("presentation.pages_core.waiting_for_the_gateway_to_say") });
  } else {
    if (view.quiescing) blocks.push({ t: "banner", tone: "warn", icon: "watch", title: t("presentation.pages_core.codemcp_is_winding_down"), text: t("presentation.pages_core.it_accepts_no_new_changes_or") });
    if (!view.hostAnswered) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages_core.the_workspace_host_did_not_answer"), text: t("presentation.pages_core.processes_tests_and_debug_sessions") });
    if (view.total > view.rows.length) blocks.push({ t: "text", small: true, tone: "warn", text: t("presentation.pages_core.of_operations_are_listed_counts_and", { count: view.rows.length, total: view.total }) });
    if (view.unknown > 0) blocks.push({ t: "card", tone: "error", icon: "question", title: t("presentation.pages_core.operations_have_an_unknown_outcome", { count: view.unknown }), buttons: [{ label: t("presentation.pages_core.reconcile_workspace"), icon: "debug-restart", action: "workspace.reconcile", danger: true }], body: [{ t: "disclosure", summary: t("common.details"), blocks: [{ t: "text", small: true, text: t("presentation.pages_core.codemcp_lost_track_of_how_these") }] }] });
  }
  // Where there is no filter line to hold it (no operations yet, the logs), the link stands on its own.
  const link = approvalsLink(st).buttons;
  if (link && v.opTab !== "approvals" && (v.opTab === "logs" || !ready)) blocks.push({ t: "buttons", label: t("presentation.pages_core.approvals"), items: link });
  switch (v.opTab) {
    case "running": if (ready) blocks.push(...runningBlocks(ready, st, v)); break;
    case "history": if (ready) blocks.push(...historyBlocks(ready, st, v)); break;
    case "approvals": blocks.push(...approvalBlocks(st)); break;
    case "logs": blocks.push(...logsBlocks(st)); break;
  }
  return blocks;
}
