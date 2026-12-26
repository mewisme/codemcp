import { MorphIcon } from "morphicons/react";

// Lucide chevron-right and chevron-down in morphicons' path-string form, so the two can morph.
const RIGHT = "M9 6l6 6-6 6";
const DOWN = "M6 9l6 6 6-6";

/** A disclosure chevron that turns from right to down when it opens. `reducedMotion="user"`: with prefers-reduced-motion it swaps without animating. */
export function MorphChevron({ open, className }: { open: boolean; className?: string }) {
  return <MorphIcon icon={open ? DOWN : RIGHT} size={14} strokeWidth={2} reducedMotion="user" className={className} aria-hidden="true" />;
}
