import { Easing, interpolate } from "remotion";

export const color = {
  bone: "#EFE9DD",
  paper: "#FFFFFF",
  ink: "#241F1B",
  inkSoft: "#6B6259",
  hairline: "#E4DDD2",
  clay: "#C6613F",
  green: "#2E7D4F",
  red: "#B3372B",
} as const;

export const font = {
  display: "'Funnel Display Variable', sans-serif",
  ui: "'Instrument Sans Variable', sans-serif",
  mono: "'JetBrains Mono Variable', monospace",
} as const;

/** Weighted arrival: quick departure, long settle. */
export const settle = Easing.bezier(0.16, 1, 0.3, 1);
/** Symmetric travel for things that start and stop by themselves. */
export const travel = Easing.bezier(0.65, 0, 0.35, 1);

/** Clamped interpolation between two film frames. */
export const ramp = (
  f: number, from: number, to: number, a = 0, b = 1, easing: (t: number) => number = settle,
): number =>
  interpolate(f, [from, to], [a, b], { easing, extrapolateLeft: "clamp", extrapolateRight: "clamp" });
