import type { ReactNode } from "react";
import { AbsoluteFill, getStaticFiles, Img, staticFile } from "remotion";
import { useT } from "../../lib/clock";
import { color, font, ramp, travel } from "../../lib/design";
import { beat } from "../../lib/timeline";
import { Mark } from "../../ui/Mark";
import { HALVES } from "../../ui/monogram";
import { Words } from "../../ui/Type";
import { DOT, FLAT, GRID, halves, LEAVE, REST, TITLE, type Pose } from "./motion";

const plate = (f: number) => `plates/intro/${String(f).padStart(4, "0")}.png`;
/** Frames from blender/plates.ts are used only when the set is whole. */
const files = new Set(getStaticFiles().map((f) => f.name));
const rendered = Array.from({ length: FLAT + 1 }, (_, f) => plate(f)).every((f) => files.has(f));

const MIDDLE = { c: "25 50", m: "68 58" } as const;

/** The halves as cut clay sheets above the table: what a fresh clone shows. */
const Drawn = ({ t }: { t: number }) => {
  const now = halves(t);
  const place = (k: "c" | "m", q: Pose, dx = 0, dy = 0) => `translate(${q.x + dx} ${q.y + dy}) rotate(${q.turn} ${MIDDLE[k]})`;
  const each = (draw: (k: "c" | "m", q: Pose) => ReactNode) => (["c", "m"] as const).map((k) => draw(k, now[k]));
  const up = 1.6 + 6 * now.lift, edge = 3.2 * now.tilt;
  return (
    <svg width={GRID} height={GRID} viewBox="0 0 100 100" style={{ position: "absolute", left: 960 - GRID / 2, top: 540 - GRID / 2, overflow: "visible", transform: `scale(${1 - 0.06 * now.tilt}) rotate(${-6 * now.tilt}deg)` }}>
      <g fill="#8A6A4C" opacity={0.42} style={{ filter: `blur(${0.5 + 1.5 * now.lift}px)` }}>{each((k, q) => <path key={k} d={HALVES[k]} transform={place(k, q, up * 0.7, up + edge)} />)}</g>
      <g fill="#87401F">{Array.from({ length: 8 }, (_, i) => each((k, q) => <path key={`${k}${i}`} d={HALVES[k]} transform={place(k, q, 0, (edge * (i + 1)) / 8)} />))}</g>
      <g fill={color.clay}>{each((k, q) => <path key={k} d={HALVES[k]} transform={place(k, q)} />)}</g>
    </svg>
  );
};

const SMALL = 250, TOP = 388;
/** Where chapter `why` expects the clay dot. */
const NEXT = { x: 716, y: 480, r: 11.4 };

export const Intro = () => {
  const t = useT();
  const b = beat("intro.mark");
  const rest = ramp(t, FLAT + 9, REST, 0, 1, travel), leave = ramp(t, LEAVE, DOT, 0, 1, travel);
  const size = GRID * (SMALL / GRID) ** rest * (16 / SMALL) ** leave;
  const x = 960 + (NEXT.x - 960) * leave, y = 540 + (TOP - 540) * rest + (NEXT.y - TOP) * leave;
  const solid = 1 - ramp(t, FLAT - 1, FLAT + 10, 0, 1, (k) => k);
  return (
    <AbsoluteFill>
      {solid > 0 && <AbsoluteFill style={{ opacity: solid }}>{rendered ? <Img src={staticFile(plate(Math.min(Math.round(t), FLAT)))} /> : <Drawn t={t} />}</AbsoluteFill>}
      {t >= FLAT - 10 && <Mark size={size} style={{ position: "absolute", left: x - size / 2, top: y - size / 2, opacity: ramp(t, FLAT - 10, FLAT - 2, 0, 1, (k) => k) }} />}
      {leave > 0 && <div style={{ position: "absolute", left: NEXT.x, top: NEXT.y, width: 2 * NEXT.r, height: 2 * NEXT.r, borderRadius: "50%", background: color.clay, transform: `translate(${x - NEXT.x}px, ${y - NEXT.y}px) translate(-50%, -50%) scale(${ramp(leave, 0.8, 1)})` }} />}
      <Words text={b.title} from={TITLE} to={LEAVE + 4} step={2.5} style={{ position: "absolute", left: 0, width: 1920, top: 520, textAlign: "center", font: `600 116px/128px ${font.title}`, letterSpacing: "-0.034em", color: color.ink }} />
      <Words text={b.note ?? ""} from={TITLE + 10} to={LEAVE + 4} step={2} style={{ position: "absolute", left: 0, width: 1920, top: 664, textAlign: "center", font: `450 44px/56px ${font.ui}`, letterSpacing: "-0.01em", color: color.soft }} />
    </AbsoluteFill>
  );
};
