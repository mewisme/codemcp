import type { Cue } from "../../timeline/cue.ts";
import { CLIENTS, HEADLINE, MARK, PUSH, RETRACT, SHOOT } from "./beats.ts";

export const cues: readonly Cue[] = [
  { f: SHOOT, kind: "whoosh", dur: 34 },
  { f: SHOOT + 30, kind: "pop", pan: -0.5 },
  { f: SHOOT + 34, kind: "pop", pan: 0.5 },
  { f: HEADLINE, kind: "impact", gain: 0.5 },
  ...CLIENTS.map((f): Cue => ({ f, kind: "tick", pan: -0.5 })),
  { f: 100, kind: "send", gain: 0.5, pan: -0.3 },
  { f: 176, kind: "send", gain: 0.4, pan: 0.3 },
  { f: RETRACT, kind: "whoosh", dur: 30 },
  { f: MARK.draw, kind: "riser", dur: MARK.done - MARK.draw, gain: 0.6 },
  { f: MARK.done, kind: "sonic" },
  { f: MARK.word, kind: "pop", gain: 0.6 },
  { f: PUSH, kind: "whoosh", dur: 40 },
];
