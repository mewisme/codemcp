// The Operations and Permissions pages. Both read the shared selectors the sidebar reads (operationsView, policyView), so a
// number or a mode can never differ between the two surfaces. Everything shown is sanitized text; every control is a route or
// an allowlisted action, and a control that cannot be used stays visible with the reason as text.
import { t } from "../../i18n.js";
import type { UiState } from "../models.js";
import type { Button } from "./actions.js";
import type { Block, Cell, GridRow } from "./blocks.js";
import { CATEGORIES, agoBare, categoryHelp, categoryWord, fullControlWarning, kindWord, modeFallbacks, plain, verdictWord } from "./copy.js";
import type { ViewState } from "./pages.js";
import { operationsView, policyView, type OperationRow } from "./selectors.js";
import { clearLogsButtons, logOf, logsBlocks, openLogButton } from "./logs-blocks.js";

const MAX_ROWS = 100;
const diagnosticsButton = (): Button => ({ label: t("common.open_diagnostics"), icon: "pulse", route: "diagnostics" });

export const OP_KIND_FILTERS = ["all", "call", "process", "test", "debug", "browser", "chat_task", "managed_agent", "eval_kernel", "eval_cell", "asset"] as const;
export const OP_STATE_FILTERS = ["all", "active", "ended", "unknown"] as const;
function stateFilterLabel(s: string): string {
  switch (s) {
    case "all": return t("common.all");
    case "active": return t("common.active");
    case "ended": return t("presentation.logs_blocks.ended");
    case "unknown": return t("common.outcome_unknown");
    default: return s;
  }
}
const hasTerminal = (r: OperationRow): boolean => r.kind === "process" || r.kind === "test" || (r.kind === "call" && r.title.startsWith("run_command"));
const groupOf = (r: OperationRow): "active" | "ended" | "unknown" => (r.unknown ? "unknown" : r.terminal ? "ended" : "active");

function stopButton(r: OperationRow): Button {
  const b: Button = { label: t("common.stop"), icon: "stop-circle", action: "operation.stop", target: r.id, danger: true };
  if (!r.canStop) b.disabledReason = r.stopReason ?? t("presentation.pages_core.codemcp_cannot_stop_this");
  return b;
}

function detailBlocks(r: OperationRow, st: UiState): Block[] {
  const blocks: Block[] = [{ t: "heading", text: t("presentation.pages_core.details_title", { title: r.title }), level: 3 }];
  blocks.push({ t: "facts", items: [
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
  ] });
  const actions: Button[] = [];
  if (!r.terminal) actions.push(stopButton(r));
  // Only runs that have a terminal: a command call, a process or a test. Showing it never changes the run.
  if (hasTerminal(r)) actions.push({ label: t("presentation.pages_core.open_terminal"), icon: "terminal", action: "terminal.open", target: r.id });
  const log = logOf(st.logs?.logs, r);
  if (log) actions.push(openLogButton(log));
  if (actions.length > 0) blocks.push({ t: "buttons", label: t("presentation.pages_core.operation_actions"), layout: "fluid", items: actions });
  if (r.unknown) blocks.push({ t: "text", tone: "error", text: t("presentation.pages_core.codemcp_lost_track_of_how_this") });
  return blocks;
}

export function operationsPage(st: UiState, v: ViewState): Block[] {
  const view = operationsView(st);
  const blocks: Block[] = [];
  if (view.state === "unavailable") {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages_core.operations_are_unavailable"), text: view.reason, actions: [diagnosticsButton()] });
  } else if (view.state === "loading") {
    blocks.push({ t: "banner", tone: "neutral", icon: "sync", title: t("presentation.pages_core.checking_operations"), text: t("presentation.pages_core.waiting_for_the_gateway_to_say") });
  } else {
    blocks.push({
      t: "banner", tone: view.unknown > 0 ? "error" : view.blocking > 0 ? "warn" : "neutral", icon: view.running > 0 ? "sync" : "pass",
      title: view.total === 0 ? t("presentation.pages_core.no_operations_yet") : view.running === 0 ? t("presentation.pages_core.nothing_is_running") : t("presentation.pages_core.operations_are_running", { count: view.running }),
      text: `${view.blocking === 0 ? t("presentation.pages_core.nothing_blocks_deactivate") : t("presentation.pages_core.operations_block_deactivate", { count: view.blocking })}${view.unknown > 0 ? ` ${t("presentation.pages_core.ended_with_an_unknown_outcome", { unknown: view.unknown })}` : ""}`,
    });
    if (view.quiescing) blocks.push({ t: "banner", tone: "warn", icon: "watch", title: t("presentation.pages_core.codemcp_is_winding_down"), text: t("presentation.pages_core.it_accepts_no_new_changes_or") });
    if (!view.hostAnswered) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages_core.the_workspace_host_did_not_answer"), text: t("presentation.pages_core.processes_tests_debug_sessions_and_chat") });
    if (view.total > view.rows.length) blocks.push({ t: "banner", tone: "warn", icon: "list-flat", title: t("presentation.pages_core.only_part_of_the_list_is"), text: t("presentation.pages_core.of_operations_are_listed_counts_and", { count: view.rows.length, total: view.total }) });
    if (view.unknown > 0) blocks.push({ t: "banner", tone: "error", icon: "question", title: t("presentation.pages_core.operations_have_an_unknown_outcome", { count: view.unknown }), text: t("presentation.pages_core.codemcp_lost_track_of_how_these"), actions: [{ label: t("presentation.pages_core.reconcile_workspace"), icon: "debug-restart", action: "workspace.reconcile", danger: true }] });
    const holder = st.snapshot.coordination.role === "holder";
    const stopAll: Button = { label: t("presentation.pages_core.stop_deactivate"), icon: "circle-slash", action: "operations.stopEligibleAndDeactivate", primary: view.eligible > 0 };
    const why = !holder ? t("presentation.pages_core.this_window_is_not_the_active")
      : view.blocking === 0 ? t("presentation.pages_core.nothing_blocks_deactivate_use_deactivate")
      : view.eligible === 0 ? t("presentation.pages_core.none_of_the_blocking_operations_can", { blocking: view.blocking })
      : undefined;
    if (why) stopAll.disabledReason = why;
    blocks.push({ t: "buttons", label: t("presentation.pages_core.operations_actions"), layout: "fluid", items: [stopAll, { label: t("presentation.pages_core.clean_finished_terminals"), icon: "clear-all", action: "terminals.cleanup" }, ...clearLogsButtons(st.logs), { label: t("presentation.pages_core.refresh"), icon: "refresh", action: "data.refresh" }] });
    blocks.push({ t: "text", small: true, text: t("presentation.pages_core.terminals_only_show_a_run_cleaning") });

    const kindCount = (k: string): number => (k === "all" ? view.rows.length : view.rows.filter((r) => r.kind === k).length);
    const stateCount = (s: string): number => (s === "all" ? view.rows.length : view.rows.filter((r) => groupOf(r) === s).length);
    blocks.push({ t: "filters", label: t("common.kind"), items: OP_KIND_FILTERS.map((k) => ({ label: k === "all" ? t("presentation.pages_core.all_kinds") : (kindWord(k) ?? k), count: kindCount(k), action: "ui.operation.filterKind" as const, target: k, active: v.opKind === k })) });
    blocks.push({ t: "filters", label: t("common.state"), items: OP_STATE_FILTERS.map((s) => ({ label: stateFilterLabel(s), count: stateCount(s), action: "ui.operation.filterState" as const, target: s, active: v.opState === s })) });

    const shown = view.rows.filter((r) => (v.opKind === "all" || r.kind === v.opKind) && (v.opState === "all" || groupOf(r) === v.opState));
    const cell = (text: string, extra: Partial<Cell> = {}): Cell => ({ text, ...extra });
    const rows: GridRow[] = shown.slice(0, MAX_ROWS).map((r): GridRow => {
      const log = logOf(st.logs?.logs, r);
      const actions = [...(r.terminal && !r.unknown ? [] : [stopButton(r)]), ...(log ? [openLogButton(log)] : [])];
      return {
        id: r.id,
        selected: r.id === v.selectedOperation,
        select: { label: r.title, action: "ui.operation.select", target: r.id },
        cells: [
          cell(r.title, { strong: true }), cell(r.kindLabel), cell(r.caller), cell(r.ingress),
          cell(r.stateLabel, { icon: r.icon, tone: r.tone }), cell(r.duration), cell(r.cancellation), cell(r.confirmation, { icon: r.confirmed ? "check" : "circle-outline" }),
        ],
        ...(actions.length > 0 ? { actions } : {}),
      };
    });
    blocks.push({
      t: "grid", label: t("common.operations"), head: [t("presentation.activity_page.operation"), t("common.kind"), t("common.caller"), t("presentation.pages_core.reached_through"), t("common.state"), t("common.time"), t("presentation.pages_core.cancellation"), t("presentation.pages_core.confirmed")], rows,
      empty: view.rows.length === 0
        ? { title: t("presentation.pages_core.no_operations"), text: t("presentation.pages_core.nothing_is_running_and_nothing_has") }
        : { title: t("presentation.pages_core.nothing_matches_these_filters"), text: t("presentation.pages_core.choose_all_kinds_and_all_states") },
    });
    if (shown.length > MAX_ROWS) blocks.push({ t: "text", small: true, text: t("common.showing_of", { count: MAX_ROWS, total: shown.length }) });
    else if (view.total > view.rows.length) blocks.push({ t: "text", small: true, text: t("presentation.logs_blocks.showing_the_newest_of", { count: view.rows.length, count2: view.total }) });
    const selected = view.rows.find((r) => r.id === v.selectedOperation);
    if (selected) blocks.push(...detailBlocks(selected, st));
  }

  blocks.push({ t: "heading", text: t("presentation.pages_core.approvals_waiting"), level: 2 });
  const pending = st.gatewayApprovals;
  if (!pending) {
    blocks.push({ t: "text", small: true, text: st.gatewayApprovalsError ? t("presentation.pages_core.waiting_approvals_could_not_be_listed", { listed: plain(st.gatewayApprovalsError, 160) }) : t("presentation.pages_core.checking_for_approvals_that_wait_for") });
  } else {
    blocks.push({
      t: "list", label: t("presentation.pages_core.approvals_waiting"),
      items: pending.slice(0, MAX_ROWS).map((p) => ({ id: `approval.${plain(p.approvalId, 40)}`, title: plain(p.tool, 60), subtitle: t("presentation.pages_core.value_waiting_waiting", { value: plain(p.principal, 40), waiting: agoBare(st.now - p.createdAt) }), status: { label: t("common.waiting_for_you"), tone: "warn" as const, icon: "bell" } })),
      empty: { title: t("presentation.pages_core.no_approvals_waiting"), text: t("presentation.pages_core.when_the_permission_mode_asks_first") },
    });
    if (pending.length > 0) blocks.push({ t: "text", small: true, text: t("presentation.pages_core.answer_in_the_editor_s_prompt") });
  }
  blocks.push(...logsBlocks(st));
  return blocks;
}

// ------------------------------------------------------------------------------------------------ permissions

export function permissionsPage(st: UiState): Block[] {
  const view = policyView(st);
  const blocks: Block[] = [];
  if (view.state === "unavailable") {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.pages_core.the_permission_mode_is_unavailable"), text: view.reason, actions: [diagnosticsButton()] });
    blocks.push({ t: "heading", text: t("presentation.pages_core.the_presets"), level: 2 }, { t: "steps", label: t("presentation.pages_core.permission_presets"), bullets: true, items: Object.values(modeFallbacks()).map((m) => `${m.label}: ${m.text}`) });
    return blocks;
  }
  if (view.state === "loading") {
    blocks.push({ t: "banner", tone: "neutral", icon: "sync", title: t("presentation.pages_core.checking_the_permission_mode"), text: t("presentation.pages_core.waiting_for_the_gateway_the_mode") });
    return blocks;
  }
  const p = view.policy;
  blocks.push({
    t: "banner", tone: view.fullControl ? "warn" : "neutral",
    icon: view.fullControl ? "warning" : "shield",
    title: t("presentation.pages_core.current_mode", { label: view.label }),
    text: view.fullControl ? `${view.meaning} ${fullControlWarning()}` : `${view.meaning} ${t("presentation.pages_core.choosing_full_control_asks_you_to")}`,
  });
  blocks.push({ t: "radios", label: t("common.permission_mode"),
    hint: t("presentation.pages_core.applies_to_this_workspace_right_away"),
    action: "permissions.setMode",
    items: p.modes.map((m) => ({ id: m.id, label: plain(modeFallbacks()[m.id]?.label ?? m.label, 40), text: plain(modeFallbacks()[m.id]?.text ?? m.description, 200), checked: m.id === p.mode })) });
  const reset: Button = { label: t("presentation.pages_core.reset_to_default_ask_for_approval"), icon: "discard", action: "permissions.reset" };
  if (view.isDefault) reset.disabledReason = t("presentation.pages_core.already_using_the_default_ask_for");
  blocks.push({ t: "buttons", label: t("presentation.pages_core.permission_actions"), items: [reset] });

  blocks.push({ t: "heading", text: t("presentation.pages_core.what_each_mode_does"), level: 2 });
  const col = Math.max(0, p.modes.findIndex((m) => m.id === p.mode)) + 1;
  const verdict = (value: string | undefined): Cell => {
    const v = value ? verdictWord(value) : undefined;
    return v ? { text: v.word, icon: v.icon, tone: value === "deny" ? "error" : value === "allow" ? "ok" : "warn" } : { text: t("common.unknown_2"), icon: "question", tone: "neutral" };
  };
  blocks.push({
    t: "grid", label: t("presentation.pages_core.capabilities_by_permission_mode"), highlightCol: col, pagination: false,
    head: [t("common.capability"), ...p.modes.map((m) => (m.id === p.mode ? t("presentation.pages_core.value_current", { value: plain(modeFallbacks()[m.id]?.label ?? m.label, 40) }) : plain(modeFallbacks()[m.id]?.label ?? m.label, 40))), t("common.details")],
    rows: CATEGORIES.map((c): GridRow => ({ id: `matrix.${c}`, cells: [{ text: categoryWord(c), strong: true }, ...p.modes.map((m) => verdict(p.matrix[m.id]?.[c])), { text: categoryHelp(c) }] })),
  });
  blocks.push({ t: "text", small: true,
    text: t("presentation.pages_core.allow_runs_ask_opens_a_prompt") });
  blocks.push({ t: "heading", text: t("presentation.pages_core.still_restricted_in_every_mode"), level: 2 });
  blocks.push({ t: "steps", label: t("presentation.pages_core.restrictions_that_apply_in_every_mode"), bullets: true, items: p.restrictions.slice(0, 12).map((r) => plain(r, 240)) });
  blocks.push({ t: "heading", text: t("presentation.pages_core.connections_and_scopes"), level: 2 });
  blocks.push({ t: "text", text: t("presentation.pages_core.the_mode_only_decides_whether_a") });
  return blocks;
}