import type { CoordinationView } from "./coordination.js";

/**
 * Whether "activate here" may go on. Taking the workspace from another window is confirmed first, naming that window,
 * unless the caller already is that confirmation (`{ confirmed: true }`, as the dev-control `activate` verb sends).
 */
export async function mayActivateHere(view: Pick<CoordinationView, "state" | "role" | "holderLabel">, request: unknown, confirm: (holder: string | null) => Promise<boolean>): Promise<boolean> {
  if ((request as { confirmed?: unknown } | null | undefined)?.confirmed === true) return true;
  return view.state !== "active" || view.role !== "other" || confirm(view.holderLabel);
}
