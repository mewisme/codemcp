/** A glyph of the VS Code icon font, e.g. `check`, `lock`, `terminal`. */
export const Icon = ({ name, size = 16, color }: { name: string; size?: number; color?: string }) => (
  <span className={`codicon codicon-${name}`} style={{ fontSize: size, width: size, height: size, lineHeight: 1, color, flex: "none", display: "inline-block" }} />
);
