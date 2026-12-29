import type { Cue } from "../../timeline/cue.ts";

export const cues: readonly Cue[] = [
  { f: 14, kind: "tick", gain: 0.4, pan: -0.3 },
  { f: 34, kind: "pop", gain: 0.6, pan: -0.3 },
  { f: 70, kind: "tick", gain: 0.6, pan: -0.3 },
  { f: 92, kind: "whoosh", dur: 24, gain: 0.3, pan: -0.3 },
  { f: 116, kind: "click", pan: -0.1 },
  { f: 126, kind: "typing", dur: 22, gain: 0.5, pan: -0.3 },
  { f: 150, kind: "success", gain: 0.95, pan: -0.2 },
  { f: 170, kind: "tick", gain: 0.5, pan: -0.3 },
  { f: 196, kind: "pop", pan: 0.4 },
  { f: 226, kind: "pop", gain: 0.7, pan: 0.4 },
  { f: 256, kind: "click", pan: 0.5 },
  { f: 278, kind: "stamp", gain: 1.1, pan: 0.25 },
  { f: 298, kind: "impact", gain: 0.55, pan: -0.4 },
  { f: 317, kind: "impact", gain: 0.55 },
  { f: 336, kind: "impact", gain: 0.7, pan: 0.4 },
  { f: 374, kind: "success", gain: 0.6 },
];
