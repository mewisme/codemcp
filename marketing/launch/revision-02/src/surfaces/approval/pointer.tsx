import type { Point } from "../../lib/Surface";
import { T } from "../../lib/timeline";
import { ALLOW_BUTTON, contains } from "./layout";

/** The first reach: it enters past the lower left edge and stops short, above the button. */
const FROM: Point = [-36, 968];
const SHORT: Point = [ALLOW_BUTTON.x + 74, ALLOW_BUTTON.y - 34];
/** Where the tip rests: right of the label, so the words stay readable. */
const REST: Point = [ALLOW_BUTTON.x + ALLOW_BUTTON.w * 0.62, ALLOW_BUTTON.y + 34];
/** How far the wrist's arc lifts the first reach above the straight line. */
const ARC = 118;

/** It is already moving when it crosses the edge on the cue. */
const REACH_START = T.cursorIn - 9;
const REACH_END = T.cursorIn + 96;
const CORRECT_START = T.cursorIn + 89;
const CORRECT_END = T.cursorOnAllow + 11;

/** Minimum-jerk travel. An exponent below 1 brings the peak speed forward and lengthens the approach. */
const reach = (f: number, from: number, to: number, skew: number): number => {
  const t = Math.min(1, Math.max(0, (f - from) / (to - from))) ** skew;
  return t * t * t * (10 + t * (6 * t - 15));
};

/** Tip of the pointer at film frame `f`: one long reach and one short correction that begins before the reach has died out. */
export function pointerAt(f: number): Point {
  const a = reach(f, REACH_START, REACH_END, 0.8);
  const b = reach(f, CORRECT_START, CORRECT_END, 0.9);
  // The arc is highest a little after the middle, as a forearm swing is.
  const lift = ARC * Math.sin(Math.PI * a ** 1.15);
  return [
    FROM[0] + (SHORT[0] - FROM[0]) * a + (REST[0] - SHORT[0]) * b,
    FROM[1] + (SHORT[1] - FROM[1]) * a - lift + (REST[1] - SHORT[1]) * b,
  ];
}

/** First film frame with the pointer on "Allow once". It does not leave again. */
export const HOVER_FROM: number = (() => {
  let f = T.cursorIn;
  while (!contains(ALLOW_BUTTON, ...pointerAt(f))) f++;
  return f;
})();

export function Pointer({ f }: { f: number }) {
  if (f < T.cursorIn) return null;
  const [x, y] = pointerAt(f);
  return (
    <svg width={33} height={48.4} viewBox="-2 -2 30 44" style={{ position: "absolute", left: 0, top: 0, transform: `translate(${x - 2.2}px, ${y - 2.2}px)` }}>
      <path d="M0 0 V33.2 L7.7 25.9 L12.9 38 L18.9 35.4 L13.8 23.6 H24.2 Z" fill="#111111" stroke="#ffffff" strokeWidth={2.6} strokeLinejoin="round" />
    </svg>
  );
}
