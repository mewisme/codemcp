// What happens when the person stops an operation, deactivates, reconciles or changes the permission mode. Free of `vscode`
// so the rules can be tested: every one of these asks through a native Quick Pick (never a modal), the gateway is called only
// after an explicit choice, dismissing or Cancel does nothing, and no message claims more than the gateway reported.
import { tr } from "../i18n.js";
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
    description: tr("caller {0} · {1} · {2}", r.caller, r.terminal ? tr("ended") : tr("running {0}", r.duration), r.stateLabel),
    detail: r.canStop ? tr("CodeMCP can stop this.") : tr("CodeMCP cannot stop this: {0}", r.stopReason ?? tr("no reason was given")),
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
    d.ui.warn(tr("CodeMCP cannot stop “{0}”: {1}", r.title, r.stopReason ?? tr("it cannot be stopped")));
    return "refused";
  }
  const go = await d.ui.choose<boolean>(tr("Stop {0}?", r.kindLabel.toLowerCase()), tr("Cancel keeps it running. Dismissing this does nothing."), [
    { label: tr("Cancel"), description: tr("Keep it running"), value: false },
    { label: tr("Stop {0}", r.kindLabel.toLowerCase()), description: tr("{0} · caller {1} · running {2}", r.title, r.caller, r.duration), detail: tr("CodeMCP asks it to end and then tells you whether the end was actually observed."), value: true },
  ]);
  if (go !== true) return "cancelled";
  const res = await d.gateway("operations.stop", { id: op.id });
  await d.refresh();
  if (res["confirmed"] === true) {
    d.ui.info(tr("Stopped: {0}.", r.title));
    return "stopped";
  }
  d.ui.info(tr("Stop requested for “{0}”. It is not confirmed yet: the Operations page shows it as requested until its end is observed.", r.title));
  return "requested";
}

// ------------------------------------------------------------------------------------------------ deactivate

export type DeactivateOutcome = "deactivated" | "cancelled" | "opened" | "blocked";

/** Offers the blockers of a refused Deactivate. Nothing is stopped until the person picks Stop eligible & Deactivate. */
async function offerBlockers(d: FlowDeps, c: FlowCoordination, list: OperationView[]): Promise<DeactivateOutcome> {
  const rows = list.map((o) => operationRow(o, d.now()));
  const eligible = rows.filter((r) => r.canStop);
  const pick = await d.ui.choose<"stop" | "open" | "cancel">(
    rows.length === 1 ? tr("Deactivate is blocked by 1 running operation") : tr("Deactivate is blocked by {0} running operations", rows.length),
    tr("Nothing has been stopped. Choose what to do."),
    [
      { label: tr("Stop eligible & Deactivate"), description: eligible.length > 0 ? tr("{0} of {1} can be stopped by CodeMCP ({2})", eligible.length, rows.length, byKind(eligible)) : tr("None of them can be stopped by CodeMCP"), value: "stop" },
      { label: tr("Open Operations"), description: tr("Look at each one in the Control Center"), value: "open" },
      { label: tr("Cancel"), description: tr("Stay active"), value: "cancel" },
      sep(tr("Blocking operations")),
      ...rows.map((r) => item<"stop" | "open" | "cancel">(r)),
    ],
  );
  if (pick === "open") { d.openOperations(); return "opened"; }
  if (pick !== "stop") return "cancelled";
  if (eligible.length === 0) {
    d.ui.warn(tr("None of the blocking operations can be stopped by CodeMCP, so Deactivate stays blocked. Open Operations to see why each one cannot be stopped."));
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
      if (stopEligible) d.ui.warn(list.length === 1 ? tr("Deactivate did not complete: 1 operation is still running or could not be stopped. This window is still active.") : tr("Deactivate did not complete: {0} operations are still running or could not be stopped. This window is still active.", list.length));
      return offerBlockers(d, c, list);
    }
    throw e;
  }
  await d.refresh();
  if (stopEligible) d.ui.info(tr("Stopped what CodeMCP could stop and deactivated this workspace."));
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
    tr("Stop eligible operations and deactivate?"),
    tr("Cancel keeps everything as it is. Dismissing this does nothing."),
    [
      { label: tr("Cancel"), description: tr("Keep everything running and stay active"), value: false },
      {
        label: tr("Stop eligible & Deactivate"),
        description: eligible.length === 0 ? tr("Nothing to stop; deactivate this workspace") : tr("Stop {0} ({1}), then deactivate", eligible.length, byKind(eligible)),
        detail: stuck.length > 0 ? tr("{0} cannot be stopped by CodeMCP and will keep Deactivate blocked until they end.", stuck.length) : tr("Unknown outcomes are never cleared by this."),
        value: true,
      },
      ...(eligible.length > 0 ? [sep<boolean>(tr("Will be stopped")), ...eligible.map((r) => item<boolean>(r))] : []),
      ...(stuck.length > 0 ? [sep<boolean>(tr("Cannot be stopped by CodeMCP")), ...stuck.map((r) => item<boolean>(r))] : []),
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
    tr("Reconcile this workspace?"),
    tr("Only continue after you checked for yourself. CodeMCP cannot verify it for you."),
    [
      { label: tr("Cancel"), description: tr("Leave the workspace as it is"), value: false },
      {
        label: tr("I checked: Reconcile workspace"),
        description: rows.length > 0 ? (rows.length === 1 ? tr("1 unknown outcome will be marked reconciled by you, not stopped") : tr("{0} unknown outcomes will be marked reconciled by you, not stopped", rows.length)) : tr("No unknown operation is listed; the workspace is blocked by an interrupted run"),
        detail: tr("Make sure no command or process started through CodeMCP is still running and that nothing it changed is half done."),
        value: true,
      },
      ...(rows.length > 0 ? [sep<boolean>(tr("Operations with an unknown outcome")), ...rows.map((r) => item<boolean>(r))] : []),
    ],
  );
  if (ok !== true) return "cancelled";
  await c.reconcile(true);
  await d.refresh();
  d.ui.info(tr("Workspace reconciled. The unknown outcomes are recorded as reconciled by you; CodeMCP did not stop or verify anything."));
  return "reconciled";
}

// ------------------------------------------------------------------------------------------------ permission mode

export type ModeOutcome = "set" | "cancelled";

/** Changes the permission mode. Only Full Control asks, with Cancel as the default; every other mode applies directly. */
export async function setMode(d: FlowDeps, mode: ModeId): Promise<ModeOutcome> {
  const label = modeFallbacks()[mode]?.label ?? mode;
  if (mode === "full_control") {
    const go = await d.ui.choose<boolean>(tr("Turn on Full Control?"), tr("Cancel is the default. Dismissing this changes nothing."), [
      { label: tr("Cancel"), description: tr("Keep the current permission mode"), value: false },
      { label: tr("Enable Full Control"), description: tr("Nothing will ask you before it runs"), detail: fullControlWarning(), value: true },
    ]);
    if (go !== true) return "cancelled";
    await d.gateway("policy.set", { mode, confirmed: true });
  } else {
    await d.gateway("policy.set", { mode });
  }
  await d.refresh();
  d.ui.info(tr("Permission mode: {0}.", label));
  return "set";
}

/** The Command Palette entry: the five presets in one list. */
export async function chooseMode(d: FlowDeps, current: string | undefined): Promise<ModeId | undefined> {
  const fallback = modeFallbacks();
  const pick = await d.ui.choose<ModeId>(tr("Permission mode"), tr("What may MCP clients do in this workspace without asking?"), MODE_IDS.map((id) => ({
    label: `${fallback[id]?.label ?? id}${id === current ? ` ${tr("(current)")}` : ""}`,
    description: id === "ask" ? tr("default") : undefined,
    detail: fallback[id]?.text,
    value: id,
  } as Choice<ModeId>)));
  return isModeId(pick) ? pick : undefined;
}
