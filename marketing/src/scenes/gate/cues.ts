import type { Cue } from "../../timeline/cue.ts";

export const cues: readonly Cue[] = [
  { f: 0, kind: "riser", dur: 40, gain: 0.9 },
  { f: 0, kind: "whoosh", dur: 40, gain: 0.5, pan: -0.3 },
  { f: 40, kind: "impact", gain: 0.55, pan: 0.35 },
  // Silence while the world turns; one soft tick with the headline.
  { f: 100, kind: "tick", gain: 0.3 },
  { f: 196, kind: "whoosh", dur: 50, gain: 0.45 },
  { f: 300, kind: "tick", gain: 0.5 },
  { f: 314, kind: "tick", gain: 0.5 },
  { f: 344, kind: "whoosh", dur: 30, gain: 0.25 },
  { f: 364, kind: "tick", gain: 0.6, pan: 0.2 },
  { f: 432, kind: "pop", gain: 0.3 },
  { f: 452, kind: "click", gain: 0.45 },
  { f: 468, kind: "whoosh", dur: 44, gain: 0.55, pan: 0.4 },
  { f: 506, kind: "notify", pan: 0.4 },
  { f: 590, kind: "click", gain: 0.9, pan: 0.4 },
  { f: 590, kind: "impact", gain: 1.1 },
  { f: 604, kind: "success", gain: 0.9 },
  { f: 610, kind: "whoosh", dur: 30, gain: 0.35, pan: -0.2 },
  { f: 642, kind: "whoosh", dur: 60, gain: 0.95 },
  { f: 650, kind: "pop", gain: 0.6, pan: 0.3 },
];
