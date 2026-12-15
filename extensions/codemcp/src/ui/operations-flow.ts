// What happens when the person stops an operation, deactivates, reconciles or changes the permission mode. Free of `vscode`
// so the rules can be tested: every one of these asks through a native Quick Pick (never a modal), the gateway is called only
// after an explicit choice, dismissing or Cancel does nothing, and no message claims more than the gateway reported.
import { t } from "../i18n.js";
import type { OperationView } from "./models.js";
import { isModeId, MODE_IDS, type ModeId } from "./presentation/actions.js";
import { fullControlWarning, modeFallbacks } from "./presentation/copy.js";
import { operationRow, type OperationRow } from "./presentation/selectors.js";

/** One line of a Quick Pick. A line without a `value` (or a separator) is information: choosing it does nothing. */
export interface Choice<T> { label: string; description?: string; detail?: string; value?: T; separator?: boolean }

export interface FlowUi {
  /** A native Quick Pick. Resolves `undefined` when dismissed or when an information line was chosen. The first line is the default. */
  choose<T>(title: string, placeholder: string, items: Choice<T>[]): Promise<T | undefined>;
  info(message: string): void;
  warn(message: string): void;
}

/** The window's side of the single-active-workspace protocol (see coordination.ts). */
export interface FlowCoordination {
  deactivate(opts?: { stopEligible?: boolean }): Promise<Record<string, unknown>>;
  /** `acknowledged` must be true: the person has checked for themselves that nothing the unknown operations did is still going on. */
  reconcile(acknowledged: boolean): Promise<Record<string, unknown>>;
}

export interface FlowDeps {
  gateway(method: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  ui: FlowUi;
  now(): number;
  openOperations(): void;
  /** Fetches the facts a command just changed. */
  refresh(): Promise<void>;
}

const sep = <T>(label: string): Choice<T> => ({ label, separator: true });

function item<T>(r: OperationRow): Choice<T> {
  return {
    label: `${r.kindLabel}: ${r.title}`,
    description: t("ui.operations_flow.caller_caller_value_statelabel", { caller: r.caller, value: r.terminal ? t("ui.log_viewer.ended") : t("ui.operations_flow.running_duration", { duration: r.duration }), stateLabel: r.stateLabel }),
    detail: r.canStop ? t("ui.operations_flow.codemcp_can_stop_this") : t("ui.operations_flow.codemcp_cannot_stop_this", { detail: r.stopReason ?? t("ui.operations_flow.no_reason_was_given") }),
  };
}

function byKind(rows: OperationRow[]): string {
  const n = new Map<string, number>();
  for (const r of rows) n.set(r.kindLabel.toLowerCase(), (n.get(r.kindLabel.toLowerCase()) ?? 0) + 1);
  return [...n].map(([k, c]) => `${c} ${k}`).join(", ");
}

async function blockers(d: FlowDeps): Promise<OperationView[] | undefined> {
  try {
    const r = await d.gateway("operations.blockers", {});
    return Array.isArray(r["blockers"]) ? (r["blockers"] as OperationView[]) : undefined;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------------------------------------ stop one

export type StopOutcome = "stopped" | "requested" | "cancelled" | "refused";

/** Stops one operation after the person confirmed it. "Requested" and "confirmed" are told apart in the message. */
export async function stopOperation(d: FlowDeps, op: OperationView): Promise<StopOutcome> {
  const r = operationRow(op, d.now());
  if (!r.canStop) {
    d.ui.warn(t("ui.operations_flow.codemcp_cannot_stop", { title: r.title, detail: r.stopReason ?? t("ui.operations_flow.it_cannot_be_stopped") }));
    return "refused";
  }
  const go = await d.ui.choose<boolean>(t("ui.operations_flow.stop_stop_2", { stop: r.kindLabel.toLowerCase() }), t("ui.operations_flow.cancel_keeps_it_running_dismissing_this"), [
    { label: t("ui.confirm_pick.cancel"), description: t("ui.operations_flow.keep_it_running"), value: false },
    { label: t("ui.operations_flow.stop_stop", { stop: r.kindLabel.toLowerCase() }), description: t("ui.operations_flow.caller_running", { title: r.title, caller: r.caller, duration: r.duration }), detail: t("ui.operations_flow.codemcp_asks_it_to_end_and"), value: true },
  ]);
  if (go !== true) return "cancelled";
  const res = await d.gateway("operations.stop", { id: op.id });
  await d.refresh();
  if (res["confirmed"] === true) {
    d.ui.info(t("ui.operations_flow.stopped_title", { title: r.title }));
    return "stopped";
  }
  d.ui.info(t("ui.operations_flow.stop_requested_for_it_is_not", { title: r.title }));
  return "requested";
}

// ------------------------------------------------------------------------------------------------ deactivate

export type DeactivateOutcome = "deactivated" | "cancelled" | "opened" | "blocked";

/** Offers the blockers of a refused Deactivate. Nothing is stopped until the person picks Stop eligible & Deactivate. */
async function offerBlockers(d: FlowDeps, c: FlowCoordination, list: OperationView[]): Promise<DeactivateOutcome> {
  const rows = list.map((o) => operationRow(o, d.now()));
  const eligible = rows.filter((r) => r.canStop);
  const pick = await d.ui.choose<"stop" | "open" | "cancel">(
    t("ui.operations_flow.deactivate_is_blocked_by_running_operations", { count: rows.length }),
    t("ui.operations_flow.nothing_has_been_stopped_choose_what"),
    [
      { label: t("ui.operations_flow.stop_eligible_deactivate"), description: eligible.length > 0 ? t("ui.operations_flow.of_can_be_stopped_by_codemcp", { count: eligible.length, count2: rows.length, value: byKind(eligible) }) : t("ui.operations_flow.none_of_them_can_be_stopped"), value: "stop" },
      { label: t("ui.operations_flow.open_operations"), description: t("ui.operations_flow.look_at_each_one_in_the"), value: "open" },
      { label: t("ui.confirm_pick.cancel"), description: t("ui.operations_flow.stay_active"), value: "cancel" },
      sep(t("ui.operations_flow.blocking_operations")),
      ...rows.map((r) => item<"stop" | "open" | "cancel">(r)),
    ],
  );
  if (pick === "open") { d.openOperations(); return "opened"; }
  if (pick !== "stop") return "cancelled";
  if (eligible.length === 0) {
    d.ui.warn(t("ui.operations_flow.none_of_the_blocking_operations_can"));
    return "blocked";
  }
  return deactivate(d, c, true);
}

/** Asks the gateway to deactivate. A refusal because work is still running turns into the blocker list; success is claimed only when the gateway said so. */
async function deactivate(d: FlowDeps, c: FlowCoordination, stopEligible: boolean): Promise<DeactivateOutcome> {
  try {
    await c.deactivate(stopEligible ? { stopEligible: true } : undefined);
  } catch (e) {
    // A refusal because work is still running arrives as InvalidRequest (the gateway's Busy); anything else (not the active window, a lost link) is not about blockers.
    if ((e instanceof Error ? Reflect.get(e, "code") : undefined) !== "InvalidRequest") throw e;
    await d.refresh();
    const list = await blockers(d);
    if (list && list.length > 0) {
      if (stopEligible) d.ui.warn(t("ui.operations_flow.deactivate_did_not_complete_operations_are", { count: list.length }));
      return offerBlockers(d, c, list);
    }
    throw e;
  }
  await d.refresh();
  if (stopEligible) d.ui.info(t("ui.operations_flow.stopped_what_codemcp_could_stop_and"));
  return "deactivated";
}

/** The Deactivate command. */
export function deactivateFlow(d: FlowDeps, c: FlowCoordination): Promise<DeactivateOutcome> {
  return deactivate(d, c, false);
}

/** `Stop eligible & Deactivate`: lists what would be stopped and what cannot be, and asks before anything is touched. */
export async function stopEligibleAndDeactivate(d: FlowDeps, c: FlowCoordination): Promise<DeactivateOutcome> {
  const list = (await blockers(d)) ?? [];
  const rows = list.map((o) => operationRow(o, d.now()));
  const eligible = rows.filter((r) => r.canStop);
  const stuck = rows.filter((r) => !r.canStop);
  const go = await d.ui.choose<boolean>(
    t("ui.operations_flow.stop_eligible_operations_and_deactivate"),
    t("ui.operations_flow.cancel_keeps_everything_as_it_is"),
    [
      { label: t("ui.confirm_pick.cancel"), description: t("ui.operations_flow.keep_everything_running_and_stay_active"), value: false },
      {
        label: t("ui.operations_flow.stop_eligible_deactivate"),
        description: eligible.length === 0 ? t("ui.operations_flow.nothing_to_stop_deactivate_this_workspace") : t("ui.operations_flow.stop_then_deactivate", { count: eligible.length, value: byKind(eligible) }),
        detail: stuck.length > 0 ? t("ui.operations_flow.cannot_be_stopped_by_codemcp_and", { count: stuck.length }) : t("ui.operations_flow.unknown_outcomes_are_never_cleared_by"),
        value: true,
      },
      ...(eligible.length > 0 ? [sep<boolean>(t("ui.operations_flow.will_be_stopped")), ...eligible.map((r) => item<boolean>(r))] : []),
      ...(stuck.length > 0 ? [sep<boolean>(t("ui.operations_flow.cannot_be_stopped_by_codemcp")), ...stuck.map((r) => item<boolean>(r))] : []),
    ],
  );
  if (go !== true) return "cancelled";
  return deactivate(d, c, true);
}

// ------------------------------------------------------------------------------------------------ reconcile

export type ReconcileOutcome = "reconciled" | "cancelled";

/** Reconciles a blocked workspace only after the person confirmed, with the unknown operations in front of them, that they checked. */
export async function reconcileFlow(d: FlowDeps, c: FlowCoordination): Promise<ReconcileOutcome> {
  let unknown: OperationView[] = [];
  try {
    const r = await d.gateway("operations.list", { state: "unknown", limit: 100 });
    if (Array.isArray(r["items"])) unknown = r["items"] as OperationView[];
  } catch {
    /* the confirmation still explains what reconciling means */
  }
  const rows = unknown.map((o) => operationRow(o, d.now()));
  const ok = await d.ui.choose<boolean>(
    t("ui.operations_flow.reconcile_this_workspace"),
    t("ui.operations_flow.only_continue_after_you_checked_for"),
    [
      { label: t("ui.confirm_pick.cancel"), description: t("ui.operations_flow.leave_the_workspace_as_it_is"), value: false },
      {
        label: t("ui.operations_flow.i_checked_reconcile_workspace"),
        description: rows.length > 0 ? (t("ui.operations_flow.unknown_outcomes_will_be_marked_reconciled", { count: rows.length })) : t("ui.operations_flow.no_unknown_operation_is_listed_the"),
        detail: t("ui.operations_flow.make_sure_no_command_or_process"),
        value: true,
      },
      ...(rows.length > 0 ? [sep<boolean>(t("ui.operations_flow.operations_with_an_unknown_outcome")), ...rows.map((r) => item<boolean>(r))] : []),
    ],
  );
  if (ok !== true) return "cancelled";
  await c.reconcile(true);
  await d.refresh();
  d.ui.info(t("ui.operations_flow.workspace_reconciled_the_unknown_outcomes_are"));
  return "reconciled";
}

// ------------------------------------------------------------------------------------------------ permission mode

export type ModeOutcome = "set" | "cancelled";

/** Changes the permission mode. Only Full Control asks, with Cancel as the default; every other mode applies directly. */
export async function setMode(d: FlowDeps, mode: ModeId): Promise<ModeOutcome> {
  const label = modeFallbacks()[mode]?.label ?? mode;
  if (mode === "full_control") {
    const go = await d.ui.choose<boolean>(t("ui.operations_flow.turn_on_full_control"), t("ui.operations_flow.cancel_is_the_default_dismissing_this"), [
      { label: t("ui.confirm_pick.cancel"), description: t("ui.operations_flow.keep_the_current_permission_mode"), value: false },
      { label: t("ui.operations_flow.enable_full_control"), description: t("ui.operations_flow.nothing_will_ask_you_before_it"), detail: fullControlWarning(), value: true },
    ]);
    if (go !== true) return "cancelled";
    await d.gateway("policy.set", { mode, confirmed: true });
  } else {
    await d.gateway("policy.set", { mode });
  }
  await d.refresh();
  d.ui.info(t("ui.operations_flow.permission_mode", { label }));
  return "set";
}

/** The Command Palette entry: the five presets in one list. */
export async function chooseMode(d: FlowDeps, current: string | undefined): Promise<ModeId | undefined> {
  const fallback = modeFallbacks();
  const pick = await d.ui.choose<ModeId>(t("common.permission_mode"), t("ui.operations_flow.what_may_mcp_clients_do_in"), MODE_IDS.map((id) => ({
    label: `${fallback[id]?.label ?? id}${id === current ? ` ${t("ui.operations_flow.current")}` : ""}`,
    description: id === "ask" ? t("ui.browser_settings.default") : undefined,
    detail: fallback[id]?.text,
    value: id,
  } as Choice<ModeId>)));
  return isModeId(pick) ? pick : undefined;
}
