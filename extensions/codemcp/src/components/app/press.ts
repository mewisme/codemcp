// Presses of host-described buttons: a navigate or an action id with at most one target. A disabled button never sends, and
// two presses inside 350 ms are one (the same anti-double-click rule as the old page).
import type { Button } from "@/ui/presentation/actions";
import { send } from "@/lib/bridge";

let lastClick = 0;
type FocusRequest = "title" | "detail" | undefined;
let focusRequest: FocusRequest;
/** The next snapshot moves the focus to the page title, as for a pressed button that opens a page. */
export const requestTitleFocus = (): void => { focusRequest = "title"; };
export const takeFocusRequest = (): FocusRequest => { const r = focusRequest; focusRequest = undefined; return r; };

export function press(b: Button): void {
  const now = Date.now();
  if (now - lastClick < 350) return;
  lastClick = now;
  if (b.disabledReason !== undefined) return;
  if (b.action !== undefined) {
    // Choosing a run only opens it beside the list; the split block moves the focus where it takes the list's place.
    focusRequest = b.action === "ui.trace.select" ? "detail" : b.action === "ui.subagent.run" ? undefined : "title";
    send(b.target !== undefined ? { type: "action", action: b.action, target: b.target } : { type: "action", action: b.action });
  } else if (b.route !== undefined) {
    focusRequest = "title";
    send({ type: "navigate", route: b.route });
  }
}

export const keyOf = (b: Button): string => `${b.action ?? "go"}:${b.route ?? ""}:${b.target ?? ""}:${b.label}`;
