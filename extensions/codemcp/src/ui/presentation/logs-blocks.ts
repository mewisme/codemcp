// The execution logs on the Operations page: a list of the newest logs, an Open log button next to every run that has one, and the
// one Clear logs button. A log is a copy of what a run printed (masked); it is independent of the terminal that shows the run, so
// nothing here ever stops, cancels or changes a run. Everything shown is sanitized text.
import { t } from "../../i18n.js";
import type { LogsFacts, UiState } from "../models.js";
import { redactReport } from "../models.js";
import type { LogInfo, LogSource } from "../../workspace/exec-log.js";
import type { Button } from "./actions.js";
import type { Block, Cell, GridRow } from "./blocks.js";
import { agoBare, plain } from "./copy.js";
import type { OperationRow } from "./selectors.js";

const MAX_LOGS = 25;

export function sourceWord(s: LogSource): string {
  switch (s) {
    case "command": return t("presentation.logs_blocks.command");
    case "process": return t("presentation.copy.process");
    case "test": return t("presentation.copy.test_run");
    case "eval": return t("presentation.logs_blocks.eval_cell");
  }
}

function sizeWord(bytes: number): string {
  if (bytes < 1024) return t("presentation.activity_page.value_b", { value: bytes });
  if (bytes < 1024 * 1024) return t("common.value_kib", { value: Math.round(bytes / 1024) });
  return t("common.value_mib", { value: (bytes / (1024 * 1024)).toFixed(1) });
}

/** The log of an operation row, if it has one: the newest log that names it, or whose starting call is its parent (a process or test started by that call). */
export function logOf(logs: readonly LogInfo[] | undefined, row: Pick<OperationRow, "id" | "kind" | "parentId">): LogInfo | undefined {
  if (!logs) return undefined;
  let best: LogInfo | undefined;
  for (const l of logs) {
    const match = l.ref === row.id || (row.parentId !== undefined && l.operationId === row.parentId) || (row.kind === "call" && l.operationId === row.id);
    if (match && (best === undefined || l.startedAt > best.startedAt)) best = l;
  }
  return best;
}

export const openLogButton = (l: LogInfo): Button => ({ label: t("presentation.logs_blocks.open_log"), icon: "output", action: "log.open", target: l.id });

/** When a finished log goes: coarse, so a ticking time never makes the page differ between two polls. */
function removal(facts: LogsFacts, l: LogInfo, now: number): string {
  if (l.state === "running") return "-";
  if (!facts.autoCleanup || l.expiresAt === undefined) return t("presentation.logs_blocks.kept_until_cleared");
  const left = l.expiresAt - now;
  return left < 60_000 ? t("presentation.logs_blocks.soon") : agoBare(left);
}

/** Whether a log belongs to the workspace this window has active (identities are never shown). */
export const isHere = (facts: LogsFacts, l: LogInfo): boolean => facts.currentWorkspace !== null && l.workspace === facts.currentWorkspace;

/** The two clean buttons; each stays visible with the reason when there is nothing to clear. */
export function clearLogsButtons(facts: LogsFacts | undefined): Button[] {
  const here: Button = { label: t("presentation.logs_blocks.clear_workspace_logs"), icon: "trash", action: "logs.clearWorkspace" };
  const all: Button = { label: t("presentation.logs_blocks.clear_all_logs"), icon: "trash", action: "logs.clearAll", danger: true };
  if (!facts) {
    const why = t("presentation.logs_blocks.the_logs_have_not_been_listed");
    here.disabledReason = why;
    all.disabledReason = why;
    return [here, all];
  }
  if (facts.currentWorkspace === null) here.disabledReason = t("presentation.logs_blocks.no_workspace_is_active_in_this");
  else if (!facts.logs.some((l) => isHere(facts, l))) here.disabledReason = t("presentation.logs_blocks.there_are_no_logs_of_this");
  if (facts.logs.length === 0) all.disabledReason = t("presentation.logs_blocks.there_are_no_logs_to_clear");
  return [here, all];
}

export function logsBlocks(st: UiState): Block[] {
  const blocks: Block[] = [{ t: "heading", text: t("forms.registry.execution_logs"), level: 2 }];
  const facts = st.logs;
  if (!facts) {
    blocks.push({ t: "text", small: true, text: st.logsError ? t("presentation.logs_blocks.the_logs_could_not_be_listed", { listed: plain(st.logsError, 160) }) : t("presentation.logs_blocks.checking_the_execution_logs") });
    return blocks;
  }
  if (!facts.enabled) {
    blocks.push({ t: "banner", tone: "neutral", icon: "circle-slash", title: t("presentation.logs_blocks.execution_logging_is_off"), text: t("presentation.logs_blocks.new_runs_are_not_logged_turn"), actions: [{ label: t("common.open_settings"), icon: "gear", route: "settings" }] });
  }
  if (facts.storage && !facts.storage.ok) {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: t("presentation.logs_blocks.execution_logging_is_unavailable"), text: t("presentation.logs_blocks.the_private_folder_for_logs_could") });
  }
  // This workspace first, then the others (newest first inside each group, as the host lists them).
  const ordered = [...facts.logs.filter((l) => isHere(facts, l)), ...facts.logs.filter((l) => !isHere(facts, l))];
  const shown = ordered.slice(0, MAX_LOGS);
  const cell = (text: string, extra: Partial<Cell> = {}): Cell => ({ text, ...extra });
  const rows: GridRow[] = shown.map((l): GridRow => ({
    id: `log.${plain(l.id, 60)}`,
    cells: [
      cell(plain(redactReport(l.title), 100), { strong: true }), cell(sourceWord(l.source)), cell(isHere(facts, l) ? t("common.this_workspace") : t("presentation.logs_blocks.another_workspace")),
      l.state === "running" ? cell(t("common.running"), { icon: "sync" }) : cell(t("presentation.logs_blocks.ended"), { icon: "pass" }),
      cell(l.status === undefined ? "-" : plain(redactReport(l.status), 60)),
      cell(l.capped ? t("presentation.logs_blocks.cut_at_the_limit", { value: sizeWord(l.bytes) }) : sizeWord(l.bytes)),
      cell(agoBare(st.now - l.startedAt)), cell(removal(facts, l, st.now)),
    ],
    actions: [openLogButton(l)],
  }));
  blocks.push({
    t: "grid", label: t("forms.registry.execution_logs"), head: [t("presentation.logs_blocks.run"), t("common.kind"), t("common.workspace"), t("common.state"), t("presentation.logs_blocks.how_it_ended"), t("presentation.logs_blocks.size"), t("common.started"), t("presentation.logs_blocks.removed_in")], rows,
    empty: { title: t("presentation.logs_blocks.no_logs"), text: facts.enabled ? t("presentation.logs_blocks.a_log_appears_here_when_a") : t("presentation.logs_blocks.logging_is_off_so_nothing_was") },
  });
  if (facts.logs.some((l) => l.failed)) blocks.push({ t: "text", small: true, tone: "warn", text: t("presentation.logs_blocks.some_output_of_a_log_could") });
  if (ordered.length > shown.length) blocks.push({ t: "text", small: true, text: t("presentation.logs_blocks.showing_the_newest_of", { count: shown.length, count2: facts.logs.length }) });
  blocks.push({ t: "buttons", label: t("presentation.logs_blocks.log_actions"), items: clearLogsButtons(facts) });
  const hours = Math.max(1, Math.round(facts.retentionMs / 3_600_000));
  blocks.push({ t: "text", small: true, text: facts.autoCleanup ? (t("presentation.logs_blocks.finished_logs_are_removed_automatically_hours", { count: hours })) : t("presentation.logs_blocks.automatic_removal_is_off_logs_are") });
  blocks.push({ t: "text", small: true, text: t("presentation.logs_blocks.a_log_is_a_masked_copy") });
  return blocks;
}
