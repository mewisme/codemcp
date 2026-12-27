import * as React from "react";

/**
 * Which band the container's own width falls in: 0 below the first limit, 1 below the second, and so on. It reports the width
 * of the element (not the window) and only re-renders when the band changes, so dragging a splitter does not redraw per pixel.
 * `initial` is the band assumed where nothing is measured yet.
 */
export function useWidthBand(ref: React.RefObject<HTMLElement | null>, limits: readonly number[], initial = 0): number {
  const bandOf = React.useCallback((width: number): number => limits.filter((l) => width >= l).length, [limits]);
  const [band, setBand] = React.useState(initial);
  // Measured before the first paint: no flash of the wrong layout.
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    setBand(bandOf(el.getBoundingClientRect().width));
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.borderBoxSize[0]?.inlineSize ?? el.getBoundingClientRect().width;
      setBand(bandOf(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, bandOf]);
  return band;
}
