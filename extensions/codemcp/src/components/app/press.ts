// Presses of host-described buttons: a navigate or an action id with at most one target. A disabled button never sends, and
// two presses inside 350 ms are one (the same anti-double-click rule as the old page).
import type { Button } from "@/ui/presentation/actions";
import { send } from "@/lib/bridge";

let lastClick = 0;
type FocusRequest = "title" | "detail" | undefined;
let focusRequest: FocusRequest;
export const takeFocusRequest = (): FocusRequest => { const r = focusRequest; focusRequest = undefined; return r; };

export function press(b: Button): void {
  const now = Date.now();
  if (now - lastClick < 350) return;
  lastClick = now;
  if (b.disabledReason !== undefined) return;
  if (b.action !== undefined) {
    const detail = b.action === "ui.agent.select" || b.action === "ui.managed.select" || b.action === "ui.trace.select";
    // Selecting a managed agent updates inline details; keep the list item focused
    // and preserve the current scroll position instead of jumping to the page top.
    focusRequest = b.action === "ui.managed.select" ? undefined : detail ? "detail" : "title";
    send(b.target !== undefined ? { type: "action", action: b.action, target: b.target } : { type: "action", action: b.action });
  } else if (b.route !== undefined) {
    focusRequest = "title";
    send({ type: "navigate", route: b.route });
  }
}

export const keyOf = (b: Button): string => `${b.action ?? "go"}:${b.route ?? ""}:${b.target ?? ""}:${b.label}`;
