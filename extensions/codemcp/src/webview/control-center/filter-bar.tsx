import * as React from "react";

/**
 * A toolbar row. With a `search` box it comes first and takes the free space, ahead of the filters and the actions
 * (`.cc-toolbar-end`, at the right). A bar too narrow for that moves the search to its own full-width row below: the
 * `filterbar` container queries in console.css, at a larger width for a `wide` bar (several filters or actions).
 */
export function FilterBar({ label, search, wide, slot, children }: { label: string; search?: React.ReactNode; wide?: boolean; slot?: string; children: React.ReactNode }) {
  const bar = (
    <div role="group" aria-label={label} data-slot={slot} className="cc-toolbar">
      {search ? <div className="cc-filterbar-search">{search}</div> : null}
      {children}
    </div>
  );
  // Only a bar with a search box is a query container: inline-size containment would collapse one that sizes to its content.
  return search ? <div className="cc-filterbar" data-room={wide ? "wide" : undefined}>{bar}</div> : bar;
}
