import data from "../../timeline.json" with { type: "json" };

export const FPS = data.fps;
export const FRAMES = data.frames;
export const BEAT = data.beat;
export const BAR = data.bar;
export type ShotId =
  | "twice" | "outside" | "piece" | "inside" | "stamp" | "found"
  | "ask" | "once" | "commit" | "any" | "homes" | "lockup";
export interface Shot {
  id: ShotId;
  from: number;
  to: number;
}
export const SHOTS = data.shots as Shot[];
/** Film frames of every synchronised event. */
export const T = data.cues;
export const shotAt = (f: number): Shot =>
  SHOTS.find((s) => f >= s.from && f < s.to) ?? (SHOTS[SHOTS.length - 1] as Shot);
export const shot = (id: ShotId): Shot => SHOTS.find((s) => s.id === id) as Shot;
