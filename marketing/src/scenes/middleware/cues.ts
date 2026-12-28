import type { Cue } from "../../timeline/cue.ts";
import { FREEZE, HITS, STORM } from "./beats.ts";

export const cues: readonly Cue[] = [
  ...HITS.map((h, i): Cue => ({ f: h.f, kind: "keyHeavy", gain: 1 + i * 0.04, pan: h.key === "C" ? 0.15 : -0.15 })),
  // The selection lifts off the editor and lands in the chat; the error flies back.
  { f: 20, kind: "whoosh", dur: 55, pan: -0.3 },
  { f: 89, kind: "pop", pan: -0.5 },
  { f: 104, kind: "tick", pan: -0.5 },
  { f: 112, kind: "error", pan: 0.3 },
  { f: 114, kind: "whoosh", dur: 45, pan: 0.3 },
  // The storm: every other snippet is heard, louder as they pile up.
  ...STORM.filter((_, i) => i % 2 === 0).map((f, i): Cue => ({ f, kind: i % 3 === 0 ? "pop" : "tick", gain: Math.min(1, 0.45 + i * 0.05), pan: i % 2 === 0 ? -0.6 : 0.6 })),
  { f: 150, kind: "riser", dur: FREEZE - 150 },
  { f: 210, kind: "typing", dur: FREEZE - 210, gain: 0.6 },
  // Hard stop, then silence until the line.
  { f: FREEZE, kind: "impact", gain: 1.2 },
  { f: 328, kind: "impact", gain: 0.7 },
  { f: 420, kind: "whoosh", dur: 24 },
  { f: 440, kind: "pop", gain: 0.8 },
];
