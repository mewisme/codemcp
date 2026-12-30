/** Motion language. Every value here is a pure function of the frame: renders are deterministic. */
import { Easing, interpolate, spring } from "remotion";
import { FPS } from "./tokens.ts";

export const ease = {
  /** Entrances: fast start, long settle. */
  settle: Easing.bezier(0.16, 1, 0.3, 1),
  /** Camera moves: heavy, symmetric. */
  swift: Easing.bezier(0.72, 0, 0.18, 1),
  /** Exits: accelerate away. */
  exit: Easing.bezier(0.55, 0, 1, 0.45),
  /** Gentle drift. */
  soft: Easing.bezier(0.4, 0, 0.2, 1),
} as const;

/** Clamped interpolation from `from` to `to` over [start, start + dur]. */
export function tween(
  frame: number,
  start: number,
  dur: number,
  from = 0,
  to = 1,
  easing: (t: number) => number = ease.settle,
): number {
  return interpolate(frame, [start, start + Math.max(1, dur)], [from, to], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing,
  });
}

/** Multi-keyframe track: `[[frame, value], ...]`, eased per segment. */
export function track(frame: number, keys: readonly (readonly [number, number])[], easing: (t: number) => number = ease.swift): number {
  const first = keys[0]!;
  if (frame <= first[0]) return first[1];
  for (let i = 1; i < keys.length; i++) {
    const [f1, v1] = keys[i]!;
    if (frame <= f1) {
      const [f0, v0] = keys[i - 1]!;
      return v0 + (v1 - v0) * easing((frame - f0) / Math.max(1, f1 - f0));
    }
  }
  return keys[keys.length - 1]![1];
}

/** Spring 0→1 starting at `start`. `snappy` for UI, `pop` overshoots a little, `heavy` for large objects. */
export function springAt(frame: number, start: number, kind: "snappy" | "pop" | "heavy" = "snappy"): number {
  const config = {
    snappy: { damping: 26, stiffness: 260, mass: 0.8 },
    pop: { damping: 14, stiffness: 220, mass: 0.7 },
    heavy: { damping: 30, stiffness: 120, mass: 1.4 },
  }[kind];
  return frame < start ? 0 : spring({ frame: frame - start, fps: FPS, config });
}

/** Deterministic pseudo-random in [0, 1). */
export function rand(seed: number): number {
  const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Characters visible when typing `text` from `start` at `cps` characters per second. */
export function typed(text: string, frame: number, start: number, cps = 30): string {
  const n = Math.floor(Math.max(0, frame - start) * (cps / FPS));
  return text.slice(0, n);
}
