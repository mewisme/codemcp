// The Operations and Permissions pages. Both read the shared selectors the sidebar reads (operationsView, policyView), so a
// number or a mode can never differ between the two surfaces. Everything shown is sanitized text; every control is a route or
// an allowlisted action, and a control that cannot be used stays visible with the reason as text.
import { tr } from "../../i18n.js";
import type { UiState } from "../models.js";
import type { Button } from "./actions.js";
import type { Block, Cell, GridRow } from "./blocks.js";
import { CATEGORIES, agoBare, categoryHelp, categoryWord, fullControlWarning, kindWord, modeFallbacks, plain, verdictWord } from "./copy.js";
import type { ViewState } from "./pages.js";
import { operationsView, policyView, type OperationRow } from "./selectors.js";
import { clearLogsButtons, logOf, logsBlocks, openLogButton } from "./logs-blocks.js";

const MAX_ROWS = 100;
const diagnosticsButton = (): Button => ({ label: tr("Open diagnostics"), icon: "pulse", route: "diagnostics" });

export const OP_KIND_FILTERS = ["all", "call", "process", "test", "debug", "browser", "chat_task", "managed_agent", "eval_kernel", "eval_cell", "asset"] as const;
export const OP_STATE_FILTERS = ["all", "active", "ended", "unknown"] as const;
function stateFilterLabel(s: string): string {
  switch (s) {
    case "all": return tr("All");
    case "active": return tr("Running or stopping");
    case "ended": return tr("Ended");
    case "unknown": return tr("Outcome unknown");
    default: return s;
  }
}
const hasTerminal = (r: OperationRow): boolean => r.kind === "process" || r.kind === "test" || (r.kind === "call" && r.title.startsWith("run_command"));
const groupOf = (r: OperationRow): "active" | "ended" | "unknown" => (r.unknown ? "unknown" : r.terminal ? "ended" : "active");

function stopButton(r: OperationRow): Button {
  const b: Button = { label: tr("Stop…"), icon: "stop-circle", action: "operation.stop", target: r.id, danger: true };
  if (!r.canStop) b.disabledReason = r.stopReason ?? tr("CodeMCP cannot stop this.");
  return b;
}

function detailBlocks(r: OperationRow, st: UiState): Block[] {
  const blocks: Block[] = [{ t: "heading", text: tr("Details: {0}", r.title), level: 3 }];
  blocks.push({ t: "facts", items: [
    { k: tr("Operation id"), v: r.id },
    { k: tr("Kind"), v: r.kindLabel },
    { k: tr("Subtask of"), v: r.parentId ?? tr("None") },
    { k: tr("Generation"), v: String(r.generation) },
    { k: tr("Caller"), v: r.caller },
    { k: tr("Reached CodeMCP through"), v: r.ingress },
    { k: tr("State"), v: r.stateLabel },
    { k: tr("Outcome"), v: r.outcome ?? tr("Not finished") },
    { k: tr("Cancellation"), v: r.cancellation },
    { k: tr("Confirmed"), v: r.confirmation },
    { k: tr("Started by"), v: r.owner === "user" ? tr("You (CodeMCP only noticed it and never stops it)") : tr("An MCP client or CodeMCP") },
    { k: tr("Blocks Deactivate"), v: r.blocking ? tr("Yes") : tr("No") },
    ...(r.output ? [{ k: tr("Stored output"), v: r.output }] : []),
  ] });
  const actions: Button[] = [];
  if (!r.terminal) actions.push(stopButton(r));
  // Only runs that have a terminal: a command call, a process or a test. Showing it never changes the run.
  if (hasTerminal(r)) actions.push({ label: tr("Open terminal"), icon: "terminal", action: "terminal.open", target: r.id });
  const log = logOf(st.logs?.logs, r);
  if (log) actions.push(openLogButton(log));
  if (actions.length > 0) blocks.push({ t: "buttons", label: tr("Operation actions"), layout: "fluid", items: actions });
  if (r.unknown) blocks.push({ t: "text", tone: "error", text: tr("CodeMCP lost track of how this ended. Check it yourself, outside CodeMCP. Only then use Reconcile workspace…, which asks you to confirm.") });
  return blocks;
}

export function operationsPage(st: UiState, v: ViewState): Block[] {
  const view = operationsView(st);
  const blocks: Block[] = [];
  if (view.state === "unavailable") {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("Operations are unavailable"), text: view.reason, actions: [diagnosticsButton()] });
  } else if (view.state === "loading") {
    blocks.push({ t: "banner", tone: "neutral", icon: "sync", title: tr("Checking operations…"), text: tr("Waiting for the gateway to say what CodeMCP is running. Nothing is assumed to be idle.") });
  } else {
    blocks.push({
      t: "banner", tone: view.unknown > 0 ? "error" : view.blocking > 0 ? "warn" : "neutral", icon: view.running > 0 ? "sync" : "pass",
      title: view.total === 0 ? tr("No operations yet") : view.running === 0 ? tr("Nothing is running") : view.running === 1 ? tr("1 operation is running") : tr("{0} operations are running", view.running),
      text: `${view.blocking === 0 ? tr("Nothing blocks Deactivate.") : view.blocking === 1 ? tr("1 operation blocks Deactivate.") : tr("{0} operations block Deactivate.", view.blocking)}${view.unknown > 0 ? ` ${tr("{0} ended with an unknown outcome.", view.unknown)}` : ""}`,
    });
    if (view.quiescing) blocks.push({ t: "banner", tone: "warn", icon: "watch", title: tr("CodeMCP is winding down"), text: tr("It accepts no new changes or commands while it stops the running work.") });
    if (!view.hostAnswered) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("The workspace host did not answer"), text: tr("Processes, tests, debug sessions and chat tasks may be missing from this list. Only tool calls recorded by the gateway are certain.") });
    if (view.total > view.rows.length) blocks.push({ t: "banner", tone: "warn", icon: "list-flat", title: tr("Only part of the list is shown"), text: tr("{0} of {1} operations are listed. Counts and Deactivate checks still cover all of them.", view.rows.length, view.total) });
    if (view.unknown > 0) blocks.push({ t: "banner", tone: "error", icon: "question", title: view.unknown === 1 ? tr("1 operation has an unknown outcome") : tr("{0} operations have an unknown outcome", view.unknown), text: tr("CodeMCP lost track of how these ended, for example because the editor closed while they ran. It cannot tell whether files changed or a command is still running. Check them yourself outside CodeMCP; reconciling afterwards is your statement that you did. It lists these operations first and asks you to confirm."), actions: [{ label: tr("Reconcile workspace…"), icon: "debug-restart", action: "workspace.reconcile", danger: true }] });
    const holder = st.snapshot.coordination.role === "holder";
    const stopAll: Button = { label: tr("Stop eligible & Deactivate…"), icon: "circle-slash", action: "operations.stopEligibleAndDeactivate", primary: view.eligible > 0 };
    const why = !holder ? tr("This window is not the active workspace.")
      : view.blocking === 0 ? tr("Nothing blocks Deactivate; use Deactivate.")
      : view.eligible === 0 ? tr("None of the {0} blocking operations can be stopped by CodeMCP.", view.blocking)
      : undefined;
    if (why) stopAll.disabledReason = why;
    blocks.push({ t: "buttons", label: tr("Operations actions"), layout: "fluid", items: [stopAll, { label: tr("Clean up completed terminals"), icon: "clear-all", action: "terminals.cleanup" }, ...clearLogsButtons(st.logs), { label: tr("Refresh"), icon: "refresh", action: "data.refresh" }] });
    blocks.push({ t: "text", small: true, text: tr("Terminals only show a run. Cleaning them up closes finished ones that nothing needs; it never stops a run, and it keeps the one you are looking at, pinned ones, and any whose end is not verified.") });

    const kindCount = (k: string): number => (k === "all" ? view.rows.length : view.rows.filter((r) => r.kind === k).length);
    const stateCount = (s: string): number => (s === "all" ? view.rows.length : view.rows.filter((r) => groupOf(r) === s).length);
    blocks.push({ t: "filters", label: tr("Kind"), items: OP_KIND_FILTERS.map((k) => ({ label: k === "all" ? tr("All kinds") : (kindWord(k) ?? k), count: kindCount(k), action: "ui.operation.filterKind" as const, target: k, active: v.opKind === k })) });
    blocks.push({ t: "filters", label: tr("State"), items: OP_STATE_FILTERS.map((s) => ({ label: stateFilterLabel(s), count: stateCount(s), action: "ui.operation.filterState" as const, target: s, active: v.opState === s })) });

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
      t: "grid", label: tr("Operations"), head: [tr("Operation"), tr("Kind"), tr("Caller"), tr("Reached through"), tr("State"), tr("Time"), tr("Cancellation"), tr("Confirmed")], rows,
      empty: view.rows.length === 0
        ? { title: tr("No operations"), text: tr("Nothing is running and nothing has been recorded for this workspace yet. Tool calls, processes, test runs, debug sessions, browser sessions, chat tasks, code kernels and program downloads appear here while they run.") }
        : { title: tr("Nothing matches these filters"), text: tr("Choose All kinds and All states to see everything.") },
    });
    if (shown.length > MAX_ROWS) blocks.push({ t: "text", small: true, text: tr("Showing {0} of {1}.", MAX_ROWS, shown.length) });
    else if (view.total > view.rows.length) blocks.push({ t: "text", small: true, text: tr("Showing the newest {0} of {1}.", view.rows.length, view.total) });
    const selected = view.rows.find((r) => r.id === v.selectedOperation);
    if (selected) blocks.push(...detailBlocks(selected, st));
  }

  blocks.push({ t: "heading", text: tr("Approvals waiting"), level: 2 });
  const pending = st.gatewayApprovals;
  if (!pending) {
    blocks.push({ t: "text", small: true, text: st.gatewayApprovalsError ? tr("Waiting approvals could not be listed: {0}", plain(st.gatewayApprovalsError, 160)) : tr("Checking for approvals that wait for you…") });
  } else {
    blocks.push({
      t: "list", label: tr("Approvals waiting"),
      items: pending.slice(0, MAX_ROWS).map((p) => ({ id: `approval.${plain(p.approvalId, 40)}`, title: plain(p.tool, 60), subtitle: tr("{0} · waiting {1}", plain(p.principal, 40), agoBare(st.now - p.createdAt)), status: { label: tr("Waiting for you"), tone: "warn" as const, icon: "bell" } })),
      empty: { title: tr("No approvals waiting"), text: tr("When the permission mode asks first, the prompt opens in the editor and the request is listed here until you answer. A request that is not answered in time is denied.") },
    });
    if (pending.length > 0) blocks.push({ t: "text", small: true, text: tr("Answer in the editor's prompt. This list shows metadata only; the full request is in the prompt.") });
  }
  blocks.push(...logsBlocks(st));
  return blocks;
}

// ------------------------------------------------------------------------------------------------ permissions

export function permissionsPage(st: UiState): Block[] {
  const view = policyView(st);
  const blocks: Block[] = [];
  if (view.state === "unavailable") {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("The permission mode is unavailable"), text: view.reason, actions: [diagnosticsButton()] });
    blocks.push({ t: "heading", text: tr("The presets"), level: 2 }, { t: "steps", label: tr("Permission presets"), bullets: true, items: Object.values(modeFallbacks()).map((m) => `${m.label}: ${m.text}`) });
    return blocks;
  }
  if (view.state === "loading") {
    blocks.push({ t: "banner", tone: "neutral", icon: "sync", title: tr("Checking the permission mode…"), text: tr("Waiting for the gateway. The mode is never assumed.") });
    return blocks;
  }
  const p = view.policy;
  blocks.push({ t: "banner", tone: view.fullControl ? "warn" : "neutral", icon: view.fullControl ? "warning" : "shield", title: tr("Current mode: {0}", view.label), text: view.meaning });
  blocks.push({ t: "radios", label: tr("Permission mode"), hint: tr("Applies to this workspace right away. Full Control asks you to confirm first; the others do not."), action: "permissions.setMode", items: p.modes.map((m) => ({ id: m.id, label: plain(m.label, 40), text: plain(m.description, 200), checked: m.id === p.mode })) });
  blocks.push({
    t: "banner", tone: "warn", icon: "warning",
    title: view.fullControl ? tr("Full Control is on") : tr("About Full Control"),
    text: `${fullControlWarning()}${view.fullControl ? "" : ` ${tr("Choosing it asks you to confirm.")}`}`,
  });
  const reset: Button = { label: tr("Reset to default (Ask for Approval)"), icon: "discard", action: "permissions.reset" };
  if (view.isDefault) reset.disabledReason = tr("Already using the default, Ask for Approval.");
  blocks.push({ t: "buttons", label: tr("Permission actions"), items: [reset] });

  blocks.push({ t: "heading", text: tr("What each mode does"), level: 2 });
  const col = Math.max(0, p.modes.findIndex((m) => m.id === p.mode)) + 1;
  const verdict = (value: string | undefined): Cell => {
    const v = value ? verdictWord(value) : undefined;
    return v ? { text: v.word, icon: v.icon, tone: value === "deny" ? "error" : value === "allow" ? "ok" : "warn" } : { text: tr("Unknown"), icon: "question", tone: "neutral" };
  };
  blocks.push({
    t: "grid", label: tr("Capabilities by permission mode"), highlightCol: col,
    head: [tr("Capability"), ...p.modes.map((m) => (m.id === p.mode ? tr("{0} (current)", plain(m.label, 40)) : plain(m.label, 40)))],
    rows: CATEGORIES.map((c): GridRow => ({ id: `matrix.${c}`, cells: [{ text: categoryWord(c), strong: true }, ...p.modes.map((m) => verdict(p.matrix[m.id]?.[c]))] })),
  });
  blocks.push({ t: "terms", items: CATEGORIES.map((c) => ({ term: categoryWord(c), text: categoryHelp(c) })) });
  blocks.push({ t: "text", small: true, text: tr("Allow runs. Ask opens a prompt in the editor. Auto runs without a prompt. Deny is refused.") });
  blocks.push({ t: "heading", text: tr("In effect now"), level: 2 }, { t: "facts", items: CATEGORIES.map((c) => ({ k: categoryWord(c), v: verdict(p.effective[c]).text })) });

  blocks.push({ t: "heading", text: tr("Still restricted in every mode"), level: 2 });
  blocks.push({ t: "steps", label: tr("Restrictions that apply in every mode"), bullets: true, items: p.restrictions.slice(0, 12).map((r) => plain(r, 240)) });
  blocks.push({ t: "heading", text: tr("Connections and scopes"), level: 2 });
  blocks.push({ t: "text", text: tr("The mode only decides whether a prompt appears for something an MCP client may already do. How it reached CodeMCP still limits it: a tunnel or key with narrow scopes stays narrow, even in Full Control. The setting belongs to this workspace and is never carried over from earlier approvals.") });
  return blocks;
}
