import type { Cue } from "../../timeline/cue.ts";
import { CONDENSE, KEYS_1, KEYS_2, LEAVE, SEND } from "./timing.ts";

const keys = (frames: readonly number[]): Cue[] =>
  frames.map((f, i) => ({ f, kind: "key", gain: i === frames.length - 1 ? 0.8 : 0.45, pan: -0.25 + (0.5 * i) / frames.length }));

export const cues: readonly Cue[] = [
  ...keys(KEYS_1),
  ...keys(KEYS_2),
  { f: SEND, kind: "click", pan: 0.35 },
  { f: SEND + 3, kind: "send" },
  { f: CONDENSE, kind: "riser", dur: LEAVE - CONDENSE, gain: 0.5 },
  { f: LEAVE - 8, kind: "tick" },
  { f: LEAVE, kind: "whoosh", dur: 46, pan: 0.6 },
];
