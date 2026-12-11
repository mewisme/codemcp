// The execution logs on the Operations page: a list of the newest logs, an Open log button next to every run that has one, and the
// one Clear logs button. A log is a copy of what a run printed (masked); it is independent of the terminal that shows the run, so
// nothing here ever stops, cancels or changes a run. Everything shown is sanitized text.
import { tr } from "../../i18n.js";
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
    case "command": return tr("Command");
    case "process": return tr("Process");
    case "test": return tr("Test run");
    case "eval": return tr("Eval cell");
  }
}

function sizeWord(bytes: number): string {
  if (bytes < 1024) return tr("{0} B", bytes);
  if (bytes < 1024 * 1024) return tr("{0} KiB", Math.round(bytes / 1024));
  return tr("{0} MiB", (bytes / (1024 * 1024)).toFixed(1));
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

export const openLogButton = (l: LogInfo): Button => ({ label: tr("Open log"), icon: "output", action: "log.open", target: l.id });

/** When a finished log goes: coarse, so a ticking time never makes the page differ between two polls. */
function removal(facts: LogsFacts, l: LogInfo, now: number): string {
  if (l.state === "running") return "-";
  if (!facts.autoCleanup || l.expiresAt === undefined) return tr("Kept until cleared");
  const left = l.expiresAt - now;
  return left < 60_000 ? tr("soon") : agoBare(left);
}

/** Whether a log belongs to the workspace this window has active (identities are never shown). */
export const isHere = (facts: LogsFacts, l: LogInfo): boolean => facts.currentWorkspace !== null && l.workspace === facts.currentWorkspace;

/** The two clean buttons; each stays visible with the reason when there is nothing to clear. */
export function clearLogsButtons(facts: LogsFacts | undefined): Button[] {
  const here: Button = { label: tr("Clear logs of this workspace"), icon: "trash", action: "logs.clearWorkspace" };
  const all: Button = { label: tr("Clear logs of all workspaces"), icon: "trash", action: "logs.clearAll", danger: true };
  if (!facts) {
    const why = tr("The logs have not been listed yet.");
    here.disabledReason = why;
    all.disabledReason = why;
    return [here, all];
  }
  if (facts.currentWorkspace === null) here.disabledReason = tr("No workspace is active in this window.");
  else if (!facts.logs.some((l) => isHere(facts, l))) here.disabledReason = tr("There are no logs of this workspace to clear.");
  if (facts.logs.length === 0) all.disabledReason = tr("There are no logs to clear.");
  return [here, all];
}

export function logsBlocks(st: UiState): Block[] {
  const blocks: Block[] = [{ t: "heading", text: tr("Execution logs"), level: 2 }];
  const facts = st.logs;
  if (!facts) {
    blocks.push({ t: "text", small: true, text: st.logsError ? tr("The logs could not be listed: {0}", plain(st.logsError, 160)) : tr("Checking the execution logs…") });
    return blocks;
  }
  if (!facts.enabled) {
    blocks.push({ t: "banner", tone: "neutral", icon: "circle-slash", title: tr("Execution logging is off"), text: tr("New runs are not logged. Turn on codemcp.logs.enabled in Settings (Execution logs) to record what commands, processes, test runs and eval cells print. Logs that already exist stay until you clear them or they expire."), actions: [{ label: tr("Open settings"), icon: "gear", route: "settings" }] });
  }
  if (facts.storage && !facts.storage.ok) {
    blocks.push({ t: "banner", tone: "warn", icon: "warning", title: tr("Execution logging is unavailable"), text: tr("The private folder for logs could not be created or restricted to this user, so new runs are not logged. No run is affected. Restart this window; if it persists, check the permissions of the extension's storage folder.") });
  }
  // This workspace first, then the others (newest first inside each group, as the host lists them).
  const ordered = [...facts.logs.filter((l) => isHere(facts, l)), ...facts.logs.filter((l) => !isHere(facts, l))];
  const shown = ordered.slice(0, MAX_LOGS);
  const cell = (text: string, extra: Partial<Cell> = {}): Cell => ({ text, ...extra });
  const rows: GridRow[] = shown.map((l): GridRow => ({
    id: `log.${plain(l.id, 60)}`,
    cells: [
      cell(plain(redactReport(l.title), 100), { strong: true }), cell(sourceWord(l.source)), cell(isHere(facts, l) ? tr("This workspace") : tr("Another workspace")),
      l.state === "running" ? cell(tr("Running"), { icon: "sync" }) : cell(tr("Ended"), { icon: "pass" }),
      cell(l.status === undefined ? "-" : plain(redactReport(l.status), 60)),
      cell(l.capped ? tr("{0}, cut at the limit", sizeWord(l.bytes)) : sizeWord(l.bytes)),
      cell(agoBare(st.now - l.startedAt)), cell(removal(facts, l, st.now)),
    ],
    actions: [openLogButton(l)],
  }));
  blocks.push({
    t: "grid", label: tr("Execution logs"), head: [tr("Run"), tr("Kind"), tr("Workspace"), tr("State"), tr("How it ended"), tr("Size"), tr("Started"), tr("Removed in")], rows,
    empty: { title: tr("No logs"), text: facts.enabled ? tr("A log appears here when a command, process, test run or eval cell starts.") : tr("Logging is off, so nothing was recorded.") },
  });
  if (facts.logs.some((l) => l.failed)) blocks.push({ t: "text", small: true, tone: "warn", text: tr("Some output of a log could not be written to disk. The runs were not affected.") });
  if (ordered.length > shown.length) blocks.push({ t: "text", small: true, text: tr("Showing the newest {0} of {1}.", shown.length, facts.logs.length) });
  blocks.push({ t: "buttons", label: tr("Log actions"), items: clearLogsButtons(facts) });
  const hours = Math.max(1, Math.round(facts.retentionMs / 3_600_000));
  blocks.push({ t: "text", small: true, text: facts.autoCleanup ? (hours === 1 ? tr("Finished logs are removed automatically 1 hour after they end.") : tr("Finished logs are removed automatically {0} hours after they end.", hours)) : tr("Automatic removal is off: logs are kept until you clear them. Only the limits on count and size remove older ones.") });
  blocks.push({ t: "text", small: true, text: tr("A log is a masked copy of a run's input and output, kept in a private folder and opened read-only beside your editor. Clear logs removes those of this workspace or of all workspaces at once; it never stops a run (a log of a run that is still going starts again from empty), and it never closes or changes a terminal. Logs are never given to AI tools.") });
  return blocks;
}
