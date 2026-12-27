// Moving to the row the host asked for (what an editor just saved). The row may be drawn a few frames after its state
// arrives (a details panel opening, a table turning to its page), so it is looked for over a short run of frames.
import * as React from "react";

export interface RowFocus { row: string; seq: number }

/** The row being asked for, for blocks that only draw some of their rows (tables with pages). */
export const WantedRow = React.createContext<RowFocus | undefined>(undefined);

/**
 * Scrolls to the row with `data-id` and focuses its title button or first control; the row itself when there is none or it
 * is destructive, so that a stray Enter never starts a removal. False while the row is not drawn.
 */
export function focusRow(root: ParentNode, id: string): boolean {
  const row = [...root.querySelectorAll<HTMLElement>("[data-id]")].find((e) => e.getAttribute("data-id") === id);
  if (!row) return false;
  const first = row.querySelector<HTMLElement>(".cc-row-hit") ?? row.querySelector<HTMLElement>("button:not(:disabled), a[href]");
  const control = first?.matches('[data-variant="destructive"], .cc-link-danger') === true ? null : first;
  if (!control) row.setAttribute("tabindex", "-1");
  row.scrollIntoView({ block: "nearest" });
  (control ?? row).focus({ preventScroll: true });
  return true;
}

const FRAMES = 30;

/** Focuses the wanted row once per request; a later redraw of the same request leaves the reader where they are. */
export function useRowFocus(want: RowFocus | undefined): void {
  const done = React.useRef(0);
  React.useEffect(() => {
    if (!want || want.seq === done.current) return;
    let left = FRAMES;
    let frame = 0;
    const look = (): void => {
      if (focusRow(document, want.row)) done.current = want.seq;
      else if (--left > 0) frame = requestAnimationFrame(look);
    };
    frame = requestAnimationFrame(look);
    return () => cancelAnimationFrame(frame);
  }, [want?.row, want?.seq]);
}
