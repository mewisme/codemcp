// The Operations and Permissions pages. Both read the shared selectors the sidebar reads (operationsView, policyView), so a
// number or a mode can never differ between the two surfaces. Everything shown is sanitized text; every control is a route or
// an allowlisted action, and a control that cannot be used stays visible with the reason as text.
import type { UiState } from "../models.js";
import type { Button } from "./actions.js";
import type { Block, Cell, GridRow } from "./blocks.js";
import { CATEGORIES, CATEGORY_HELP, CATEGORY_WORDS, FULL_CONTROL_WARNING, MODE_FALLBACK, OPERATION_KINDS, VERDICTS, ago, plain } from "./copy.js";
import type { ViewState } from "./pages.js";
import { operationsView, policyView, type OperationRow } from "./selectors.js";

const MAX_ROWS = 100;
const diagnostics: Button = { label: "Open diagnostics", icon: "pulse", route: "diagnostics" };

export const OP_KIND_FILTERS = ["all", "call", "process", "test", "debug", "browser", "chat_task", "managed_agent"] as const;
export const OP_STATE_FILTERS = ["all", "active", "ended", "unknown"] as const;
const STATE_FILTER_LABELS: Record<string, string> = { all: "All", active: "Running or stopping", ended: "Ended", unknown: "Outcome unknown" };
const groupOf = (r: OperationRow): "active" | "ended" | "unknown" => (r.unknown ? "unknown" : r.terminal ? "ended" : "active");

function stopButton(r: OperationRow): Button {
  const b: Button = { label: "Stop…", icon: "stop-circle", action: "operation.stop", target: r.id, danger: true };
  if (!r.canStop) b.disabledReason = r.stopReason ?? "CodeMCP cannot stop this.";
  return b;
}

function detailBlocks(r: OperationRow): Block[] {
  const blocks: Block[] = [{ t: "heading", text: `Details: ${r.title}`, level: 3 }];
  blocks.push({ t: "facts", items: [
    { k: "Operation id", v: r.id },
    { k: "Kind", v: r.kindLabel },
    { k: "Subtask of", v: r.parentId ?? "None" },
    { k: "Generation", v: String(r.generation) },
    { k: "Caller", v: r.caller },
    { k: "Reached CodeMCP through", v: r.ingress },
    { k: "State", v: r.stateLabel },
    { k: "Outcome", v: r.outcome ?? "Not finished" },
    { k: "Cancellation", v: r.cancellation },
    { k: "Confirmed", v: r.confirmation },
    { k: "Started by", v: r.owner === "user" ? "You (CodeMCP only noticed it and never stops it)" : "An MCP client or CodeMCP" },
    { k: "Blocks Deactivate", v: r.blocking ? "Yes" : "No" },
  ] });
  if (!r.terminal) blocks.push({ t: "buttons", label: "Operation actions", items: [stopButton(r)] });
  if (r.unknown) blocks.push({ t: "text", tone: "error", text: "CodeMCP lost track of how this ended. Check it yourself, outside CodeMCP. Only then use Reconcile workspace…, which asks you to confirm." });
  return blocks;
}

export function operationsPage(st: UiState, v: ViewState): Block[] {
  const view = operationsView(st);
  const blocks: Block[] = [];
  if (view.state === "unavailable") {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: "Operations are unavailable", text: view.reason, actions: [diagnostics] });
  } else if (view.state === "loading") {
    blocks.push({ t: "banner", tone: "neutral", icon: "sync", title: "Checking operations…", text: "Waiting for the gateway to say what CodeMCP is running. Nothing is assumed to be idle." });
  } else {
    blocks.push({
      t: "banner", tone: view.unknown > 0 ? "error" : view.blocking > 0 ? "warn" : "neutral", icon: view.running > 0 ? "sync" : "pass",
      title: view.total === 0 ? "No operations yet" : view.running === 0 ? "Nothing is running" : view.running === 1 ? "1 operation is running" : `${view.running} operations are running`,
      text: `${view.blocking === 0 ? "Nothing blocks" : view.blocking === 1 ? "1 operation blocks" : `${view.blocking} operations block`} Deactivate.${view.unknown > 0 ? ` ${view.unknown} ended with an unknown outcome.` : ""}`,
    });
    if (view.quiescing) blocks.push({ t: "banner", tone: "warn", icon: "watch", title: "CodeMCP is winding down", text: "It accepts no new changes or commands while it stops the running work." });
    if (!view.hostAnswered) blocks.push({ t: "banner", tone: "warn", icon: "warning", title: "The workspace host did not answer", text: "Processes, tests, debug sessions and chat tasks may be missing from this list. Only tool calls recorded by the gateway are certain." });
    if (view.unknown > 0) blocks.push({ t: "banner", tone: "error", icon: "question", title: view.unknown === 1 ? "1 operation has an unknown outcome" : `${view.unknown} operations have an unknown outcome`, text: "CodeMCP lost track of how these ended, for example because the editor closed while they ran. It cannot tell whether files changed or a command is still running. Check them yourself outside CodeMCP; reconciling afterwards is your statement that you did. It lists these operations first and asks you to confirm.", actions: [{ label: "Reconcile workspace…", icon: "debug-restart", action: "workspace.reconcile", danger: true }] });
    const holder = st.snapshot.coordination.role === "holder";
    const stopAll: Button = { label: "Stop eligible & Deactivate…", icon: "circle-slash", action: "operations.stopEligibleAndDeactivate", primary: view.eligible > 0 };
    const why = !holder ? "This window is not the active workspace."
      : view.blocking === 0 ? "Nothing blocks Deactivate; use Deactivate."
      : view.eligible === 0 ? `None of the ${view.blocking} blocking operations can be stopped by CodeMCP.`
      : undefined;
    if (why) stopAll.disabledReason = why;
    blocks.push({ t: "buttons", label: "Operations actions", items: [stopAll, { label: "Refresh", icon: "refresh", action: "data.refresh" }] });

    const kindCount = (k: string): number => (k === "all" ? view.rows.length : view.rows.filter((r) => r.kind === k).length);
    const stateCount = (s: string): number => (s === "all" ? view.rows.length : view.rows.filter((r) => groupOf(r) === s).length);
    blocks.push({ t: "filters", label: "Kind", items: OP_KIND_FILTERS.map((k) => ({ label: k === "all" ? "All kinds" : (OPERATION_KINDS[k] ?? k), count: kindCount(k), action: "ui.operation.filterKind" as const, target: k, active: v.opKind === k })) });
    blocks.push({ t: "filters", label: "State", items: OP_STATE_FILTERS.map((s) => ({ label: STATE_FILTER_LABELS[s] ?? s, count: stateCount(s), action: "ui.operation.filterState" as const, target: s, active: v.opState === s })) });

    const shown = view.rows.filter((r) => (v.opKind === "all" || r.kind === v.opKind) && (v.opState === "all" || groupOf(r) === v.opState));
    const cell = (text: string, extra: Partial<Cell> = {}): Cell => ({ text, ...extra });
    const rows: GridRow[] = shown.slice(0, MAX_ROWS).map((r): GridRow => ({
      id: r.id,
      selected: r.id === v.selectedOperation,
      select: { label: r.title, action: "ui.operation.select", target: r.id },
      cells: [
        cell(r.title, { strong: true }), cell(r.kindLabel), cell(r.caller), cell(r.ingress),
        cell(r.stateLabel, { icon: r.icon, tone: r.tone }), cell(r.duration), cell(r.cancellation), cell(r.confirmation, { icon: r.confirmed ? "check" : "circle-outline" }),
      ],
      ...(r.terminal && !r.unknown ? {} : { actions: [stopButton(r)] }),
    }));
    blocks.push({
      t: "grid", label: "Operations", head: ["Operation", "Kind", "Caller", "Reached through", "State", "Time", "Cancellation", "Confirmed"], rows,
      empty: view.rows.length === 0
        ? { title: "No operations", text: "Nothing is running and nothing has been recorded for this workspace yet. Tool calls, processes, test runs, debug sessions, browser sessions and chat tasks appear here while they run." }
        : { title: "Nothing matches these filters", text: "Choose All kinds and All states to see everything." },
    });
    if (shown.length > MAX_ROWS) blocks.push({ t: "text", small: true, text: `Showing ${MAX_ROWS} of ${shown.length}.` });
    else if (view.total > view.rows.length) blocks.push({ t: "text", small: true, text: `Showing the newest ${view.rows.length} of ${view.total}.` });
    const selected = view.rows.find((r) => r.id === v.selectedOperation);
    if (selected) blocks.push(...detailBlocks(selected));
  }

  blocks.push({ t: "heading", text: "Approvals waiting", level: 2 });
  const pending = st.gatewayApprovals;
  if (!pending) {
    blocks.push({ t: "text", small: true, text: st.gatewayApprovalsError ? `Waiting approvals could not be listed: ${plain(st.gatewayApprovalsError, 160)}` : "Checking for approvals that wait for you…" });
  } else {
    blocks.push({
      t: "list", label: "Approvals waiting",
      items: pending.slice(0, MAX_ROWS).map((p) => ({ id: `approval.${plain(p.approvalId, 40)}`, title: plain(p.tool, 60), subtitle: `${plain(p.principal, 40)} · waiting ${ago(st.now - p.createdAt).replace(" ago", "")}`, status: { label: "Waiting for you", tone: "warn" as const, icon: "bell" } })),
      empty: { title: "No approvals waiting", text: "When the permission mode asks first, the prompt opens in the editor and the request is listed here until you answer. A request that is not answered in time is denied." },
    });
    if (pending.length > 0) blocks.push({ t: "text", small: true, text: "Answer in the editor's prompt. This list shows metadata only; the full request is in the prompt." });
  }
  return blocks;
}

// ------------------------------------------------------------------------------------------------ permissions

export function permissionsPage(st: UiState): Block[] {
  const view = policyView(st);
  const blocks: Block[] = [];
  if (view.state === "unavailable") {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: "The permission mode is unavailable", text: view.reason, actions: [diagnostics] });
    blocks.push({ t: "heading", text: "The presets", level: 2 }, { t: "steps", label: "Permission presets", bullets: true, items: Object.values(MODE_FALLBACK).map((m) => `${m.label}: ${m.text}`) });
    return blocks;
  }
  if (view.state === "loading") {
    blocks.push({ t: "banner", tone: "neutral", icon: "sync", title: "Checking the permission mode…", text: "Waiting for the gateway. The mode is never assumed." });
    return blocks;
  }
  const p = view.policy;
  blocks.push({ t: "banner", tone: view.fullControl ? "warn" : "neutral", icon: view.fullControl ? "warning" : "shield", title: `Current mode: ${view.label}`, text: view.meaning });
  blocks.push({ t: "radios", label: "Permission mode", hint: "Applies to this workspace right away. Full Control asks you to confirm first; the others do not.", action: "permissions.setMode", items: p.modes.map((m) => ({ id: m.id, label: plain(m.label, 40), text: plain(m.description, 200), checked: m.id === p.mode })) });
  blocks.push({
    t: "banner", tone: "warn", icon: "warning",
    title: view.fullControl ? "Full Control is on" : "About Full Control",
    text: `${FULL_CONTROL_WARNING}${view.fullControl ? "" : " Choosing it asks you to confirm."}`,
  });
  const reset: Button = { label: "Reset to default (Ask for Approval)", icon: "discard", action: "permissions.reset" };
  if (view.isDefault) reset.disabledReason = "Already using the default, Ask for Approval.";
  blocks.push({ t: "buttons", label: "Permission actions", items: [reset] });

  blocks.push({ t: "heading", text: "What each mode does", level: 2 });
  const col = Math.max(0, p.modes.findIndex((m) => m.id === p.mode)) + 1;
  const verdict = (value: string | undefined): Cell => {
    const v = value ? VERDICTS[value] : undefined;
    return v ? { text: v.word, icon: v.icon, tone: value === "deny" ? "error" : value === "allow" ? "ok" : "warn" } : { text: "Unknown", icon: "question", tone: "neutral" };
  };
  blocks.push({
    t: "grid", label: "Capabilities by permission mode", highlightCol: col,
    head: ["Capability", ...p.modes.map((m) => (m.id === p.mode ? `${plain(m.label, 40)} (current)` : plain(m.label, 40)))],
    rows: CATEGORIES.map((c): GridRow => ({ id: `matrix.${c}`, cells: [{ text: CATEGORY_WORDS[c] ?? c, strong: true }, ...p.modes.map((m) => verdict(p.matrix[m.id]?.[c]))] })),
  });
  blocks.push({ t: "terms", items: CATEGORIES.map((c) => ({ term: CATEGORY_WORDS[c] ?? c, text: CATEGORY_HELP[c] ?? "" })) });
  blocks.push({ t: "text", small: true, text: "Allow runs. Ask opens a prompt in the editor. Auto runs without a prompt. Deny is refused." });
  blocks.push({ t: "heading", text: "In effect now", level: 2 }, { t: "facts", items: CATEGORIES.map((c) => ({ k: CATEGORY_WORDS[c] ?? c, v: verdict(p.effective[c]).text })) });

  blocks.push({ t: "heading", text: "Still restricted in every mode", level: 2 });
  blocks.push({ t: "steps", label: "Restrictions that apply in every mode", bullets: true, items: p.restrictions.slice(0, 12).map((r) => plain(r, 240)) });
  blocks.push({ t: "heading", text: "Connections and scopes", level: 2 });
  blocks.push({ t: "text", text: "The mode only decides whether a prompt appears for something an MCP client may already do. How it reached CodeMCP still limits it: a tunnel or key with narrow scopes stays narrow, even in Full Control. The setting belongs to this workspace and is never carried over from earlier approvals." });
  return blocks;
}
