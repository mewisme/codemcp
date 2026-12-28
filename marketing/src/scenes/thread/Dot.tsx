import { color } from "../../design/tokens.ts";

/** The hook's last frame and the reveal's first are the same clay dot: one component keeps them identical. */
export function Dot({ x = 960, y = 540, r = 8 }: { x?: number; y?: number; r?: number }) {
  return (
    <div style={{ position: "absolute", left: x - r, top: y - r, width: r * 2, height: r * 2, borderRadius: "50%", background: color.accent, boxShadow: `0 0 ${r * 3}px ${color.accent}` }} />
  );
}
