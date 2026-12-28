import type { CoordinationView } from "./coordination.js";

/** The question before the workspace is taken from another window. */
export interface SwitchQuestion {
  /** The window that has the workspace, if it is known. */
  holder: string | null;
  /** What still runs there and would end, one line each; empty when nothing does. */
  work: string[];
}

/**
 * Whether "activate here" may go on. Taking the workspace from another window is confirmed first, naming that window and the work
 * that would end there, unless the caller already is that confirmation (`{ confirmed: true }`, as the dev-control `activate` verb sends).
 */
export async function mayActivateHere(
  view: Pick<CoordinationView, "state" | "role" | "holderLabel">,
  request: unknown,
  work: () => Promise<string[]>,
  confirm: (question: SwitchQuestion) => Promise<boolean>,
): Promise<boolean> {
  if ((request as { confirmed?: unknown } | null | undefined)?.confirmed === true) return true;
  if (view.state !== "active" || view.role !== "other") return true;
  return confirm({ holder: view.holderLabel, work: await work() });
}
