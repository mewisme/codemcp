import * as React from "react";
import { useWidthBand } from "@/webview/control-center/tables/use-width-band";

/** The narrowest width that keeps the search on the first row; a `wide` bar (several filters or actions) needs more. */
const ROOM = [481];
const WIDE_ROOM = [941];
const UNMEASURED: number[] = [];

/**
 * A toolbar row. With a `search` box it comes first and takes the free space, ahead of the filters and the actions
 * (`.cc-toolbar-end`, at the right). In a bar too narrow for that the search is drawn last, on its own full-width row
 * below. It is moved in the DOM, never with CSS `order`, so Tab follows what is on screen.
 */
export function FilterBar({ label, search, wide, slot, children }: { label: string; search?: React.ReactNode; wide?: boolean; slot?: string; children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const narrow = useWidthBand(ref, search ? (wide ? WIDE_ROOM : ROOM) : UNMEASURED, 1) === 0;

  // Moving a node drops its focus: what held it before this redraw gets it back once the new order is in place.
  const active = ref.current?.ownerDocument.activeElement as HTMLElement | null | undefined;
  const held = active && ref.current?.contains(active) ? active : null;
  React.useLayoutEffect(() => {
    if (held && held.ownerDocument.activeElement === held.ownerDocument.body) held.focus({ preventScroll: true });
  }, [narrow]);

  const box = search ? <div key="search" className="cc-filterbar-search">{search}</div> : null;
  const bar = (
    <div role="group" aria-label={label} data-slot={slot} className="cc-toolbar">
      {narrow ? null : box}
      {children}
      {narrow ? box : null}
    </div>
  );
  // Only a bar with a search box is measured and contained: inline-size containment would collapse one that sizes to its content.
  return search ? <div ref={ref} className="cc-filterbar" data-narrow={narrow || undefined}>{bar}</div> : bar;
}
