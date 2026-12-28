import { MorphIcon } from "morphicons/react";

// Lucide chevron-right and chevron-down in morphicons' path-string form, so the two can morph.
const RIGHT = "M9 6l6 6-6 6";
const DOWN = "M6 9l6 6 6-6";

/** The editor's own setting (`workbench.reduceMotion`), which VS Code puts on the page's body; the system's is read by the icon. */
const motion = (): "always" | "user" => (typeof document !== "undefined" && document.body?.classList.contains("vscode-reduce-motion") ? "always" : "user");

/** A disclosure chevron that turns from right to down when it opens. With less motion asked for by the editor or the system it swaps without animating. */
export function MorphChevron({ open, className }: { open: boolean; className?: string }) {
  return <MorphIcon icon={open ? DOWN : RIGHT} size={14} strokeWidth={2} reducedMotion={motion()} className={className} aria-hidden="true" />;
}
