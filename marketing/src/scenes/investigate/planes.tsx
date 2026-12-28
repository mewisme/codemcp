/** The search fan: the matching files hang in depth; a sweep lights each match; the chosen one flies into the editor. */
import { ease, lerp, springAt, tween } from "../../design/motion.ts";
import { color, font, shadow } from "../../design/tokens.ts";
import { FILE, TEST_FILE } from "../../story.ts";
import { Code, Icon, type CodeLine } from "../../ui/kit.tsx";
import { CHARGE, GATEWAY, TEST_SOURCE } from "./content.ts";
import { EDITOR } from "./EditorWindow.tsx";
import { DOCK, HITS, READ, SEARCH } from "./timing.ts";

const SIZE = 18;
const PLANE_ROW = Math.round(SIZE * 1.75);
const NEEDLE = "idempotencyKey";
const HEADER = 52;

interface Plane {
  path: string;
  lines: readonly CodeLine[];
  x: number;
  y: number;
  w: number;
  depth: number;
  turn: number;
  hit: number;
}

const PLANES: readonly Plane[] = [
  { path: FILE, lines: CHARGE.slice(3, 11), x: 850, y: 578, w: 800, depth: 120, turn: 0, hit: HITS[0] },
  { path: "src/payments/gateway.ts", lines: GATEWAY.slice(0, 7), x: 520, y: 170, w: 650, depth: -220, turn: 9, hit: HITS[1] },
  { path: TEST_FILE, lines: TEST_SOURCE, x: 1250, y: 140, w: 650, depth: -130, turn: -11, hit: HITS[2] },
];

function PlaneBody({ plane, f, lit }: { plane: Plane; f: number; lit: number }) {
  const sweep = tween(f, plane.hit - 24, 36, 0, 1, ease.soft);
  const height = plane.lines.length * PLANE_ROW;
  return (
    <>
      <div style={{ height: HEADER, display: "flex", alignItems: "center", gap: 12, padding: "0 20px", borderBottom: `1px solid ${color.line}`, fontFamily: font.sans, fontSize: 20, fontWeight: 650, color: color.text }}>
        <Icon name="file-code" size={20} style={{ color: color.info }} />
        {plane.path}
      </div>
      <div style={{ position: "relative", padding: "12px 0 16px" }}>
        <Code lines={plane.lines} size={SIZE} />
        {plane.lines.map((l, row) => {
          const col = l.text.indexOf(NEEDLE);
          if (col < 0) return null;
          const on = lit * tween(f, plane.hit - 24 + (row / plane.lines.length) * 30, 8);
          return <div key={row} style={{ position: "absolute", left: SIZE * 4.1 + col * SIZE * 0.6 - 3, top: 12 + row * PLANE_ROW + 3, width: NEEDLE.length * SIZE * 0.6 + 6, height: PLANE_ROW - 6, borderRadius: 4, background: "rgba(217,119,87,0.34)", boxShadow: `0 0 0 1.5px ${color.accent}, 0 0 ${18 * on}px ${color.accent}`, opacity: on }} />;
        })}
        {sweep > 0 && sweep < 1 && <div style={{ position: "absolute", left: 0, right: 0, top: 12 + sweep * height, height: 3, background: color.accent, boxShadow: `0 0 24px ${color.accent}` }} />}
      </div>
    </>
  );
}

export function Planes({ f }: { f: number }) {
  if (f < SEARCH || f >= DOCK + 30) return null;
  const fly = tween(f, READ, DOCK - READ + 16, 0, 1, ease.swift);
  return (
    <>
      {PLANES.map((plane, i) => {
        const chosen = i === 0;
        const enter = springAt(f, SEARCH + 4 + i * 7, "heavy");
        const drop = chosen ? 0 : tween(f, READ - 6, 28, 0, 1, ease.exit);
        const dock = chosen ? fly : 0;
        const gone = chosen ? tween(f, DOCK + 14, 14) : drop;
        if (enter <= 0 || gone >= 1) return null;
        const bob = Math.sin((f + i * 70) / 46) * 6 * (1 - dock);
        return (
          <div
            key={plane.path}
            style={{
              position: "absolute",
              left: lerp(plane.x, EDITOR.x, dock),
              top: lerp(plane.y, EDITOR.y - HEADER - 12, dock) + bob,
              width: lerp(plane.w, EDITOR.w, dock),
              borderRadius: 14,
              overflow: "hidden",
              background: color.surface1,
              boxShadow: chosen ? `${shadow.float}, 0 0 0 ${2 * tween(f, HITS[0] + 30, 20) * (1 - dock)}px ${color.accent}` : shadow.float,
              opacity: Math.min(1, enter * 1.4) * (1 - gone),
              transform: `translateZ(${lerp(plane.depth - 700 * (1 - enter) - 500 * drop, 2, dock)}px) rotateY(${plane.turn * (1 - dock)}deg)`,
            }}
          >
            <PlaneBody plane={plane} f={f} lit={1 - dock} />
          </div>
        );
      })}
    </>
  );
}
