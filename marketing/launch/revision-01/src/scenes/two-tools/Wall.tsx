/** The 3D wall of real tool names: a pinhole projection per name, so depth, parallax and the collapse are exact. */
import { AbsoluteFill } from "remotion";
import { color, font } from "../../design/tokens.ts";
import { ease, lerp, rand, tween } from "../../design/motion.ts";
import { TOOL_NAMES } from "./tools.ts";

const FOCAL = 1600;

/** Where the two tiles land, in stage pixels: the names fly into these. */
export const SEARCH_AT = { x: 600, y: 620 } as const;
export const EXECUTE_AT = { x: 1320, y: 620 } as const;

interface Item {
  name: string;
  /** World position around the optical axis; depth grows away from the camera. */
  x: number;
  y: number;
  depth: number;
  layer: number;
  seed: number;
}

/** Near, middle and far planes, each a jittered grid so names in one plane never collide. */
const PLANES = [
  { depth: 0, cols: 5, rows: 6, w: 2350, h: 1260 },
  { depth: 750, cols: 6, rows: 8, w: 3300, h: 1900 },
  { depth: 1700, cols: 7, rows: 11, w: 4400, h: 2500 },
] as const;

function layout(): Item[] {
  // Spread neighbours in the alphabet (browser_*, git_*) across the wall.
  const names = TOOL_NAMES.map((name, i) => ({ name, key: rand(i * 7 + 3) })).sort((a, b) => a.key - b.key);
  const items: Item[] = [];
  let n = 0;
  PLANES.forEach((plane, layer) => {
    const cells = plane.cols * plane.rows;
    const count = layer === PLANES.length - 1 ? names.length - n : cells;
    for (let c = 0; c < count; c++) {
      const col = c % plane.cols;
      const row = Math.floor(c / plane.cols) % plane.rows;
      const cw = plane.w / plane.cols;
      const rh = plane.h / plane.rows;
      items.push({
        name: names[n]!.name,
        x: (col + 0.5) * cw - plane.w / 2 + (rand(n) - 0.5) * cw * 0.22 + (row % 2 ? cw * 0.14 : -cw * 0.14),
        y: (row + 0.5) * rh - plane.h / 2 + (rand(n + 50) - 0.5) * rh * 0.3,
        depth: plane.depth,
        layer,
        seed: n,
      });
      n++;
    }
  });
  // Painter's order: far first.
  return items.sort((a, b) => b.depth - a.depth);
}

const ITEMS = layout();

/** Names lit on the beat: [frame, item index]. */
const FLASHES: readonly (readonly [number, number])[] = [18, 37, 56, 75, 94, 112].flatMap((f, beat) =>
  [0, 1, 2].map((k) => [f + k * 3, ITEMS.length - 1 - ((beat * 11 + k * 7) % 30)] as const),
);

export const COLLAPSE_START = 112;
export const COLLAPSE_END = 190;

export function Wall({ frame }: { frame: number }) {
  if (frame >= COLLAPSE_END) return null;
  const camZ = tween(frame, -14, 160, -620, 140, ease.soft);
  const camX = tween(frame, -14, 190, -130, 90, ease.soft);
  const lit = new Map<number, number>();
  for (const [at, i] of FLASHES) {
    const glow = tween(frame, at, 8) - tween(frame, at + 10, 30);
    if (glow > 0) lit.set(i, Math.max(glow, lit.get(i) ?? 0));
  }
  return (
    <AbsoluteFill>
      {ITEMS.map((item, i) => {
        const s = FOCAL / (FOCAL + item.depth + camZ);
        let x = 960 + (item.x - camX) * s;
        let y = 540 + item.y * s;
        const toSearch = item.x < 0;
        const target = toSearch ? SEARCH_AT : EXECUTE_AT;
        const start = COLLAPSE_START + rand(item.seed + 9) * 26 + item.layer * 5;
        const p = tween(frame, start, COLLAPSE_END - start - 2, 0, 1, ease.swift);
        const swirl = Math.sin(Math.PI * p) * 110 * (toSearch ? 1 : -1) * (y < target.y ? 1 : -1);
        x = lerp(x, target.x, p) + swirl;
        y = lerp(y, target.y, p);
        const scale = lerp(s, 0.25, p);
        const glow = lit.get(i) ?? 0;
        const opacity = lerp([1, 0.62, 0.36][item.layer]!, 1, Math.max(glow, Math.min(1, p * 2))) * (1 - p ** 8);
        if (opacity <= 0.01 || x < -300 || x > 2220 || y < -60 || y > 1140) return null;
        return (
          <span
            key={item.name}
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              transform: `translate(${x}px, ${y}px) translate(-50%, -50%) scale(${scale})`,
              opacity,
              padding: "14px 22px",
              borderRadius: 14,
              background: color.surface1,
              boxShadow: glow > 0.02 || p > 0.2 ? `0 0 0 2px rgba(217,119,87,${Math.max(glow, p)})` : `0 0 0 1px ${color.lineStrong}`,
              fontFamily: font.mono,
              fontSize: 27,
              fontWeight: 550,
              color: glow > 0.3 ? color.accentText : color.text,
              whiteSpace: "nowrap",
            }}
          >
            {item.name}
          </span>
        );
      })}
    </AbsoluteFill>
  );
}
