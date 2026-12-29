import type { Cue } from "../../timeline/cue.ts";
import { FOOT, KEEP, LET, MARK } from "./beats.ts";

export const cues: readonly Cue[] = [
  { f: MARK.lead, kind: "whoosh", dur: MARK.draw - MARK.lead, gain: 0.6 },
  { f: MARK.draw, kind: "tick", gain: 0.7 },
  { f: MARK.draw, kind: "riser", dur: MARK.done - MARK.draw, gain: 0.5 },
  { f: MARK.done, kind: "sonic" },
  { f: MARK.move, kind: "whoosh", dur: 40, gain: 0.5 },
  { f: MARK.word, kind: "pop", gain: 0.5 },
  { f: LET, kind: "impact", gain: 0.5 },
  { f: KEEP, kind: "impact", gain: 0.8 },
  { f: FOOT, kind: "tick", gain: 0.6 },
];
