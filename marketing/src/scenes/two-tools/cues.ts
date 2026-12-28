import type { Cue } from "../../timeline/cue.ts";

export const cues: readonly Cue[] = [
  { f: 0, kind: "whoosh", dur: 70, gain: 0.6 },
  { f: 18, kind: "tick", gain: 0.35, pan: -0.5 },
  { f: 37, kind: "tick", gain: 0.4, pan: 0.5 },
  { f: 56, kind: "tick", gain: 0.45, pan: -0.3 },
  { f: 75, kind: "tick", gain: 0.5, pan: 0.3 },
  { f: 94, kind: "tick", gain: 0.55, pan: -0.6 },
  { f: 112, kind: "tick", gain: 0.6, pan: 0.6 },
  { f: 112, kind: "riser", dur: 58 },
  { f: 170, kind: "impact" },
  { f: 172, kind: "pop", pan: -0.4 },
  { f: 176, kind: "pop", pan: 0.4 },
  { f: 194, kind: "tick", gain: 0.6 },
  { f: 214, kind: "tick", gain: 0.8 },
  { f: 282, kind: "whoosh", dur: 46, gain: 0.45 },
  { f: 312, kind: "typing", dur: 68, gain: 0.55, pan: 0.2 },
  { f: 386, kind: "pop", gain: 0.6, pan: 0.1 },
  { f: 396, kind: "success", gain: 0.55, pan: 0.2 },
  { f: 420, kind: "whoosh", dur: 30, gain: 0.5, pan: 0.6 },
];
