/** The shapes of a section's tab line: everything in sight, secondary commands folded, or the tabs as a picker. */
export type BarMode = "full" | "folded" | "picker";

/** Which shape fits `width`, from the natural widths of the tabs, of all commands, and of the primary ones with a menu. */
export function barMode(width: number, tabs: number, commands: number, folded: number, gap = 16): BarMode {
  if (commands === 0) return tabs <= width ? "full" : "picker";
  if (tabs + gap + commands <= width) return "full";
  return tabs + gap + folded <= width ? "folded" : "picker";
}
