import type { CSSProperties } from "react";
import { color, ramp, settle, travel } from "../lib/design";
import { useT } from "../lib/clock";
import { Icon } from "./Icon";

export type Point = readonly [x: number, y: number];
/** A way across the stage. `k` runs from 0 at its start to 1 at its end, by length. */
export interface Way { length: number; at: (k: number) => [number, number]; part: (a: number, b: number) => string }

const STEP = 6;

function measure(points: [number, number][]): Way {
  const sum = [0];
  for (let i = 1; i < points.length; i++) sum.push(sum[i - 1]! + Math.hypot(points[i]![0] - points[i - 1]![0], points[i]![1] - points[i - 1]![1]));
  const length = sum.at(-1)!;
  const locate = (k: number): { i: number; p: [number, number] } => {
    const s = Math.min(Math.max(k, 0), 1) * length;
    const i = Math.max(1, sum.findIndex((q) => q >= s));
    const a = points[i - 1]!, b = points[i]!, f = (s - sum[i - 1]!) / (sum[i]! - sum[i - 1]! || 1);
    return { i, p: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f] };
  };
  return {
    length,
    at: (k) => locate(k).p,
    part: (a, b) => {
      const s = locate(Math.min(a, b)), e = locate(Math.max(a, b));
      return `M${[s.p, ...points.slice(s.i, e.i), e.p].map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L")}`;
    },
  };
}

/** Straight stretches with rounded corners. Build it once, outside the component. */
export function way(points: readonly Point[], radius = 48): Way {
  const out: [number, number][] = [[points[0]![0], points[0]![1]]];
  points.slice(1, -1).forEach((c, i) => {
    const a = points[i]!, b = points[i + 2]!;
    const la = Math.hypot(a[0] - c[0], a[1] - c[1]), lb = Math.hypot(b[0] - c[0], b[1] - c[1]);
    const r = Math.min(radius, la / 2, lb / 2);
    const p = [c[0] + ((a[0] - c[0]) * r) / la, c[1] + ((a[1] - c[1]) * r) / la] as const;
    const q = [c[0] + ((b[0] - c[0]) * r) / lb, c[1] + ((b[1] - c[1]) * r) / lb] as const;
    const n = Math.max(2, Math.ceil((r * 1.6) / STEP));
    for (let j = 0; j <= n; j++) { const u = j / n, v = 1 - u; out.push([v * v * p[0] + 2 * u * v * c[0] + u * u * q[0], v * v * p[1] + 2 * u * v * c[1] + u * u * q[1]]); }
  });
  out.push([points.at(-1)![0], points.at(-1)![1]]);
  return measure(out);
}

/** One swinging curve from `a` to `b` that leaves and arrives level. */
export function swing(a: Point, b: Point, reach = 0.5): Way {
  const dx = (b[0] - a[0]) * reach, n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / STEP);
  return measure(Array.from({ length: n + 1 }, (_, i) => {
    const u = i / n, v = 1 - u, p = v * v * v, q = 3 * v * v * u, r = 3 * v * u * u, s = u * u * u;
    return [p * a[0] + q * (a[0] + dx) + r * (b[0] - dx) + s * b[0], (p + q) * a[1] + (r + s) * b[1]];
  }));
}

export type SignalTone = "clay" | "green" | "red";
/**
 * The pulse walks from where it is to `to` (0..1 of the way). `clay` goes out, `green` brings a result, `red` is refused.
 * `mark` shows what happens where it stops: it waits for a person, it is done, or it is turned away. `undo` draws the pulse back and takes its colour from the line.
 */
export interface Move { at: number; dur: number; to: number; tone?: SignalTone; mark?: "wait" | "done" | "refused"; undo?: boolean }

/** Where the pulse is, 0 to 1 of its way: for something that travels along with it. */
export const pulseAt = (moves: readonly Move[], t: number): number =>
  moves.reduce((k, m) => (t < m.at ? k : k + (m.to - k) * ramp(t, m.at, m.at + m.dur, 0, 1, travel)), 0);

const MARK = { wait: "account", done: "check", refused: "close" } as const;

/**
 * The film's clay line. `line` draws the resting way from `line.at` on; `moves` send one pulse along it, which leaves its colour behind.
 * A branch is a second Signal whose way starts on the first one. Everything leaves at `gone`. Coordinates are the parent's pixels.
 */
export const Signal = ({ way: w, line, moves = [], gone = 1e9, width = 6, dark, style }: {
  way: Way; line?: { at: number; dur?: number; dashed?: boolean }; moves?: Move[]; gone?: number; width?: number; dark?: boolean; style?: CSSProperties;
}) => {
  const t = useT();
  const rest = dark ? "#57534B" : "#B9AE9C";
  const out = 1 - ramp(t, gone, gone + 14);
  if (out <= 0) return null;
  const laid = line ? ramp(t, line.at, line.at + (line.dur ?? 40), 0, 1, travel) : 0;
  let k = 0;
  let walked: { a: number; b: number; tone: SignalTone }[] = [];
  let last: Move | undefined;
  for (const m of moves) {
    if (t < m.at) break;
    const b = k + (m.to - k) * ramp(t, m.at, m.at + m.dur, 0, 1, travel);
    if (m.undo) walked = walked.map((s) => ({ ...s, a: Math.min(s.a, b), b: Math.min(s.b, b) }));
    else walked.push({ a: k, b, tone: m.tone ?? "clay" });
    k = b;
    last = m;
  }
  const [x, y] = w.at(k);
  const tone = color[last?.tone ?? "clay"];
  const rested = last ? t - last.at - last.dur : -1;
  const waiting = last?.mark === "wait" && rested > 0;
  const beat = waiting ? (rested % 78) / 78 : 0;
  const marked = last?.mark ? ramp(rested, -4, 14) : 0;
  const born = moves[0] ? ramp(t, moves[0].at, moves[0].at + 8) : 0;
  // A pulse that has reached an end of its way has been taken in; one with a mark stays.
  const taken = last && !last.mark && (last.to === 0 || last.to === 1) ? 1 - ramp(rested, 0, 12) : 1;
  const r = width * 1.9;
  return (
    <div style={{ position: "absolute", left: 0, top: 0, opacity: out, ...style }}>
      <svg width={1} height={1} style={{ position: "absolute", overflow: "visible" }} fill="none" strokeLinecap="round" strokeLinejoin="round">
        {laid > 0 && <path d={w.part(0, laid)} stroke={rest} strokeWidth={width * 0.7} strokeDasharray={line?.dashed ? `${width * 0.2} ${width * 2.2}` : undefined} />}
        {walked.map((s, i) => Math.abs(s.b - s.a) > 0.0005 && <path key={i} d={w.part(s.a, s.b)} stroke={color[s.tone]} strokeWidth={width} />)}
        {last && waiting && <circle cx={x} cy={y} r={r * (1.8 + 2.4 * settle(beat))} stroke={tone} strokeWidth={width * 0.5} opacity={0.7 * (1 - beat)} />}
        {last && <circle cx={x} cy={y} r={r * born * taken} fill={tone} />}
      </svg>
      {last?.mark && marked > 0 && (
        <div style={{ position: "absolute", left: x, top: y, width: width * 9, height: width * 9, transform: `translate(-50%, -50%) scale(${marked})`, borderRadius: "50%", background: tone, display: "grid", placeItems: "center" }}>
          <Icon name={MARK[last.mark]} size={width * 5.4} color="#fff" />
        </div>
      )}
    </div>
  );
};
