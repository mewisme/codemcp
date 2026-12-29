import type { Cue } from "../../timeline/cue.ts";

export const cues: readonly Cue[] = [
  // Local · WSL · Remote
  { f: 0, kind: "impact", gain: 0.8 },
  { f: 8, kind: "pop", pan: -0.5 },
  { f: 24, kind: "pop" },
  { f: 40, kind: "pop", pan: 0.5 },
  // Tunnels and OAuth
  { f: 75, kind: "impact", gain: 0.8 },
  { f: 79, kind: "whoosh", dur: 46, gain: 0.5 },
  { f: 109, kind: "click", pan: 0.6 },
  // Browser · Memory · Skills
  { f: 150, kind: "impact", gain: 0.8 },
  { f: 166, kind: "pop", gain: 0.7 },
  { f: 174, kind: "pop", gain: 0.7 },
  { f: 182, kind: "pop", gain: 0.7 },
  { f: 180, kind: "click", gain: 0.6, pan: -0.6 },
  { f: 184, kind: "tick", pan: 0.6 },
  // One workspace
  { f: 225, kind: "impact" },
  { f: 247, kind: "success", gain: 0.7 },
  { f: 286, kind: "whoosh", dur: 28, gain: 0.7 },
];
