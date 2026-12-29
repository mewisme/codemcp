import { ramp, travel } from "../../lib/design.ts";
import { at } from "../../lib/timeline.ts";

const s = (seconds: number) => at("intro.mark", seconds);

/** Shared frames of the opening. `MEET`: the halves touch. `FLAT`: the solid lies exactly under the flat official mark. `REST`: the mark has its place above the title. */
export const MEET = s(0.95);
export const FLAT = s(1.35);
export const REST = s(1.97);
export const TITLE = s(1.8);
/** Title and line leave, the mark becomes the dot that the next chapter picks up, and that dot rests from `DOT` on. */
export const LEAVE = s(5.5);
export const DOT = s(5.83);

/** The 100-unit grid of the mark on screen while the halves meet, centred in the picture. */
export const GRID = 760;

/** A half away from its seat: `x`, `y` in units of the brand grid, `turn` in degrees around its own middle, y down. */
export interface Pose { x: number; y: number; turn: number }

const glide = (t: number) => 1 - ramp(t, s(0.02), s(0.7), 0, 1, (x) => 1 - (1 - x) ** 3);
const snap = (t: number) => 1 - ramp(t, s(0.68), MEET, 0, 1, (x) => x ** 3);
const pose = (t: number, side: 1 | -1): Pose => {
  const far = glide(t), near = snap(t);
  return { x: side * (9 * near + 190 * far), y: -side * 34 * far, turn: side * (3 * near ** 2 + 26 * far) };
};

/** Where both halves stand at film frame `t`; `lift` is their height above the table, 1 in the air, 0 at rest; `tilt` leans the camera. */
export const halves = (t: number) => ({
  c: pose(t, -1),
  m: pose(t, 1),
  lift: 1 - ramp(t, MEET - 6, MEET + 6, 0, 1, (x) => x * x * (3 - 2 * x)),
  tilt: 1 - ramp(t, s(0.2), FLAT - 2, 0, 1, travel),
});
