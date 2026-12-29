import type { ReactNode } from "react";
import { color, ramp, travel } from "../lib/design";
import { useT } from "../lib/clock";

export interface Box { x: number; y: number; w: number; h: number }
/** The window glides to `box` from film frame `at` on. */
export interface Glide { at: number; box: Box; dur?: number }

export function boxAt(t: number, path: Glide[]): Box {
  let b = path[0]!.box;
  for (const g of path.slice(1)) {
    const p = ramp(t, g.at, g.at + (g.dur ?? 46), 0, 1, travel);
    b = { x: b.x + (g.box.x - b.x) * p, y: b.y + (g.box.y - b.y) * p, w: b.w + (g.box.w - b.w) * p, h: b.h + (g.box.h - b.h) * p };
  }
  return b;
}

/** A window on the stage. It slides, it never fades: outside the picture it is not drawn. The child gets its size of the moment. */
export const Window = ({ path, dark, children, radius = 14 }: { path: Glide[]; dark?: boolean; radius?: number; children: (w: number, h: number) => ReactNode }) => {
  const b = boxAt(useT(), path);
  if (b.x > 1960 || b.x + b.w < -40 || b.y > 1120 || b.y + b.h < -40) return null;
  return (
    <div style={{
      position: "absolute", left: b.x, top: b.y, width: b.w, height: b.h, overflow: "hidden", borderRadius: radius, background: dark ? "#1D1D1B" : color.paper,
      boxShadow: "0 0 0 1px rgb(36 31 27 / 0.12), 0 2px 5px rgb(36 31 27 / 0.06), 0 34px 70px -30px rgb(80 56 36 / 0.45)",
    }}>{children(b.w, b.h)}</div>
  );
};
