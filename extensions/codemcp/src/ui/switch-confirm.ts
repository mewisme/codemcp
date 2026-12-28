import { t } from "../i18n.js";
import type { CoordinationView } from "./coordination.js";
import type { OperationRow } from "./presentation/selectors.js";

/** What runs in the window that has the workspace, split by what a switch does to it. */
export interface SwitchWork {
  /** Tool calls the handoff waits for; it never stops them. */
  waiting: OperationRow[];
  /** Calls whose outcome is unknown: the switch cannot finish until the owner reconciles them. */
  uncertain: OperationRow[];
  /** Work that ends when the workspace moves. */
  stopped: OperationRow[];
  /** Some of the running work could not be checked. */
  unknown: boolean;
}

/** The question before the workspace is taken from another window. */
export interface SwitchQuestion {
  /** The window that has the workspace, if it is known. */
  holder: string | null;
  work: SwitchWork;
}

/** The words of the question: a modal's title, its text and the confirming button. */
export interface SwitchPrompt { title: string; detail: string; button: string }

/** "2 processes": one kind of work, counted. */
function counted(kind: string, count: number): string {
  switch (kind) {
    case "call": return t("ui.switch_confirm.count_call", { count });
    case "process": return t("ui.switch_confirm.count_process", { count });
    case "test": return t("ui.switch_confirm.count_test", { count });
    case "debug": return t("ui.switch_confirm.count_debug", { count });
    case "browser": return t("ui.switch_confirm.count_browser", { count });
    case "eval_kernel": return t("ui.switch_confirm.count_kernel", { count });
    case "eval_cell": return t("ui.switch_confirm.count_cell", { count });
    case "subagent": return t("ui.switch_confirm.count_subagent", { count });
    default: return t("ui.switch_confirm.count_other", { count });
  }
}

function summary(rows: OperationRow[]): string {
  const n = new Map<string, number>();
  for (const r of rows) n.set(r.kind, (n.get(r.kind) ?? 0) + 1);
  return [...n].map(([kind, count]) => counted(kind, count)).join(", ");
}

const line = (r: OperationRow): string => `• ${r.kindLabel}: ${r.title} (${r.caller})`;

/** Names both workspaces, what would end, what is waited for, and a button that says what it does. */
export function switchPrompt({ holder, work }: SwitchQuestion, destination: string): SwitchPrompt {
  const { waiting, uncertain, stopped, unknown } = work;
  const source = holder ?? t("presentation.selectors.another_window");
  const what = unknown ? t("ui.switch_confirm.running_work") : summary(stopped);
  return {
    title: t("ui.switch_confirm.title", { destination }),
    detail: [
      t("ui.switch_confirm.active_now", { source }),
      t("ui.switch_confirm.about_to_activate", { destination }),
      "",
      ...(stopped.length > 0 ? [t("ui.switch_confirm.will_be_stopped", { what: summary(stopped) }), ...stopped.map(line)] : unknown ? [] : [t("ui.switch_confirm.nothing_will_be_stopped")]),
      ...(unknown ? [t("ui.operations_flow.running_work_is_not_known")] : []),
      ...(waiting.length > 0 ? [t("ui.switch_confirm.waited_for", { what: summary(waiting) }), ...waiting.map(line)] : []),
      ...(uncertain.length > 0 ? [t("ui.switch_confirm.outcome_unknown", { what: summary(uncertain) }), ...uncertain.map(line)] : []),
      "",
      t("ui.switch_confirm.waiting_rule"),
    ].join("\n"),
    button: unknown || stopped.length > 0 ? t("ui.switch_confirm.stop_and_switch", { what })
      : waiting.length > 0 && uncertain.length === 0 ? t("ui.switch_confirm.wait_and_switch")
      : t("ui.activate.activate_here"),
  };
}

/**
 * Whether "activate here" may go on. Taking the workspace from another window is confirmed first, naming both workspaces and the
 * work there, unless the caller already is that confirmation (`{ confirmed: true }`, as the dev-control `activate` verb sends).
 */
export async function mayActivateHere(
  view: Pick<CoordinationView, "state" | "role" | "holderLabel">,
  request: unknown,
  work: () => Promise<SwitchWork>,
  confirm: (question: SwitchQuestion) => Promise<boolean>,
): Promise<boolean> {
  if ((request as { confirmed?: unknown } | null | undefined)?.confirmed === true) return true;
  if (view.state !== "active" || view.role !== "other") return true;
  return confirm({ holder: view.holderLabel, work: await work() });
}
