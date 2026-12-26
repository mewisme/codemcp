// The state of a master/detail region, apart from React: which layout fits, and whether the selected row is expanded.

export interface SplitView {
  /** The explicit selection the host reported; undefined when it only shows a default. */
  key: string | undefined;
  /** Counts deep links, so asking again for the collapsed row opens it. */
  reveal: number;
  /** Whether the selected row is expanded (narrow layout only; the wide layout always shows the details). */
  open: boolean;
}

export const initialView = (key: string | undefined, reveal = 0): SplitView => ({ key, reveal, open: key !== undefined });

/** The view after the host redraws: a new selection or deep link opens it, anything else keeps what the reader chose. */
export function syncView(view: SplitView, key: string | undefined, reveal = 0): SplitView {
  return view.key === key && view.reveal === reveal ? view : initialView(key, reveal);
}

/**
 * A row's title was pressed in the narrow layout. `forward` says whether the press still reaches the host: collapsing and
 * re-expanding the selected row is the page's own business, so the selection is never lost by it.
 */
export function pressRow(view: SplitView, selected: boolean): { view: SplitView; forward: boolean } {
  if (!selected) return { view, forward: true };
  // Only a default selection so far: open it, and let the host make the selection explicit.
  if (view.key === undefined && !view.open) return { view: { ...view, open: true }, forward: true };
  return { view: { ...view, open: !view.open }, forward: false };
}
